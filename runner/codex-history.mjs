import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import {
  glob,
  link,
  lstat,
  mkdir,
  mkdtemp,
  realpath,
  rm,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createZstdDecompress } from 'node:zlib';
import { profilePaths } from './agent-profile.mjs';

const uuid = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const validId = new RegExp(`^${uuid}$`);
export const missingCodexHistory = (error) =>
  /^(?:no rollout found for thread id |thread not loaded: )[a-f0-9-]+$/i.test(
    error.message,
  );
const rolloutName = new RegExp(
  `^rollout-(\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2})-(${uuid})(?:_(${uuid}))?\\.jsonl(?:\\.zst)?$`,
);

async function findRollouts(home, threadId, rolloutId) {
  const found = [];
  const patterns = [
    `rollout-*-${threadId}.jsonl*`,
    `rollout-*-${threadId}_*.jsonl*`,
  ];
  for await (const path of glob(
    patterns.flatMap((name) => [
      `sessions/*/*/*/${name}`,
      `archived_sessions/${name}`,
    ]),
    { cwd: home },
  )) {
    const name = basename(path);
    const parts = rolloutName.exec(name);
    if (
      parts?.[2] !== threadId ||
      (rolloutId && (parts[3] || threadId) !== rolloutId)
    )
      continue;
    const source = join(home, path);
    try {
      if (
        (await realpath(source)) !== source ||
        !(await lstat(source)).isFile()
      )
        continue;
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    // Archive files are readable, but the normal resume lookup searches sessions.
    const [year, month, day] = parts[1].slice(0, 10).split('-');
    found.push({ source, path: join('sessions', year, month, day, name) });
  }
  return found.sort((a, b) => basename(b.path).localeCompare(basename(a.path)));
}

async function readMetadata(file, compressed) {
  const source = createReadStream(file);
  const stream = compressed ? source.pipe(createZstdDecompress()) : source;
  if (compressed) source.on('error', (error) => stream.destroy(error));
  let header = '';
  try {
    stream.setEncoding('utf8');
    for await (const chunk of stream) {
      const end = chunk.indexOf('\n');
      header += end === -1 ? chunk : chunk.slice(0, end);
      if (header.length > 1024 * 1024) return null;
      if (end !== -1) break;
    }
    const record = JSON.parse(header);
    return record.type === 'session_meta' ? record.payload : null;
  } catch {
    return null;
  } finally {
    source.destroy();
  }
}

async function copyAsMayplane(source, target) {
  // systemd starts the reader as mayplane even if the panel lacks CAP_SETUID.
  const signal = AbortSignal.timeout(30000);
  const child = spawn(
    '/usr/bin/systemd-run',
    [
      '--quiet',
      '--wait',
      '--pipe',
      '--collect',
      '--property=Type=exec',
      '--property=User=mayplane',
      '--property=NoNewPrivileges=yes',
      '--property=ProtectSystem=strict',
      '--property=ProtectHome=yes',
      '--property=RuntimeMaxSec=25s',
      '--',
      '/usr/bin/dd',
      `if=${source}`,
      'iflag=nofollow,nonblock',
      'status=none',
    ],
    {
      env: { PATH: '/usr/bin:/bin' },
      cwd: '/',
      stdio: ['ignore', 'pipe', 'ignore'],
      signal,
    },
  );
  const exited = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) =>
      code === 0
        ? resolve()
        : reject(
            Object.assign(new Error('Не удалось прочитать файл истории'), {
              code: `HISTORY_READER_EXIT_${code ?? 'SIGNAL'}`,
            }),
          ),
    );
  });
  try {
    await Promise.all([
      pipeline(
        child.stdout,
        createWriteStream(target, { flags: 'wx', mode: 0o600 }),
        { signal },
      ),
      exited,
    ]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
}

export async function importCodexHistory({
  from,
  to,
  threadId,
  copy = copyAsMayplane,
}) {
  if (!validId.test(threadId) || from === to) return false;
  let staging;
  const pending = new Set();
  const imported = new Set();
  let sequence = 0;

  async function restore(id, rolloutId = null, depth = 0) {
    if (
      depth > 64 ||
      !validId.test(id) ||
      (rolloutId && !validId.test(rolloutId))
    )
      return false;
    const key = `${id}/${rolloutId || ''}`;
    if (pending.has(key)) return false;
    if (imported.has(key)) return true;
    if (depth && (await findRollouts(to, id, rolloutId)).length) return true;
    pending.add(key);
    try {
      for (const match of await findRollouts(from, id, rolloutId)) {
        if (!staging) {
          await mkdir(to, { recursive: true, mode: 0o700 });
          staging = await mkdtemp(join(to, '.mayplane-history-'));
        }
        const file = join(staging, String(++sequence));
        await copy(match.source, file);
        const metadata = await readMetadata(file, match.path.endsWith('.zst'));
        if (metadata?.id !== id) continue;
        const base = metadata.history_base;
        if (
          base &&
          !(await restore(base.thread_id, base.rollout_id, depth + 1))
        )
          continue;
        const target = join(to, match.path);
        await mkdir(dirname(target), { recursive: true, mode: 0o700 });
        try {
          await link(file, target);
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
        }
        imported.add(key);
        return true;
      }
      return false;
    } finally {
      pending.delete(key);
    }
  }

  try {
    return await restore(threadId);
  } finally {
    if (staging) await rm(staging, { recursive: true, force: true });
  }
}

export async function recoverCodexHistory(error, threadId, profileId) {
  if (!validId.test(threadId) || !missingCodexHistory(error)) return false;
  const from = profileId
    ? dirname(profilePaths('codex', profileId, '/var/lib/mayplane').auth)
    : '/var/lib/mayplane/.codex';
  const to = profileId
    ? dirname(profilePaths('codex', profileId).auth)
    : process.env.CODEX_HOME || join(homedir(), '.codex');
  try {
    if (await importCodexHistory({ from, to, threadId })) return true;
  } catch (error) {
    console.warn(
      'MayPlane: не удалось восстановить историю Codex',
      error.code || error.name,
    );
    throw new Error(
      'Не удалось перенести файл истории Codex в профиль root. История сохранена в профиле mayplane.',
    );
  }
  throw new Error(
    'В профиле mayplane не найден полный файл истории этого чата Codex.',
  );
}
