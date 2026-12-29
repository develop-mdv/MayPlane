import { randomUUID } from 'node:crypto';
import { createServer, STATUS_CODES } from 'node:http';
import { isIP } from 'node:net';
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
  oauthDiscovery,
  publicRoute,
  relayOrigin,
  requestHeaders,
  requestLimit,
  requestTimeout,
  responseHeaders,
  responseLimit,
} from './mcp-tunnel-wire.mjs';

const deny = (res, status) => res.writeHead(status).end();
const jsonType = 'application/json; charset=utf-8';
const send = (res, status, data, headers = {}) =>
  res
    .writeHead(status, { 'Content-Type': jsonType, ...headers })
    .end(JSON.stringify(data));
const reject = (socket, status) =>
  socket.end(
    'HTTP/1.1 ' +
      status +
      ' ' +
      STATUS_CODES[status] +
      '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
  );
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const minute = 60_000;
const maxPeers = 256;
const maxAddresses = 8192;

// Only the local, explicitly configured edge may set the client address.
// Group IPv6 addresses by /64 so address rotation does not bypass quotas.
function clientAddress(req, trusted) {
  let ip = req.socket.remoteAddress;
  if (trusted) {
    const unix = !ip && !req.socket.remoteFamily;
    if (!unix && !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(ip)) return;
    if (req.headersDistinct['x-mayplane-relay-ip']?.length !== 1) return;
    ip = req.headers['x-mayplane-relay-ip'];
  }
  if (!ip || ip.includes('%')) return;
  if (isIP(ip) === 4) return ip;
  if (isIP(ip) !== 6) return;
  const canonical = new URL('http://[' + ip + ']').hostname.slice(1, -1);
  const [left, right] = canonical
    .split('::')
    .map((part) => (part ? part.split(':') : []));
  const parts = right
    ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right]
    : left;
  if (parts.slice(0, 6).join(':') === '0:0:0:0:0:ffff') {
    const toBytes = (hex) => [parseInt(hex, 16) >> 8, parseInt(hex, 16) & 255];
    return parts.slice(6).flatMap(toBytes).join('.');
  }
  return parts.slice(0, 4).join(':');
}

function consume(budget, key, limit, amount = 1) {
  const now = Date.now();
  if (!budget.until || now >= budget.until) {
    budget.until = now + minute;
    budget.used = Object.create(null);
  }
  const total = (budget.used[key] || 0) + amount;
  budget.used[key] = total;
  return total <= limit;
}

// Route-bound wrappers prevent an OAuth client from accidentally disclosing a
// credential to a different tenant at the same HTTPS origin. Only the panel
// can validate or issue the underlying credential. Neither is stored here.
function unwrap(token, kind, route) {
  const prefix = kind + route + '_';
  if (!token?.startsWith(prefix)) return;
  const secret = token.slice(prefix.length);
  if (/^[\w-]{43}$/.test(secret)) return kind + secret;
}
function wrap(token, kind, route) {
  if (
    typeof token !== 'string' ||
    !token.startsWith(kind) ||
    !/^[\w-]{43}$/.test(token.slice(kind.length))
  )
    throw new Error('Invalid OAuth response');
  return kind + route + '_' + token.slice(kind.length);
}

function challenge(res, peer) {
  return send(
    res,
    401,
    { error: 'invalid_token' },
    {
      'WWW-Authenticate':
        'Bearer resource_metadata="' +
        peer.origin +
        '/.well-known/oauth-protected-resource/' +
        peer.id +
        '/mcp", scope="mcp"',
    },
  );
}

function uniqueParams(input) {
  const params = new URLSearchParams(input);
  if (new Set(params.keys()).size !== params.size) return;
  return params;
}

