import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import {
  connectPath,
  decodeBody,
  digest,
  instanceId,
  keyPattern,
  maxInflight,
  publicRoute,
  relayOrigin,
  requestHeaders,
  requestLimit,
  requestTimeout,
  responseHeaders,
  responseLimit,
} from './mcp-tunnel-wire.mjs';

const deny = (res, status) => res.writeHead(status).end();

function receive(peer, raw) {
  try {
    const { id, status, headers = {}, body = '' } = JSON.parse(raw.toString());
    const entry = peer.pending.get(id);
    if (!entry) return; // A late response or a request from another instance.
    if (!Number.isInteger(status) || status < 200 || status > 599)
      throw new Error('Bad status');
    const data = decodeBody(body, responseLimit);
    const clean = responseHeaders(headers, status, entry.url);
    entry.res.writeHead(status, clean).end(data);
    entry.finish();
  } catch {
    peer.ws.terminate();
  }
}

async function forward(req, res, peer, url) {
  if (peer.ws.readyState !== WebSocket.OPEN) return deny(res, 503);
  const now = Date.now();
  if (now >= peer.reset) {
    peer.reset = now + 60000;
    peer.requests = 0;
  }
  if (
    ++peer.requests > 240 ||
    peer.pending.size >= maxInflight ||
    peer.ws.bufferedAmount > 2 * responseLimit
  )
    return deny(res, 429);
  if (Number(req.headers['content-length']) > requestLimit)
    return deny(res, 413);
  if (req.headers['content-encoding']) return deny(res, 415);
  const id = randomUUID();
  const finish = () => {
    peer.pending.delete(id);
    clearTimeout(timer);
    res.off('close', finish);
  };
  const timer = setTimeout(() => {
    finish();
    deny(res, 504);
  }, requestTimeout);
  timer.unref();
  peer.pending.set(id, { res, url, finish });
  res.once('close', finish);
  try {
    const headers = requestHeaders(req.headers);
    if (
      Object.keys(headers).some((name) => req.headersDistinct[name].length > 1)
    )
      return deny(res, 400);
    const chunks = [];
    let size = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > requestLimit || req.method === 'GET') return deny(res, 413);
      chunks.push(chunk);
    }
    if (!peer.pending.has(id)) return;
    if (peer.ws.readyState !== WebSocket.OPEN) return deny(res, 503);
    peer.ws.send(
      JSON.stringify({
        id,
        method: req.method,
        url,
        headers,
        body: Buffer.concat(chunks).toString('base64'),
      }),
    );
  } catch {
    if (!res.headersSent && !res.destroyed) deny(res, 400);
  }
}

// One process owns both the HTTP request and the corresponding WebSocket.
// Only credentials explicitly enrolled by the operator can claim a route.
export function createMcpRelay({ env = process.env } = {}) {
  const origin = relayOrigin(env.MAYPLANE_MCP_RELAY_URL);
  const allowed = new Set(
    (env.MAYPLANE_MCP_RELAY_TOKEN_HASHES || '')
      .split(',')
      .map((hash) => hash.trim()),
  );
  if (!origin || ![...allowed].every((hash) => keyPattern.test(hash)))
    throw new Error(
      'Configure MAYPLANE_MCP_RELAY_URL and MAYPLANE_MCP_RELAY_TOKEN_HASHES.',
    );
  const host = new URL(origin).host;
  const peers = new Map();
  const wss = new WebSocketServer({
    noServer: true,
    clientTracking: false,
    perMessageDeflate: false,
    maxPayload: 1536 * 1024,
  });
  const server = createServer(
    {
      headersTimeout: 10000,
      requestTimeout: 15000,
      connectionsCheckingInterval: 2000,
    },
    (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      );
      if (req.headers.host !== host) return deny(res, 421);
      const route = publicRoute(req.method, req.url);
      const peer = route && peers.get(route.id);
      if (!peer) return deny(res, 404);
      void forward(req, res, peer, route.url);
    },
  );
  server.maxConnections = 512;
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    const key = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization || '');
    const hash = key && digest(key[1]);
    if (
      req.url !== connectPath ||
      req.headers.host !== host ||
      req.headers.origin !== undefined ||
      !allowed.has(hash) ||
      req.headersDistinct.authorization.length !== 1
    ) {
      socket.end(
        'HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
      );
      return;
    }
    const id = instanceId(hash);
    if (peers.has(id)) {
      socket.end(
        'HTTP/1.1 409 Conflict\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
      );
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const peer = {
        ws,
        alive: true,
        pending: new Map(),
        reset: 0,
        requests: 0,
      };
      peers.set(id, peer);
      ws.on('pong', () => {
        peer.alive = true;
      });
      ws.on('message', (raw) => receive(peer, raw));
      ws.on('error', () => ws.terminate());
      ws.on('close', () => {
        peers.delete(id);
        for (const { res, finish } of peer.pending.values()) {
          finish();
          if (!res.headersSent && !res.destroyed) deny(res, 503);
        }
      });
    });
  });
  const timer = setInterval(() => {
    for (const peer of peers.values()) {
      if (!peer.alive) peer.ws.terminate();
      else {
        peer.alive = false;
        peer.ws.ping();
      }
    }
  }, 20000);
  timer.unref();

  return {
    server,
    close() {
      clearInterval(timer);
      for (const { ws } of peers.values()) ws.terminate();
      wss.close();
      server.close();
      server.closeAllConnections();
    },
  };
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const relay = createMcpRelay();
  const port = Number(process.env.MAYPLANE_MCP_RELAY_PORT || 8791);
  relay.server.listen(port, '127.0.0.1', () =>
    console.log('MayPlane MCP relay listening on 127.0.0.1:' + port),
  );
  process.once('SIGINT', () => relay.close());
  process.once('SIGTERM', () => relay.close());
}
