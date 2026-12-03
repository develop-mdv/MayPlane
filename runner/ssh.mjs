import {
  operationSignal,
  checkCancellation,
  cancellationError,
  currentOperation,
} from './cancellation.mjs';
import ssh2 from 'ssh2';
import { posix } from 'node:path';
import { createHash } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { q, assert } from './security.mjs';
import { resourceMetrics, formatBytes } from '../lib/machine-metrics.mjs';
const { Client } = ssh2;
export const rootOf = (p) => `/opt/mayplane/${p.id}`;
export const workspaceOf = (p) =>
  posix.join(rootOf(p), 'repo', posix.dirname(p.composeFile));
export const compose = (p) =>
  `cd ${q(workspaceOf(p))}\ndocker compose --project-name ${q('mayplane_' + p.id)} --env-file .env -f ${q(posix.basename(p.composeFile))}`;
export async function fingerprint(server) {
  return new Promise((resolve, reject) => {
    const client = new Client();
    let found = false;
    client.on('error', (e) => {
      if (!found) reject(e);
    });
    client.connect({
      host: server.host,
      port: server.port,
      username: server.username,
      readyTimeout: 10000,
      hostVerifier: (key) => {
        found = true;
        resolve(
          'SHA256:' +
            createHash('sha256')
              .update(key)
              .digest('base64')
              .replace(/=+$/, ''),
        );
        setImmediate(() => client.end());
        return false;
      },
    });
  });
}
export async function connect(server, { signal = operationSignal() } = {}) {
  if (signal?.aborted) throw cancellationError();
  return new Promise((resolve, reject) => {
    const client = new Client();
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve(client);
    };
    const abort = () => {
      finish(cancellationError());
      client.destroy();
    };
    client.on('ready', () => finish());
    client.on('error', (error) =>
      finish(signal?.aborted ? cancellationError() : error),
    );
    client.on('close', () =>
      finish(
        signal?.aborted
          ? cancellationError()
          : new Error('SSH-соединение закрыто'),
      ),
    );
    signal?.addEventListener('abort', abort, { once: true });
    client.connect({
      host: server.host,
      port: server.port,
      username: server.username,
      ...server.secret,
      readyTimeout: 15000,
      keepaliveInterval: 10000,
      keepaliveCountMax: 3,
      hostVerifier: (key) =>
        'SHA256:' +
          createHash('sha256')
            .update(key)
            .digest('base64')
            .replace(/=+$/, '') ===
        server.fingerprint,
    });
    if (signal?.aborted) abort();
  });
}
export async function run(client, script, options) {
  const { output, exitCode } = await runCommand(
    client,
    'set -euo pipefail\n' + script,
    options,
  );
  if (exitCode !== 0)
    throw new Error(`Команда завершилась с кодом ${exitCode}`);
  return output;
}

