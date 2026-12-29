import { randomBytes } from 'node:crypto';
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
async function dispatch(handle, frame, baseUrl, managed) {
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
  await handle(req, res, baseUrl, managed);
  return result.body === undefined ? { id, status: 502 } : result;
}

export const hostedRelay = 'https://relay.pages.mayplane.com';

export function createMcpTunnel({
  db,
  handle,
  env = process.env,
  store,
  ownerVersion,
  panelIdentity = '',
  managedOrigin = hostedRelay,
  onReset = () => {},
}) {
  const disabled = env.MAYPLANE_MCP_RELAY_DISABLED === 'true';
  const custom = !!(env.MAYPLANE_MCP_RELAY_URL || env.MAYPLANE_MCP_RELAY_TOKEN);
  const managed = !disabled && !custom && !!store && !!ownerVersion;
  const origin = disabled
    ? ''
    : relayOrigin(managed ? managedOrigin : env.MAYPLANE_MCP_RELAY_URL);
  let token = managed || disabled ? '' : env.MAYPLANE_MCP_RELAY_TOKEN || '';
  // A partial operator configuration must never silently opt into the hosted service.
  const configured =
    !!origin && (managed || (origin !== hostedRelay && keyPattern.test(token)));
  const endpoint = (secret) =>
    origin + '/' + instanceId(digest(secret)) + '/mcp';
  let url = configured && !managed ? endpoint(token) : '';
  let version = 0;
  db.exec(`CREATE TABLE IF NOT EXISTS mcp_tunnel (id INTEGER PRIMARY KEY CHECK(id=1), endpoint TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS mcp_hosted_tunnel (
      id INTEGER PRIMARY KEY CHECK(id=1), endpoint TEXT NOT NULL, credential TEXT NOT NULL)`);
  const saved = db.prepare('SELECT endpoint FROM mcp_tunnel WHERE id=1').get();
  const hosted = db
    .prepare('SELECT endpoint, credential FROM mcp_hosted_tunnel WHERE id=1')
    .get();
  if (saved && saved.endpoint !== url) db.exec('DELETE FROM mcp_tunnel');
  let enabled = configured && !managed && saved?.endpoint === url;
  if (hosted) {
    if (managed) {
      // The encrypted envelope binds the route to this panel, owner and service.
      // No keys or outbound requests exist until the owner explicitly opts in.
      let data;
      try {
        data = store.decryptJson(hosted.credential);
      } catch {
        /* fail closed */
      }
      if (
        data?.origin === origin &&
        data.panelIdentity === panelIdentity &&
        data.version > 0 &&
        data.version === ownerVersion() &&
        typeof data.token === 'string' &&
        keyPattern.test(data.token) &&
        hosted.endpoint === endpoint(data.token)
      ) {
        token = data.token;
        url = hosted.endpoint;
        version = data.version;
        enabled = true;
      }
    }
    if (!enabled || !managed) forget(hosted.endpoint);
  }
  function forget(resource) {
    db.exec('BEGIN IMMEDIATE');
    try {
      onReset(resource);
      db.exec('DELETE FROM mcp_hosted_tunnel; COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
  function current() {
    if (managed && enabled && version !== ownerVersion()) setEnabled(false);
    return !closed && enabled;
  }
  let closed = false,
    socket,
    retry,
    watchdog,
    failures = 0,
    inflight = 0;
  let error =
    !disabled && !configured && custom
      ? 'Invalid MCP relay configuration.'
      : '';

  function status() {
    current();
    return {
      managed,
      origin,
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
    if (!current() || socket) return;
    const baseUrl = url.slice(0, -4);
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
      if (socket !== ws || !current()) return;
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
      if (socket !== ws || ws.readyState !== WebSocket.OPEN || !current())
        return;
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
          reply = await dispatch(handle, frame, baseUrl, managed);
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

  function setEnabled(value, accepted = false) {
    assert(typeof value === 'boolean' && !closed, 'Invalid tunnel state');
    assert(!value || !disabled, 'Relay is disabled by the operator.', 403);
    assert(!value || configured, 'Configure the MCP relay first.', 409);
    if (enabled === value) return status();
    if (managed && value) {
      assert(
        accepted === true,
        'Confirm the Relay privacy notice before enabling the tunnel.',
        409,
      );
      version = ownerVersion();
      assert(version > 0, 'Owner login required', 403);
      const next = randomBytes(32).toString('hex');
      const credential = store.encryptJson({
        token: next,
        origin,
        version,
        panelIdentity,
      });
      db.prepare('INSERT INTO mcp_hosted_tunnel VALUES (1, ?, ?)').run(
        endpoint(next),
        credential,
      );
      token = next;
      url = endpoint(token);
    } else if (managed) {
      forget(url);
      token = url = '';
    } else if (value) {
      db.prepare('INSERT OR REPLACE INTO mcp_tunnel VALUES (1, ?)').run(url);
    } else db.exec('DELETE FROM mcp_tunnel');
    enabled = value;
    error = '';
    failures = 0;
    if (enabled) connect();
    else disconnect();
    return status();
  }
  if (enabled) queueMicrotask(connect);
  return {
    status,
    setEnabled,
    ownerChanged() {
      if (managed && !closed) current();
    },
    close() {
      closed = true;
      disconnect();
    },
  };
}
