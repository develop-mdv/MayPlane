import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';
import { createInterface } from 'node:readline/promises';
import { WebSocket } from 'ws';
import { localMetrics, localProcess, projectPath } from './machine-process.mjs';
import { assert } from './security.mjs';
import { configureConnectorService } from './connector-service.mjs';
import { inspectWorkspace, workspaceTimeout } from './workspace-files.mjs';
import { chatAttachmentLimit, chatFileWireSize } from '../lib/chat-attachments.mjs';
import { stageLocalChatFiles } from './chat-attachments.mjs';

if (process.argv.includes('--help')) {
  console.log(
    'MayPlane connector\n  --url https://panel.example.com  Адрес панели\n  --pair  Подключиться с новым одноразовым кодом\n  --install-service  Включить автозапуск после подключения\n  --uninstall-service  Отключить автозапуск\n  --data-dir <path>  Отдельный профиль подключения',
  );
  process.exit(0);
}

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const directory =
  arg('--data-dir') || join(os.homedir(), '.mayplane-connector');
const configPath = join(directory, 'connection.json');
if (
  process.argv.includes('--install-service') ||
  process.argv.includes('--uninstall-service')
) {
  try {
    configureConnectorService(
      process.argv.includes('--install-service') ? 'install' : 'remove',
      directory,
    );
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
  process.exit(0);
}
let config;
try {
  config = JSON.parse(readFileSync(configPath, 'utf8'));
} catch {}
const { connectorEndpoint } = await import('../lib/machine-connection.mjs');
const url = new URL(
  connectorEndpoint(
    arg('--url') || config?.url || 'ws://127.0.0.1:8788/api/connector',
  ),
);
assert(
  url.protocol === 'wss:' ||
    (url.protocol === 'ws:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)),
  'Для удалённой панели нужен wss://',
);
assert(
  !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    url.pathname === '/api/connector',
  'Используйте адрес wss://панель/api/connector',
);
let token = config?.url === url.href ? config.token : '';
if (process.argv.includes('--pair')) token = '';
if (!token) {
  const prompt = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  token = (await prompt.question('Одноразовый код из панели: ')).trim();
  prompt.close();
}
let stopped = false,
  socket,
  retry;
const processes = new Map();
function connect() {
  socket = new WebSocket(url, {
    headers: { Authorization: `Bearer ${token}` },
    maxPayload: chatFileWireSize,
  });
  const connection = socket;
  const inspections = new Map();
  const stagedChats = new Map();
  const releaseChatFiles = (id) => {
    const release = stagedChats.get(id);
    stagedChats.delete(id);
    if (release) void release().catch(() => {});
  };
  const send = (data) => {
    if (connection.readyState === WebSocket.OPEN) connection.send(JSON.stringify(data));
  };
  const metrics = () => send({ type: 'metrics', metrics: localMetrics(), workspaceFiles: true, chatFiles: true });
  let interval;
  socket.on('open', () => {
    console.log('MayPlane: защищённое соединение с панелью открыто');
    metrics();
    interval = setInterval(metrics, 10000);
  });
  socket.on('message', (raw) => {
    let message;
    try {
      message = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (message.type === 'workspace-cancel') {
      inspections.get(message.id)?.abort();
      releaseChatFiles(message.id);
      return;
    }
    if (message.type === 'workspace' || message.type === 'chat-files') {
      if (typeof message.id !== 'string' || inspections.has(message.id) || stagedChats.has(message.id)) return;
      const reply = (body) => send({ type: 'workspace-result', id: message.id, ...body });
      if (inspections.size >= 8)
        return reply({ error: 'Компьютер обрабатывает другие запросы. Повторите попытку.', status: 429 });
      const controller = new AbortController();
      const staging = message.type === 'chat-files';
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(staging ? 45000 : workspaceTimeout)]);
      inspections.set(message.id, controller);
      const perform = async () => {
        if (!staging) return inspectWorkspace(message.operation, message.options, undefined, signal);
        assert(Array.isArray(message.files), 'Некорректные вложения');
        const files = message.files.map(({ name, imageType, data }) => {
          assert(typeof name === 'string' && typeof data === 'string', 'Некорректное вложение');
          const bytes = Buffer.from(data, 'base64');
          return { name, imageType, bytes, size: bytes.length };
        });
        const limit = chatAttachmentLimit(files);
        assert(!limit, limit, 413);
        const { paths, release } = await stageLocalChatFiles(files, signal);
        if (signal.aborted) {
          await release();
          signal.throwIfAborted();
        }
        stagedChats.set(message.id, release);
        return { paths };
      };
      void perform()
        .then((result) => reply({ result }), (error) => reply({ error: error.message, status: error.status }))
        .finally(() => inspections.delete(message.id));
      return;
    }
    if (message.type === 'paired') {
      if (message.token) {
        token = message.token;
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        writeFileSync(configPath, JSON.stringify({ url: url.href, token }), {
          mode: 0o600,
        });
      }
      console.log('Компьютер подключён. Для отключения нажмите Ctrl+C.');
      return;
    }
    const child = processes.get(message.id);
    if (message.type === 'stdin')
      child?.input.write(Buffer.from(String(message.data || ''), 'base64'));
    if (message.type === 'kill') {
      child?.close();
      processes.delete(message.id);
    }
    if (message.type === 'spawn') {
      if (processes.size >= 12)
        return send({ type: 'process-error', id: message.id });
      try {
        if (message.cwd) projectPath(message.cwd, process.platform);
        const childProcess = localProcess({
          provider: message.provider,
          operation: message.operation,
          cwd: message.cwd,
          profileId: message.profileId,
          profileFormat: message.profileFormat,
          profileVendor: message.profileVendor,
          profileCredential: message.profileCredential,
          nativeDesktop: message.nativeDesktop === true,
        });
        processes.set(message.id, childProcess);
        for (const type of ['stdout', 'stderr'])
          childProcess[type].on('data', (chunk) => {
            if (socket.bufferedAmount > 8 * 1024 * 1024)
              return childProcess.close();
            send({ type, id: message.id, data: chunk.toString('base64') });
          });
        childProcess.events.on('error', () => {
          send({ type: 'process-error', id: message.id });
          processes.delete(message.id);
        });
        childProcess.events.on('close', (code) => {
          send({ type: 'exit', id: message.id, code });
          processes.delete(message.id);
        });
      } catch {
        send({ type: 'process-error', id: message.id });
      }
    }
  });
  socket.on('unexpected-response', (_req, response) => {
    if ([401, 403].includes(response.statusCode)) {
      stopped = true;
      console.error(
        'Код истёк или доступ отозван. Создайте новое подключение в панели.',
      );
      socket.terminate();
    }
  });
  socket.on('error', () => {});
  socket.on('close', (code) => {
    if (code === 4009) {
      stopped = true;
      console.log('Подключение передано другому экземпляру коннектора.');
    }
    clearInterval(interval);
    for (const controller of inspections.values()) controller.abort();
    for (const id of stagedChats.keys()) releaseChatFiles(id);
    for (const p of processes.values()) p.close();
    processes.clear();
    if (!stopped) {
      console.log('Связь прервана. Повторное подключение через 5 секунд…');
      retry = setTimeout(connect, 5000);
    }
  });
}
function stop() {
  stopped = true;
  clearTimeout(retry);
  for (const p of processes.values()) p.close();
  socket?.close();
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
connect();