export async function runCommand(
  client,
  script,
  {
    log,
    timeout = 20 * 60 * 1000,
    limit = 2 * 1024 * 1024,
    truncate = false,
    signal = operationSignal(),
    cancellationGrace = 3000,
  } = {},
) {
  if (signal?.aborted) throw cancellationError();
  assert(!script.includes('\0'), 'Команда содержит недопустимый нулевой байт');
  const operation = currentOperation();
  return new Promise((resolve, reject) => {
    // A server can accept the connection and never acknowledge the exec channel.
    const channelTimeout = AbortSignal.timeout(Math.min(timeout, 15000));
    const opening = signal
      ? AbortSignal.any([signal, channelTimeout])
      : channelTimeout;
    const cancelOpening = () =>
      reject(
        signal?.aborted
          ? cancellationError()
          : new Error('Сервер не открыл канал SSH-команды вовремя'),
      );
    opening.addEventListener('abort', cancelOpening, { once: true });
    // Keep timeout as the SSH session leader so SSH signals reach its process group.
    client.exec(
      `exec timeout --signal=TERM --kill-after=10s ${Math.max(1, Math.ceil(timeout / 1000))} bash -c ${q('IFS= read -r -d "" __mayplane_script && eval "$__mayplane_script" </dev/null')}`,
      (err, stream) => {
        opening.removeEventListener('abort', cancelOpening);
        if (opening.aborted) {
          stream?.close();
          return;
        }
        if (err) return reject(signal?.aborted ? cancellationError() : err);
        let output = '',
          line = '',
          done = false,
          terminating = false,
          truncated = false;
        let killTimer, confirmationTimer;
        const finish = (error, exitCode) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          clearTimeout(killTimer);
          clearTimeout(confirmationTimer);
          signal?.removeEventListener('abort', abort);
          client.removeListener?.('close', disconnected);
          if (line) log?.(line);
          if (error) reject(error);
          else resolve({ output, exitCode, truncated });
        };
        const disconnected = () => {
          if (signal?.aborted && operation) operation.unconfirmed = true;
          finish(
            signal?.aborted
              ? cancellationError(true)
              : new Error('SSH-соединение прервано'),
          );
        };
        const sendSignal = (name) => {
          try {
            stream.signal(name);
          } catch {
            /* The confirmation timeout reports unsupported signals. */
          }
        };
        const abort = () => {
          if (done || terminating) return;
          terminating = true;
          clearTimeout(timer);
          log?.('Прерываем текущую SSH-команду…');
          sendSignal('TERM');
          killTimer = setTimeout(() => sendSignal('KILL'), cancellationGrace);
          confirmationTimer = setTimeout(() => {
            if (operation) operation.unconfirmed = true;
            finish(cancellationError(true));
            client.destroy();
          }, cancellationGrace + 7000);
        };
        const timer = setTimeout(() => {
          finish(
            new Error('Превышено время операции. Проверьте состояние сервера.'),
          );
          client.destroy();
        }, timeout + 15000);
        const read = (text) => {
          if (done || truncated) return;
          if (output.length + text.length > limit) {
            if (!truncate) {
              finish(new Error('Превышен лимит вывода команды'));
              client.destroy();
              return;
            }
            text = text.slice(0, limit - output.length);
            truncated = true;
          }
          output += text;
          if (!log) return;
          line += text;
          let index;
          while ((index = line.indexOf('\n')) >= 0) {
            log(line.slice(0, index));
            line = line.slice(index + 1);
          }
        };
        stream.setEncoding('utf8').on('data', read);
        stream.stderr.setEncoding('utf8').on('data', read);
        stream.on('error', (error) => {
          if (signal?.aborted && operation) operation.unconfirmed = true;
          finish(signal?.aborted ? cancellationError(true) : error);
        });
        stream.on('close', (code, exitSignal) => {
          const unconfirmed =
            signal?.aborted && !Number.isInteger(code) && !exitSignal;
          if (unconfirmed && operation) operation.unconfirmed = true;
          finish(
            signal?.aborted
              ? cancellationError(!!unconfirmed)
              : Number.isInteger(code)
                ? null
                : new Error('Сервер не вернул код завершения команды'),
            code,
          );
        });
        client.once?.('close', disconnected);
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) {
          abort();
          stream.end();
        } else {
          // ssh2 cannot send channel signals after EOF. Frame stdin with NUL instead,
          // then evaluate with /dev/null so commands still receive EOF on stdin.
          stream.write(script + '\n\0');
        }
      },
    );
  });
}
export async function put(client, path, text, { preserveMode = false, signal = operationSignal() } = {}) {
  checkCancellation();
  if (signal?.aborted) throw cancellationError();
  let sftp, stream;
  const cancelled = Promise.withResolvers();
  const abort = () => {
    stream?.destroy(cancellationError());
    sftp?.end();
    cancelled.reject(cancellationError());
  };
  signal?.addEventListener('abort', abort, { once: true });
  async function upload() {
    sftp = await new Promise((resolve, reject) =>
      client.sftp((error, session) => {
        if (signal?.aborted) {
          session?.end();
          reject(cancellationError());
        } else if (error) reject(error);
        else resolve(session);
      }),
    );
    checkCancellation();
    const mode = preserveMode
      ? await new Promise((resolve, reject) =>
          sftp.stat(path, (error, attrs) => {
            if (error && error.code !== 2) reject(error);
            else resolve(attrs ? attrs.mode & 0o777 : 0o600);
          }),
        )
      : 0o600;
    checkCancellation();
    await new Promise((resolve, reject) => {
      stream = sftp.createWriteStream(path, { mode });
      stream.on('error', reject);
      stream.on('close', () => {
        if (signal?.aborted) reject(cancellationError());
        else sftp.chmod(path, mode, (e) => (e ? reject(e) : resolve()));
      });
      stream.end(text);
    });
  }
  try {
    await Promise.race([upload(), cancelled.promise]);
    checkCancellation();
  } finally {
    signal?.removeEventListener('abort', abort);
    sftp?.end();
  }
}
export async function copyFile(source, target, path) {
  const a = await new Promise((r, j) =>
    source.sftp((e, s) => (e ? j(e) : r(s))),
  );
  const b = await new Promise((r, j) =>
    target.sftp((e, s) => (e ? j(e) : r(s))),
  );
  const timer = setTimeout(
    () => {
      source.destroy();
      target.destroy();
    },
    60 * 60 * 1000,
  );
  try {
    await pipeline(
      a.createReadStream(path),
      b.createWriteStream(path, { mode: 0o600 }),
    );
  } finally {
    clearTimeout(timer);
    a.end();
    b.end();
  }
  const sourceSum = (await run(source, `sha256sum ${q(path)}`)).split(/\s/)[0];
  const targetSum = (await run(target, `sha256sum ${q(path)}`)).split(/\s/)[0];
  assert(
    /^[a-f0-9]{64}$/.test(sourceSum) && sourceSum === targetSum,
    'Контрольные суммы копии не совпали',
  );
}
export async function metrics(client, { signal } = {}) {
  let output = await run(
    client,
    `cpu_snapshot() { awk '/^cpu / {for(i=2;i<=9;i++) total+=$i; printf "%.0f %.0f\\n",total,$5+$6}' /proc/stat; }
read total idle < <(cpu_snapshot)
sleep 1
read total2 idle2 < <(cpu_snapshot)
if [ "$total2" -gt "$total" ]; then echo "CPU:$((100*(total2-total-idle2+idle)/(total2-total)))"; fi
awk '/^MemTotal:/ {t=$2*1024} /^MemAvailable:/ {a=$2*1024;have=1} /^MemFree:/ {f=$2*1024} END {if(t>0) {if(!have)a=f; printf "MEM_TOTAL:%.0f\\nMEM_USED:%.0f\\nMEM_AVAILABLE:%.0f\\n",t,t-a,a}}' /proc/meminfo
df -Pk / | awk 'NR==2 && $2>0 {printf "DISK_TOTAL:%.0f\\nDISK_USED:%.0f\\nDISK_AVAILABLE:%.0f\\n",$2*1024,$3*1024,$4*1024}'
echo "CORES:$(nproc)"
if docker compose version >/dev/null 2>&1; then echo 'DOCKER:yes'; else echo 'DOCKER:no'; fi`,
    { timeout: 20000, signal },
  );
  output += await run(
    client,
    `printf 'UPTIME:'; cut -d ' ' -f 1 /proc/uptime
ip -4 -o addr show scope global 2>/dev/null | awk 'NR==1 {split($4,a,"/"); print "IPV4:"a[1]}' || true
ip -6 -o addr show scope global 2>/dev/null | awk 'NR==1 {split($4,a,"/"); print "IPV6:"a[1]}' || true
awk -F '[: ]+' 'NR>2 && $2!="lo" {rx+=$3;tx+=$11} END {printf "RX:%.0f\\nTX:%.0f\\n",rx,tx}' /proc/net/dev`,
    { timeout: 10000, signal },
  );
  return parseMetricsOutput(output);
}