function publicRequest(req, res, peer, url, headers) {
  const metadata = oauthDiscovery(url, peer.base);
  if (metadata) return send(res, 200, metadata);
  if (url === '/mcp') {
    if (req.method !== 'POST')
      return res.writeHead(405, { Allow: 'POST' }).end();
    const token = unwrap(
      /^Bearer ([\w-]+)$/i.exec(headers.authorization)?.[1],
      'mpoa_',
      peer.id,
    );
    if (!token) return challenge(res, peer);
    headers.authorization = 'Bearer ' + token;
  } else if (headers.authorization !== undefined) {
    return send(res, 400, { error: 'invalid_client' });
  }
  if (req.method === 'GET') {
    const query = uniqueParams(url.slice('/oauth/authorize'.length));
    if (query?.get('resource') !== peer.base + '/mcp')
      return send(res, 400, { error: 'invalid_target' });
    if (
      [
        'access_token',
        'refresh_token',
        'client_secret',
        'code',
        'password',
      ].some((k) => query.has(k))
    )
      return send(res, 400, { error: 'invalid_request' });
  } else {
    const type =
      url === '/oauth/token'
        ? 'application/x-www-form-urlencoded'
        : 'application/json';
    if (headers['content-type']?.split(';')[0].trim().toLowerCase() !== type)
      return deny(res, 415);
  }
}

function tokenRequest(bytes, peer) {
  const params = uniqueParams(bytes.toString('utf8'));
  if (
    !params ||
    !uuid.test(params.get('client_id')) ||
    params.get('resource') !== peer.base + '/mcp'
  )
    return;
  const grant = params.get('grant_type');
  const forwarded = new URLSearchParams();
  if (grant === 'refresh_token') {
    const refresh = unwrap(params.get('refresh_token'), 'mpor_', peer.id);
    if (!refresh || params.has('code') || params.has('code_verifier')) return;
    forwarded.set('refresh_token', refresh);
  } else if (grant === 'authorization_code') {
    if (
      params.has('refresh_token') ||
      !/^mpoc_[\w-]{43}$/.test(params.get('code')) ||
      !/^[a-zA-Z0-9._~-]{43,128}$/.test(params.get('code_verifier') || '')
    )
      return;
    forwarded.set('code', params.get('code'));
    forwarded.set('code_verifier', params.get('code_verifier'));
    if (params.has('redirect_uri'))
      forwarded.set('redirect_uri', params.get('redirect_uri'));
  } else return;
  if (params.has('client_secret') || params.has('client_assertion')) return;
  for (const field of ['client_id', 'grant_type', 'resource', 'scope'])
    if (params.has(field)) forwarded.set(field, params.get(field));
  return Buffer.from(forwarded.toString());
}

