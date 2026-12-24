import { randomBytes, randomUUID } from 'node:crypto';
import { resourceMetrics, metricSample } from '../lib/machine-metrics.mjs';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { WebSocketServer, WebSocket } from 'ws';
import { assert, equal, requestPath } from './security.mjs';
import { projectPath } from './machine-process.mjs';
import { workspaceMediaWireSize, workspaceOperations, workspaceTimeoutError } from './workspace-files.mjs';

export function attachConnectors(server, store) {
  const peers = new Map(),
    pairing = new Map(),
    tickets = new Map();
  let closed = false;
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: workspaceMediaWireSize,
    perMessageDeflate: false,
  });
  const send = (socket, data) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(data));
  };
  function workspaceRequest(peer, request, requestId, signal) {
    assert(!signal.aborted, workspaceTimeoutError().message, 504);
    return new Promise((resolve, reject) => {
      const finish = (result, error, status) => {
        signal.removeEventListener('abort', abort);
        peer.inspections.delete(requestId);
        if (result && typeof result === 'object') resolve(result);
        else reject(Object.assign(new Error(typeof error === 'string' ? error.slice(0, 300) : 'Коннектор не вернул данные.'), {
          status: Number.isInteger(status) && status >= 400 && status <= 599 ? status : 502,
        }));
      };
      const abort = () => {
        send(peer.ws, { type: 'workspace-cancel', id: requestId });
        finish(null, workspaceTimeoutError().message, 504);
      };
      signal.addEventListener('abort', abort, { once: true });
      finish.media =
        request.type === 'workspace' &&
        request.operation === 'file' &&
        request.options?.media === true;
      peer.inspections.set(requestId, finish);
      send(peer.ws, { ...request, id: requestId });
    });
  }
  const upgrade = (req, socket, head) => {
    if (socket.destroyed) return;
    if (requestPath(req.url) !== '/api/connector') return;
    const key = String(req.headers.authorization || '').replace(/^Bearer /, '');
    const pair = pairing.get(key);
    const machine =
      pair && pair.expires > Date.now()
        ? null
        : store
            .list('servers')
            .filter((s) => s.transport === 'connector')
            .find((s) =>
              equal(store.get('servers', s.id)?.secret.connectorToken, key),
            );
    if (
      key.length < 24 ||
      req.headers.origin ||
      (!machine && (!pair || pair.expires <= Date.now()))
    ) {
      // The WebSocket library does not own rejected upgrade sockets.
      socket.on('error', () => {});
      socket.end(
        'HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
      );
      return;
    }
    if (pair) pairing.delete(key);
    wss.handleUpgrade(req, socket, head, (ws) => {
      const id = machine?.id || randomUUID();
      const token = machine ? null : randomBytes(32).toString('base64url');
      const peer = { ws, streams: new Map(), inspections: new Map(), workspaceFiles: false, alive: true, id };
      const previous = peers.get(id);
      if (previous) {
        for (const finish of previous.inspections.values()) finish(null, 'Подключение заменено другим коннектором', 409);
        for (const stream of previous.streams.values())
          stream.events.emit(
            'error',
            new Error('Подключение заменено другим коннектором'),
          );
        previous.streams.clear();
        previous.ws.close(4009, 'Подключение заменено');
      }
      peers.set(id, peer);
      if (!machine)
        store.save(
          'servers',
          {
            id,
            name: pair.name,
            transport: 'connector',
            host: '',
            port: 0,
            username: '',
            region: 'Личный компьютер',
            status: 'offline',
            platform: 'unknown',
            cpu: null,
            memory: null,
            disk: null,
            specs: 'Ожидаем сведения',
          },
          { connectorToken: token },
        );
      send(ws, { type: 'paired', machineId: id, ...(token ? { token } : {}) });
      if (pair) {
        pair.status = 'paired';
        pair.machineId = id;
      }
      ws.on('pong', () => {
        peer.alive = true;
      });
      ws.on('message', (raw) => {
        const large = raw.length > 1024 * 1024;
        // A media response can arrive just after its request timed out.
        if (large && ![...peer.inspections.values()].some((finish) => finish.media)) return;
        let data;
        try {
          data = JSON.parse(raw.toString());
        } catch {
          ws.close(1008);
          return;
        }
        if (closed) return;
        if (large && !(data.type === 'workspace-result' && peer.inspections.get(data.id)?.media))
          return;
        if (
          data.type === 'metrics' &&
          data.metrics &&
          typeof data.metrics === 'object'
        ) {
          const s = store.get('servers', id);
          if (!s) return ws.close();
          const m = data.metrics;
          peer.workspaceFiles = data.workspaceFiles === true;
          peer.chatFiles = data.chatFiles === true;
          Object.assign(s, {
            ...resourceMetrics(m),
            status: 'online',
            managedConnector: data.managedConnector === true,
            platform: ['linux', 'darwin', 'win32'].includes(m.platform)
              ? m.platform
              : 'unknown',
            specs: String(m.specs || '').slice(0, 200),
            ipv4: String(m.ipv4 || '').slice(0, 64),
            ipv6: String(m.ipv6 || '').slice(0, 64),
            uptime: Number.isFinite(m.uptime) ? m.uptime : null,
            networkRx:
              Number.isFinite(m.networkRx) && m.networkRx >= 0
                ? m.networkRx
                : null,
            networkTx:
              Number.isFinite(m.networkTx) && m.networkTx >= 0
                ? m.networkTx
                : null,
            checkedAt: new Date().toISOString(),
            hostname: String(m.hostname || '').slice(0, 200),
            username: String(m.username || '').slice(0, 200),
          });
          if (typeof m.homePath === 'string') {
            try {
              s.homePath = projectPath(m.homePath, s.platform);
            } catch {
              /* Ignore invalid connector metadata. */
            }
          }
          s.history = [...(s.history || []), metricSample(s)].slice(-120);
          store.save('servers', s);
        }
        if (data.type === 'workspace-result') {
          peer.inspections.get(data.id)?.(data.result, data.error, data.status);
          return;
        }
        const stream = peer.streams.get(data.id);
        if (!stream) return;
        if (data.type === 'stdout' || data.type === 'stderr')
          stream[data.type].write(
            Buffer.from(String(data.data || ''), 'base64'),
          );
        if (data.type === 'exit') {
          stream.events.emit('close', data.code);
          stream.stdout.end();
          stream.stderr.end();
          peer.streams.delete(data.id);
        }
        if (data.type === 'process-error') {
          stream.events.emit(
            'error',
            new Error('Не удалось запустить агент на компьютере'),
          );
          peer.streams.delete(data.id);
        }
      });
      ws.on('error', () => {});
      ws.on('close', () => {
        for (const finish of peer.inspections.values()) finish(null, 'Компьютер отключился', 409);
        if (closed || peers.get(id) !== peer) return;
        peers.delete(id);
        const s = store.get('servers', id);
        if (s) {
          s.status = 'offline';
          store.save('servers', s);
        }
        for (const stream of peer.streams.values())
          stream.events.emit('error', new Error('Компьютер отключился'));
        peer.streams.clear();
      });
    });
  };
  server.on('upgrade', upgrade);
  const timer = setInterval(() => {
    for (const [key, p] of pairing)
      if (p.expires < Date.now()) pairing.delete(key);
    for (const [id, p] of tickets)
      if (p.expires + 300000 < Date.now()) tickets.delete(id);
    for (const peer of peers.values()) {
      if (!peer.alive) peer.ws.terminate();
      else {
        peer.alive = false;
        peer.ws.ping();
      }
    }
  }, 15000);
  timer.unref();
  return {
    upgrade,
    pair(name) {
      assert(pairing.size < 16, 'Слишком много кодов подключения', 429);
      assert(
        typeof name === 'string' && name.trim() && name.length <= 64,
        'Укажите имя компьютера',
      );
      const code = randomBytes(24).toString('base64url');
      const ticket = {
        id: randomUUID(),
        name: name.trim(),
        expires: Date.now() + 300000,
        status: 'pending',
      };
      pairing.set(code, ticket);
      tickets.set(ticket.id, ticket);
      return {
        code,
        expiresIn: 300,
        pairingId: ticket.id,
        expiresAt: ticket.expires,
      };
    },
    pairStatus(id, cancel = false) {
      const ticket = tickets.get(id);
      assert(ticket, 'Подключение не найдено или истекло', 404);
      if (
        ticket.status === 'pending' &&
        (cancel || ticket.expires <= Date.now())
      ) {
        ticket.status = cancel ? 'cancelled' : 'expired';
        for (const [key, value] of pairing)
          if (value === ticket) pairing.delete(key);
      }
      return {
        status: ticket.status,
        machineId: ticket.machineId || null,
        expiresAt: ticket.expires,
        ...(ticket.machineId && {
          online: store.get('servers', ticket.machineId)?.status === 'online' && peers.has(ticket.machineId),
        }),
      };
    },
    connected: (id) => peers.has(id),
    cancelPairings() {
      pairing.clear();
      for (const ticket of tickets.values())
        if (ticket.status === 'pending') ticket.status = 'cancelled';
    },
    revoke(id) {
      peers.get(id)?.ws.close(1000, 'Доступ отозван');
    },
    inspect(id, operation, options, signal) {
      const peer = peers.get(id);
      assert(peer, 'Компьютер отключён. Запустите коннектор.', 409);
      assert(peer.workspaceFiles, 'Обновите коннектор на компьютере для просмотра файлов и Git.', 409);
      assert(workspaceOperations.includes(operation), 'Неизвестная операция просмотра');
      return workspaceRequest(peer, { type: 'workspace', operation, options }, randomUUID(), signal);
    },
    async stageChatFiles(id, files, signal) {
      const peer = peers.get(id);
      assert(peer, 'Компьютер отключён. Запустите коннектор.', 409);
      assert(peer.chatFiles, 'Обновите коннектор на компьютере для отправки вложений.', 409);
      const requestId = randomUUID();
      const release = async () => send(peer.ws, { type: 'workspace-cancel', id: requestId });
      const result = await workspaceRequest(peer, {
        type: 'chat-files',
        files: files.map(({ name, imageType, bytes }) => ({
          name, imageType, data: bytes.toString('base64'),
        })),
      }, requestId, signal);
      try {
        assert(Array.isArray(result.paths) && result.paths.length === files.length, 'Коннектор не вернул пути вложений', 502);
        for (const path of result.paths) projectPath(path, store.get('servers', id)?.platform);
        return { paths: result.paths, release };
      } catch (error) {
        await release();
        throw error;
      }
    },
    async open(id, options) {
      const peer = peers.get(id);
      assert(peer, 'Компьютер отключён. Запустите коннектор.', 409);
      assert(
        peer.streams.size < 12,
        'Достигнут лимит процессов на компьютере',
        429,
      );
      const processId = randomUUID();
      const stream = {
        input: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        events: new EventEmitter(),
        close: () => {
          send(peer.ws, { type: 'kill', id: processId });
          peer.streams.delete(processId);
        },
      };
      stream.input.on('data', (chunk) => {
        const frameSize = 512 * 1024;
        for (let offset = 0; offset < chunk.length; offset += frameSize)
          send(peer.ws, {
            type: 'stdin',
            id: processId,
            data: chunk.subarray(offset, offset + frameSize).toString('base64'),
          });
      });
      peer.streams.set(processId, stream);
      send(peer.ws, { type: 'spawn', id: processId, ...options });
      return stream;
    },
    close() {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      server.off('upgrade', upgrade);
      for (const p of peers.values()) p.ws.terminate();
      peers.clear();
      wss.close();
    },
  };
}