export function parseMetricsOutput(output) {
  const m = Object.fromEntries(
    output
      .trim()
      .split('\n')
      .map((l) => {
        const index = l.indexOf(':');
        return [l.slice(0, index), l.slice(index + 1)];
      }),
  );
  const numeric = (key) => (m[key]?.trim() ? Number(m[key]) : null);
  const resources = resourceMetrics({
    cpu: numeric('CPU'),
    cpuCores: numeric('CORES'),
    memoryTotalBytes: numeric('MEM_TOTAL'),
    memoryUsedBytes: numeric('MEM_USED'),
    memoryAvailableBytes: numeric('MEM_AVAILABLE'),
    diskTotalBytes: numeric('DISK_TOTAL'),
    diskUsedBytes: numeric('DISK_USED'),
    diskAvailableBytes: numeric('DISK_AVAILABLE'),
  });
  return {
    ...resources,
    platform: 'linux',
    ipv4: m.IPV4 || '',
    ipv6: m.IPV6 || '',
    uptime: Number(m.UPTIME) || null,
    networkRx: m.RX === undefined ? null : Number(m.RX),
    networkTx: m.TX === undefined ? null : Number(m.TX),
    status: m.DOCKER === 'yes' ? 'online' : 'needs_setup',
    specs: `${resources.cpuCores ?? '—'} vCPU · ${formatBytes(resources.memoryTotalBytes)} RAM · Linux`,
    checkedAt: new Date().toISOString(),
  };
}