// Only the explicitly clicked, canonical panel origin and the one-time ID
// enter this page. Never render a peer's name, markup or arbitrary URL.
function consentPage(res, destination) {
  const nonce = randomUUID();
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': `default-src 'none'; style-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
    'X-Frame-Options': 'DENY',
  });
  const origin = destination.origin;
  const href = origin + '/' + destination.hash;
  return res.end(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Confirm your panel · MayPlane Relay</title>
<style nonce="${nonce}">body{margin:0 auto;padding:10vh 24px;max-width:31rem;font:1rem/1.6 system-ui;color:#192333;background:#f6f7fa}h1{font-size:1.55rem;line-height:1.25}code{display:block;overflow-wrap:anywhere;border:1px solid #d5d9e3;border-radius:8px;padding:12px;background:white}a{display:inline-block;background:#172439;color:white;border-radius:8px;text-decoration:none;padding:10px 20px}a:hover{text-decoration:underline}</style></head>
<body><main><strong>MayPlane Relay</strong><h1>Continue to your MayPlane panel</h1>
<p>Check the address before signing in. Continue only if this is your own panel and you started the connection.</p>
<code>${origin}</code>
<p>This address was supplied by a relay user. MayPlane has not verified the owner.</p>
<a rel="noreferrer noopener" href="${href}">Continue to panel</a>
</main></body></html>`);
}

function publicReply(peer, entry, status, headers, data) {
  const { res, url } = entry;
  if (status >= 300 && status < 400) {
    if (
      status !== 302 ||
      !url.startsWith('/oauth/authorize?') ||
      !headers.location
    )
      return deny(res, 502);
    const destination = new URL(headers.location);
    // Keep only canonical ASCII DNS, IP literals and explicit ports in HTML.
    if (!/^[a-z0-9.:[\]-]+$/i.test(destination.host)) return deny(res, 502);
    if (
      peer.blockedHost &&
      destination.hostname.replace(/\.+$/, '') === peer.blockedHost
    )
      return deny(res, 403);
    if (
      destination.origin === peer.origin ||
      (peer.consentOrigin && peer.consentOrigin !== destination.origin)
    )
      return deny(res, 502);
    peer.consentOrigin = destination.origin;
    return consentPage(res, destination);
  }
  if (url === '/mcp' && status === 401) return challenge(res, peer);
  if (status === 429)
    return send(
      res,
      429,
      { error: 'temporarily_unavailable' },
      { 'Retry-After': '60' },
    );
  if (!data.length)
    return deny(res, status === 202 || status >= 400 ? status : 502);
  if (headers['content-type'] !== jsonType) return deny(res, 502);
  const result = JSON.parse(data.toString('utf8'));
  if (url === '/mcp') {
    if (status >= 400) return deny(res, status);
    if (status !== 200 || result?.jsonrpc !== '2.0') return deny(res, 502);
    const safeHeaders = { 'Content-Type': jsonType };
    const session = headers['mcp-session-id'];
    if (session && uuid.test(session)) safeHeaders['Mcp-Session-Id'] = session;
    return res.writeHead(status, safeHeaders).end(data);
  }
  if (status >= 400) {
    const error = result?.error;
    return send(res, status, {
      error:
        typeof error === 'string' && /^[a-z_]{1,48}$/.test(error)
          ? error
          : 'server_error',
    });
  }
  if (url === '/oauth/register' && status === 201) {
    const grants = result?.grant_types;
    if (
      typeof result?.client_id !== 'string' ||
      !uuid.test(result.client_id) ||
      !Array.isArray(grants) ||
      !grants.includes('authorization_code') ||
      !grants.every((g) =>
        ['authorization_code', 'refresh_token'].includes(g),
      ) ||
      !entry.uris ||
      JSON.stringify(result.redirect_uris) !== JSON.stringify(entry.uris)
    )
      return deny(res, 502);
    return send(res, 201, {
      client_id: result.client_id,
      client_name: entry.clientName,
      redirect_uris: entry.uris,
      token_endpoint_auth_method: 'none',
      response_types: ['code'],
      grant_types: [...new Set(grants)],
      ...(Number.isSafeInteger(result.client_id_issued_at)
        ? { client_id_issued_at: result.client_id_issued_at }
        : {}),
    });
  }
  if (url === '/oauth/token' && status === 200) {
    if (
      !Number.isSafeInteger(result?.expires_in) ||
      result.expires_in < 1 ||
      result.expires_in > 3600 ||
      !['mcp', 'mcp offline_access', 'offline_access mcp'].includes(
        result.scope,
      )
    )
      return deny(res, 502);
    return send(res, 200, {
      token_type: 'Bearer',
      access_token: wrap(result.access_token, 'mpoa_', peer.id),
      expires_in: result.expires_in,
      scope: result.scope,
      ...(result.refresh_token
        ? { refresh_token: wrap(result.refresh_token, 'mpor_', peer.id) }
        : {}),
    });
  }
  return deny(res, 502);
}

function receive(peer, raw, binary) {
  try {
    if (
      binary ||
      !consume(peer.budget, 'frames', 320) ||
      !consume(peer.budget, 'bytes', 32 * 1024 * 1024, raw.length) ||
      !consume(peer.address, 'bytes', 96 * 1024 * 1024, raw.length)
    )
      return peer.ws.terminate();
    if (!peer.pending.size) return;
    const { id, status, headers = {}, body = '' } = JSON.parse(raw.toString());
    const entry = peer.pending.get(id);
    if (!entry || !entry.sent) return;
    if (!Number.isInteger(status) || status < 200 || status > 599)
      throw new Error('Bad status');
    const data = decodeBody(body, responseLimit);
    const clean = responseHeaders(headers, status, entry.url);
    if (peer.public) publicReply(peer, entry, status, clean, data);
    else entry.res.writeHead(status, clean).end(data);
    entry.finish();
  } catch {
    peer.ws.terminate();
  }
}

async function forward(req, res, peer, url) {
  if (peer.ws.readyState !== WebSocket.OPEN) return deny(res, 503);
  if (
    !consume(peer.budget, 'requests', 240) ||
    peer.pending.size >= maxInflight ||
    peer.ws.bufferedAmount > 2 * responseLimit
  )
    return deny(res, 429);
  const limit = peer.public && url !== '/mcp' ? 16384 : requestLimit;
  if (Number(req.headers['content-length']) > limit) return deny(res, 413);
  if (req.headers['content-encoding']) return deny(res, 415);
  const headers = requestHeaders(req.headers);
  if (Object.keys(headers).some((name) => req.headersDistinct[name].length > 1))
    return deny(res, 400);
  if (peer.public) {
    publicRequest(req, res, peer, url, headers);
    if (res.headersSent) return;
  }
  const id = randomUUID();
  const finish = () => {
    peer.pending.delete(id);
    clearTimeout(timer);
    res.off('close', finish);
  };
  const timer = setTimeout(() => {
    finish();
    if (!res.headersSent && !res.destroyed) deny(res, 504);
  }, requestTimeout);
  timer.unref();
  const entry = { res, url, finish, sent: false };
  peer.pending.set(id, entry);
  res.once('close', finish);
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > limit || req.method === 'GET') return deny(res, 413);
      chunks.push(chunk);
    }
    if (!peer.pending.has(id)) return;
    if (peer.ws.readyState !== WebSocket.OPEN) return deny(res, 503);
    let bytes = Buffer.concat(chunks, size);
    if (peer.public && url === '/oauth/token') {
      bytes = tokenRequest(bytes, peer);
      if (!bytes) return send(res, 400, { error: 'invalid_grant' });
    } else if (peer.public && url === '/oauth/register') {
      const input = JSON.parse(bytes.toString('utf8'));
      if (
        !Array.isArray(input?.redirect_uris) ||
        input.redirect_uris.length > 8 ||
        !input.redirect_uris.every(
          (uri) => typeof uri === 'string' && uri.length <= 2048,
        )
      )
        return send(res, 400, { error: 'invalid_redirect_uri' });
      entry.uris = input.redirect_uris;
      entry.clientName =
        typeof input.client_name === 'string'
          ? input.client_name.trim().slice(0, 100)
          : 'MCP client';
      const metadata = {};
      for (const field of [
        'client_name',
        'redirect_uris',
        'grant_types',
        'response_types',
        'token_endpoint_auth_method',
      ])
        if (Object.hasOwn(input, field)) metadata[field] = input[field];
      bytes = Buffer.from(JSON.stringify(metadata));
    }
    peer.ws.send(
      JSON.stringify({
        id,
        method: req.method,
        url,
        headers,
        body: bytes.toString('base64'),
      }),
    );
    entry.sent = true;
  } catch {
    if (!res.headersSent && !res.destroyed) deny(res, 400);
  } finally {
    if (!entry.sent) finish();
  }
}

// Route ownership is a property of the panel's private random token. Only
// hashes pre-enrolled by the operator are admitted in the default private mode.
export function createMcpRelay({ env = process.env } = {}) {
  const origin = relayOrigin(env.MAYPLANE_MCP_RELAY_URL);
  const open = env.MAYPLANE_MCP_RELAY_PUBLIC === 'true';
  const proxy = env.MAYPLANE_MCP_RELAY_TRUST_PROXY === 'true';
  const blocked = env.MAYPLANE_MCP_RELAY_BLOCKED_ORIGIN || '';
  if (blocked && !relayOrigin(blocked))
    throw new Error('Invalid blocked origin.');
  const blockedHost = blocked && new URL(blocked).hostname.replace(/\.+$/, '');
  const hashes = env.MAYPLANE_MCP_RELAY_TOKEN_HASHES || '';
  const allowed = new Set(hashes.split(',').map((hash) => hash.trim()));
  if (
    !origin ||
    (open ? !!hashes : ![...allowed].every((hash) => keyPattern.test(hash)))
  )
    throw new Error(
      'Configure MAYPLANE_MCP_RELAY_URL and either private token hashes or explicit public mode.',
    );
  const host = new URL(origin).host;
  const peers = new Map(),
    addresses = new Map();
  function budgetFor(req) {
    const ip = clientAddress(req, proxy);
    if (!ip) return;
    let budget = addresses.get(ip);
    if (!budget && addresses.size < maxAddresses) {
      budget = { peers: 0, until: 0 };
      addresses.set(ip, budget);
    }
    return budget;
  }
  const wss = new WebSocketServer({
    noServer: true,
    clientTracking: false,
    perMessageDeflate: false,
    autoPong: false,
    maxPayload: 1536 * 1024,
    maxFragments: 128,
    maxBufferedChunks: 1024,
  });
  const server = createServer(
    {
      headersTimeout: 10000,
      requestTimeout: 15000,
      connectionsCheckingInterval: 2000,
      requireHostHeader: true,
      maxHeaderSize: 16384,
    },
    (req, res) => {
      res.on('error', () => res.destroy());
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      );
      if (req.headers.host !== host || req.headersDistinct.host?.length !== 1)
        return deny(res, 421);
      const address = budgetFor(req);
      if (!address) return deny(res, 403);
      if (!consume(address, 'requests', 600)) return deny(res, 429);
      if (req.method === 'GET' && req.url === '/healthz')
        return send(res, 200, { ok: true });
      const route = publicRoute(req.method, req.url);
      const peer = route && peers.get(route.id);
      if (!peer) return deny(res, 404);
      if (
        route.url === '/oauth/register' &&
        !consume(address, 'registrations', 32)
      )
        return deny(res, 429);
      void forward(req, res, peer, route.url).catch(() => {
        if (!res.headersSent && !res.destroyed) deny(res, 400);
      });
    },
  );
  server.maxConnections = 512;
  server.maxRequestsPerSocket = 256;
  server.setTimeout(requestTimeout + 5000, (socket) => socket.destroy());
  server.on('clientError', (_error, socket) => socket.destroy());
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    const address = budgetFor(req);
    if (!address) return reject(socket, 403);
    if (!consume(address, 'upgrades', 30)) return reject(socket, 429);
    const key = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization || '');
    const hash = key && digest(key[1]);
    if (
      req.method !== 'GET' ||
      req.url !== connectPath ||
      req.headers.host !== host ||
      req.headersDistinct.host?.length !== 1 ||
      req.headers.origin !== undefined ||
      !hash ||
      (!open && !allowed.has(hash)) ||
      req.headersDistinct.authorization?.length !== 1 ||
      req.headers['sec-websocket-protocol'] !== undefined
    )
      return reject(socket, 403);
    const id = instanceId(hash);
    if (peers.has(id)) return reject(socket, 409);
    if (peers.size >= maxPeers || address.peers >= 12)
      return reject(socket, 429);
    try {
      wss.handleUpgrade(req, socket, head, (ws) => {
        const peer = {
          id,
          origin,
          base: origin + '/' + id,
          public: open,
          blockedHost,
          ws,
          alive: true,
          pending: new Map(),
          budget: {},
          address,
        };
        address.peers++;
        peers.set(id, peer);
        ws.on('pong', () => {
          if (!consume(peer.budget, 'control', 30)) return ws.terminate();
          peer.alive = true;
        });
        ws.on('ping', (bytes) => {
          if (!consume(peer.budget, 'control', 30)) return ws.terminate();
          ws.pong(bytes);
        });
        ws.on('message', (raw, binary) => receive(peer, raw, binary));
        ws.on('error', () => ws.terminate());
        ws.on('close', () => {
          address.peers--;
          peers.delete(id);
          for (const { res, finish } of peer.pending.values()) {
            finish();
            if (!res.headersSent && !res.destroyed) deny(res, 503);
          }
        });
      });
    } catch {
      socket.destroy();
    }
  });
  const timer = setInterval(() => {
    for (const [ip, address] of addresses)
      if (!address.peers && address.until <= Date.now()) addresses.delete(ip);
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
  if (
    process.env.LISTEN_PID === String(process.pid) &&
    process.env.LISTEN_FDS === '1'
  ) {
    relay.server.listen({ fd: 3 }, () =>
      console.log('MayPlane MCP relay listening on the systemd socket'),
    );
  } else {
    const port = Number(process.env.MAYPLANE_MCP_RELAY_PORT || 8791);
    relay.server.listen(port, '127.0.0.1', () =>
      console.log('MayPlane MCP relay listening on 127.0.0.1:' + port),
    );
  }
  process.once('SIGINT', () => relay.close());
  process.once('SIGTERM', () => relay.close());
}
