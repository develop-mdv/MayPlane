import { Readable } from 'node:stream';
import { WebSocket } from 'ws';
import { assert } from './security.mjs';
import {
  allowedRoute,
  connectPath,
  decodeBody,
  digest,
  instanceId,
  keyPattern,
  maxInflight,
  relayOrigin,
  requestHeaders,
  requestLimit,
  responseHeaders,
  responseLimit,
} from './mcp-tunnel-wire.mjs';

// The only destination is the in-process MCP handler. No local HTTP listener,
// arbitrary upstream URL, authenticated panel session or private-network proxy.
async function dispatch(handle, frame, baseUrl) {
  const { id, method, url } = frame;
  if (!allowedRoute(method, url)) return { id, status: 404 };
  const bytes = decodeBody(frame.body, requestLimit);
  const req = Object.assign(Readable.from(bytes.length ? [bytes] : []), {
    method,
    url,
    headers: {
      ...requestHeaders(frame.headers),
      host: new URL(baseUrl).host,
      'content-length': String(bytes.length),
    },
    socket: { remoteAddress: 'mcp-relay' },
  });
  const result = { id, headers: {}, status: 200 };
  const res = {
    writeHead(status, headers = {}) {
      result.status = status;
      result.headers = responseHeaders(headers, status, url);
      return res;
    },
    end(data = '') {
      const body = Buffer.from(data);
      if (body.length > responseLimit) throw new Error('Oversize response');
      result.body = body.toString('base64');
    },
  };
  await handle(req, res, baseUrl);
  return result.body === undefined ? { id, status: 502 } : result;
}

export function createMcpTunnel({ db, handle, env = process.env }) {
  const origin = relayOrigin(env.MAYPLANE_MCP_RELAY_URL);
  const token = env.MAYPLANE_MCP_RELAY_TOKEN || '';
  const configured = !!origin && keyPattern.test(token);
  const baseUrl = configured ? origin + '/' + instanceId(digest(token)) : '';
  const url = baseUrl && baseUrl + '/mcp';
  db.exec(
    'CREATE TABLE IF NOT EXISTS mcp_tunnel (id INTEGER PRIMARY KEY CHECK(id=1), endpoint TEXT NOT NULL)',
  );
  const saved = db.prepare('SELECT endpoint FROM mcp_tunnel WHERE id=1').get();
  // Require a new owner opt-in after changing the relay or its credentials.
  if (saved && saved.endpoint !== url) db.exec('DELETE FROM mcp_tunnel');
  let enabled = configured && saved?.endpoint === url;
  let closed = false,
    socket,
    retry,
    watchdog,
    failures = 0,
    inflight = 0;
  let error =
    !configured && (env.MAYPLANE_MCP_RELAY_URL || token)
      ? 'Invalid MCP relay configuration.'
      : '';

  function status() {
    return {
      configured,
      enabled,
      connected: socket?.readyState === WebSocket.OPEN,
      url: enabled ? url : '',
      error,
    };
  }

  function disconnect() {
    clearTimeout(retry);
    clearTimeout(watchdog);
    const ws = socket;
    socket = undefined;
    ws?.terminate();
  }

  function connect() {
    if (closed || !enabled || socket) return;
    const ws = new WebSocket(origin.replace(/^http/, 'ws') + connectPath, {
      headers: { Authorization: 'Bearer ' + token },
      rejectUnauthorized: true,
      followRedirects: false,
      handshakeTimeout: 10000,
      perMessageDeflate: false,
      maxPayload: 256 * 1024,
    });
    socket = ws;
    const alive = () => {
      if (socket !== ws) return;
      clearTimeout(watchdog);
      watchdog = setTimeout(() => ws.terminate(), 60000);
      watchdog.unref();
    };
    ws.on('open', () => {
      if (socket !== ws) return;
      error = '';
      failures = 0;
      alive();
    });
    ws.on('ping', alive);
    ws.on('error', () => {
      if (socket === ws) error = 'Cannot connect to the MCP relay.';
    });
    ws.on('close', () => {
      if (socket !== ws) return;
      socket = undefined;
      clearTimeout(watchdog);
      error ||= 'MCP relay disconnected.';
      const delay =
        Math.min(30000, 1000 * 2 ** failures++) + Math.random() * 500;
      retry = setTimeout(connect, delay);
      retry.unref();
    });
    ws.on('message', async (raw) => {
      if (socket !== ws || ws.readyState !== WebSocket.OPEN) return;
      let frame;
      try {
        frame = JSON.parse(raw.toString());
        if (typeof frame?.id !== 'string' || !/^[a-f0-9-]{36}$/.test(frame.id))
          throw new Error('Invalid request ID');
      } catch {
        return ws.terminate();
      }
      if (ws.bufferedAmount > 2 * responseLimit) return ws.terminate();
      let reply = { id: frame.id, status: 429 };
      if (inflight < maxInflight) {
        inflight++;
        try {
          reply = await dispatch(handle, frame, baseUrl);
        } catch {
          reply = { id: frame.id, status: 502 };
        } finally {
          inflight--;
        }
      }
      if (socket === ws && ws.readyState === WebSocket.OPEN)
        ws.send(JSON.stringify(reply));
    });
  }

  if (enabled) queueMicrotask(connect);
  return {
    status,
    setEnabled(value) {
      assert(typeof value === 'boolean' && !closed, 'Invalid tunnel state');
      assert(!value || configured, 'Configure the MCP relay first.', 409);
      if (enabled === value) return status();
      if (value)
        db.prepare('INSERT OR REPLACE INTO mcp_tunnel VALUES (1, ?)').run(url);
      else db.exec('DELETE FROM mcp_tunnel');
      enabled = value;
      error = '';
      failures = 0;
      if (enabled) connect();
      else disconnect();
      return status();
    },
    close() {
      closed = true;
      disconnect();
    },
  };
}
