import test from 'node:test';
import assert from 'node:assert/strict';
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { importCodexHistory } from '../runner/codex-history.mjs';

const threadId = '01a25a6b-bbc1-7cb0-8629-f85f1e2ece47';
const parentId = '01a25a6b-bbc1-7cb0-8629-f85f1e2ece48';
const versionId = '01a25a6b-bbc1-7cb0-8629-f85f1e2ece49';
const date = '2026-12-09T10-02-00';
const sessions = join('sessions', '2026', '12', '09');
const rollout = (id, suffix = '') => `rollout-${date}-${id}${suffix}.jsonl`;
const history = (id, metadata) =>
  JSON.stringify({ type: 'session_meta', payload: { id, ...metadata } }) +
  '\n' +
  JSON.stringify({
    type: 'response_item',
    payload: {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: 'Previous context' }],
    },
  }) +
  '\n';

async function fixture(t) {
  const tmp = await realpath(
    await mkdtemp(join(tmpdir(), 'mayplane-codex-history-')),
  );
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const from = join(tmp, 'mayplane');
  const to = join(tmp, 'root');
  await mkdir(join(from, sessions), { recursive: true });
  return { from, to, threadId, copy: copyFile };
}

test('restores a Codex thread and its history base with the same IDs without replacing root data', async (t) => {
  const settings = await fixture(t);
  const { from, to } = settings;
  const parentFile = rollout(parentId, `_${versionId}`) + '.zst';
  const child = history(threadId, {
    history_base: { thread_id: parentId, rollout_id: versionId },
  });
  const parent = zstdCompressSync(history(parentId));
  await mkdir(join(from, 'archived_sessions'));
  await writeFile(join(from, 'archived_sessions', parentFile), parent);
  await writeFile(join(from, sessions, rollout(threadId)), child);
  await writeFile(join(from, 'auth.json'), 'old account');
  await writeFile(join(from, 'config.toml'), 'old config');
  await writeFile(join(from, 'state_5.sqlite'), 'old registry');
  await mkdir(to);
  await writeFile(join(to, 'auth.json'), 'root account');

  assert.equal(await importCodexHistory(settings), true);
  assert.deepEqual(await readFile(join(to, sessions, parentFile)), parent);
  const restored = join(to, sessions, rollout(threadId));
  assert.equal(await readFile(restored, 'utf8'), child);
  assert.deepEqual((await readdir(to)).sort(), ['auth.json', 'sessions']);
  assert.equal(await readFile(join(to, 'auth.json'), 'utf8'), 'root account');

  await writeFile(restored, child + 'root continued this chat\n');
  assert.equal(await importCodexHistory(settings), true);
  assert.match(await readFile(restored, 'utf8'), /root continued this chat/);
  assert.equal(
    await readFile(join(from, sessions, rollout(threadId)), 'utf8'),
    child,
  );
});

test('a rollout with a different ID or a missing history base is never published', async (t) => {
  const settings = await fixture(t);
  const file = join(settings.from, sessions, rollout(threadId));
  const target = join(settings.to, sessions, rollout(threadId));
  await writeFile(file, history(parentId));
  assert.equal(await importCodexHistory(settings), false);
  await writeFile(
    file,
    history(threadId, { history_base: { thread_id: parentId } }),
  );
  assert.equal(await importCodexHistory(settings), false);
  await assert.rejects(readFile(target), { code: 'ENOENT' });
  assert.deepEqual(await readdir(settings.to), []);
  await rm(dirname(file), { recursive: true });
  assert.equal(await importCodexHistory(settings), false);
});
