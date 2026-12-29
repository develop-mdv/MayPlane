import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { createMcpOAuth } from '../runner/mcp-oauth.mjs';
import { createMcpRelay } from '../runner/mcp-tunnel-relay.mjs';
import { createMcpTunnel } from '../runner/mcp-tunnel.mjs';
import { connectPath, digest, instanceId } from '../runner/mcp-tunnel-wire.mjs';

const key = () => randomBytes(32).toString('hex');
const publicMode = { MAYPLANE_MCP_RELAY_PUBLIC: 'true' };
const proxyIp = 'X-MayPlane-Relay-IP';
const proxy = { MAYPLANE_MCP_RELAY_TRUST_PROXY: 'true' };
const json = { 'content-type': 'application/json' };
const post = (url, body, headers = {}) =>
  fetch(url, {
    method: 'POST',
    headers: { ...json, ...headers },
    body: JSON.stringify(body),
    redirect: 'manual',
  });
const token = (url, fields) =>
  fetch(url + '/oauth/token', {
    method: 'POST',
    body: new URLSearchParams(fields),
    redirect: 'manual',
  });

async function setup(t, extra = {}) {
  const temp = createServer().listen(0, '127.0.0.1');
  await once(temp, 'listening');
  const port = temp.address().port;
  temp.close();
  await once(temp, 'close');
  const origin = 'http://127.0.0.1:' + port;
  const relay = createMcpRelay({
    env: { ...publicMode, MAYPLANE_MCP_RELAY_URL: origin, ...extra },
  });
  t.after(() => relay.close());
  relay.server.listen(port, '127.0.0.1');
  await once(relay.server, 'listening');
  return origin;
}
async function panel(t, origin, handle) {
  const db = new DatabaseSync(':memory:');
  const tunnel = createMcpTunnel({
    db,
    env: { MAYPLANE_MCP_RELAY_URL: origin, MAYPLANE_MCP_RELAY_TOKEN: key() },
    handle,
  });
  t.after(() => {
    tunnel.close();
    db.close();
  });
  const base = tunnel.setEnabled(true).url.slice(0, -4);
  const end = Date.now() + 5000;
  while (!tunnel.status().connected) {
    assert.ok(Date.now() < end, 'waiting for public relay');
    await sleep(20);
  }
  return base;
}
function socket(origin, secret, extra = {}) {
  return new WebSocket(origin.replace('http:', 'ws:') + connectPath, {
    headers: { Authorization: 'Bearer ' + secret, ...extra },
  });
}

test('public enrollment requires explicit opt-in, rejects ambiguous configuration, exposes only route-free health', async (t) => {
  const env = { MAYPLANE_MCP_RELAY_URL: 'https://relay.example' };
  for (const value of [undefined, 'yes', '1', 'TRUE', 'false']) {
    assert.throws(() =>
      createMcpRelay({ env: { ...env, MAYPLANE_MCP_RELAY_PUBLIC: value } }),
    );
  }
  assert.throws(() =>
    createMcpRelay({
      env: {
        ...env,
        ...publicMode,
        MAYPLANE_MCP_RELAY_TOKEN_HASHES: digest(key()),
      },
    }),
  );
  const origin = await setup(t);
  const secret = key(),
    id = instanceId(digest(secret));
  for (const [credential, extra] of [
    ['no', {}],
    [id, {}],
    [secret, { Origin: 'https://foreign.example' }],
  ]) {
    const [error] = await once(socket(origin, credential, extra), 'error');
    assert.match(error.message, /403/);
  }
  const owner = socket(origin, secret);
  t.after(() => owner.terminate());
  await once(owner, 'open');
  const [duplicate] = await once(socket(origin, secret), 'error');
  assert.match(duplicate.message, /409/);
  const health = await fetch(origin + '/healthz');
  assert.deepEqual(await health.json(), { ok: true });
  for (const path of [
    '/',
    '/api/hub',
    '/oauth/token',
    '/' + id + '/api/auth/login',
    '/' + id + '/mcp?secret=1',
    '/' + key().slice(0, 32) + '/mcp',
  ])
    assert.equal((await fetch(origin + path)).status, 404);
});

test('public relay pins discovery and challenges, strips unsafe headers and rejects non-JSON and non-consent redirects', async (t) => {
  const origin = await setup(t);
  let calls = 0;
  const base = await panel(t, origin, (req, res) => {
    calls++;
    assert.equal(req.headers.cookie, undefined);
    assert.equal(req.headers['x-mayplane-csrf'], undefined);
    assert.equal(req.headers['x-mayplane-relay-ip'], undefined);
    const headers = {
      'set-cookie': 'session=bad',
      'www-authenticate': 'Bearer resource_metadata="https://other.invalid"',
      'access-control-allow-origin': '*',
    };
    if (calls === 1) return res.writeHead(401, headers).end();
    if (calls === 2)
      return res
        .writeHead(200, { ...headers, 'content-type': 'text/html' })
        .end('<script>bad()</script>');
    return res
      .writeHead(302, {
        ...headers,
        location: 'https://evil.invalid/#mcp-authorize=' + randomUUID(),
      })
      .end();
  });
  const url = base + '/mcp',
    id = base.slice(origin.length + 1);
  const metadata =
    origin + '/.well-known/oauth-protected-resource/' + id + '/mcp';
  const resource = await fetch(metadata).then((r) => r.json());
  assert.equal(resource.resource, url);
  assert.deepEqual(resource.authorization_servers, [base]);
  const issuer = await fetch(
    origin + '/.well-known/oauth-authorization-server/' + id,
  ).then((r) => r.json());
  assert.equal(issuer.issuer, base);
  assert.equal(issuer.registration_endpoint, base + '/oauth/register');
  assert.equal(issuer.token_endpoint, base + '/oauth/token');
  assert.equal(issuer.authorization_endpoint, base + '/oauth/authorize');
  for (const auth of [
    '',
    'Bearer mcp_' + key(),
    'Bearer mpoa_' + randomBytes(32).toString('base64url'),
    'Basic abc',
  ]) {
    const response = await post(url, {}, auth ? { authorization: auth } : {});
    assert.equal(response.status, 401);
    assert.ok(response.headers.get('www-authenticate').includes(metadata));
  }
  assert.equal(calls, 0);
  const headers = {
    authorization:
      'Bearer mpoa_' + id + '_' + randomBytes(32).toString('base64url'),
    cookie: 'session=private',
    'x-mayplane-csrf': 'private',
  };
  for (const status of [401, 502, 502]) {
    const result = await post(url, {}, headers);
    assert.equal(result.status, status);
    assert.equal(result.headers.get('cache-control'), 'no-store');
    assert.equal(result.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(result.headers.get('x-content-type-options'), 'nosniff');
    assert.ok(
      result.headers
        .get('content-security-policy')
        .includes("default-src 'none'"),
    );
    for (const name of [
      'set-cookie',
      'access-control-allow-origin',
      'location',
    ])
      assert.equal(result.headers.get(name), null);
    assert.ok(
      !result.headers.get('www-authenticate')?.includes('other.invalid'),
    );
    assert.ok(!(await result.text()).includes('script'));
  }
  assert.equal(calls, 3);
});

test('OAuth credentials stay on their own public route, from DCR to rotation and MCP use', async (t) => {
  const origin = await setup(t);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const ownerUrl = 'http://127.0.0.1:8788';
  const oauth = createMcpOAuth({
    db,
    panelUrl: () => ownerUrl,
    ownerVersion: () => 1,
    active: (id) => id === 'owner',
  });
  let peerCalls = 0,
    tokenCalls = 0;
  const other = await panel(t, origin, (_req, res) => {
    peerCalls++;
    res.writeHead(400).end();
  });
  const base = await panel(t, origin, async (req, res, issuer) => {
    if (req.url === '/oauth/token') tokenCalls++;
    if (req.url !== '/mcp') return oauth.handle(req, res, issuer);
    const token = req.headers.authorization.slice(7);
    if (!oauth.authenticate(token, issuer)) return res.writeHead(401).end();
    res
      .writeHead(200, json)
      .end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true } }));
  });
  const resource = base + '/mcp';
  const redirect_uri = 'https://client.example/oauth/return';
  const dcr = await post(base + '/oauth/register', {
    redirect_uris: [redirect_uri],
    client_name: 'Test client',
  });
  assert.equal(dcr.status, 201);
  const client = await dcr.json();
  assert.equal(client.client_secret, undefined);
  assert.equal(client.token_endpoint_auth_method, 'none');
  const verifier = key(),
    common = { client_id: client.client_id, resource, redirect_uri };
  const query = new URLSearchParams({
    ...common,
    response_type: 'code',
    scope: 'mcp offline_access',
    code_challenge_method: 'S256',
    code_challenge: Buffer.from(digest(verifier), 'hex').toString('base64url'),
  });
  const auth = await fetch(base + '/oauth/authorize?' + query, {
    redirect: 'manual',
  });
  assert.equal(auth.status, 200);
  assert.equal(auth.headers.get('location'), null);
  assert.equal(auth.headers.get('referrer-policy'), 'no-referrer');
  assert.match(
    auth.headers.get('content-security-policy'),
    /default-src 'none'/,
  );
  const html = await auth.text();
  assert.ok(html.includes('Continue to your MayPlane panel'));
  assert.ok(!html.includes('<script'));
  const consent = new URL(html.match(/href="([^"]+)"/)[1]);
  assert.equal(consent.origin, ownerUrl);
  const id = consent.hash.split('=')[1];
  const { redirectUri } = oauth.decide({
    id,
    connectionId: 'owner',
    allow: true,
  });
  const code = new URL(redirectUri).searchParams.get('code');
  const grant = await token(base, {
    ...common,
    grant_type: 'authorization_code',
    code,
    code_verifier: verifier,
  });
  assert.equal(grant.status, 200);
  const pair = await grant.json();
  assert.ok(
    pair.access_token.startsWith('mpoa_' + base.slice(origin.length + 1) + '_'),
  );
  assert.ok(
    pair.refresh_token.startsWith(
      'mpor_' + base.slice(origin.length + 1) + '_',
    ),
  );
  const rpc = (dest, credential) =>
    post(
      dest + '/mcp',
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      { authorization: 'Bearer ' + credential },
    );
  assert.equal((await rpc(other, pair.access_token)).status, 401);
  assert.equal((await rpc(base, pair.access_token)).status, 200);
  const rotation = {
    client_id: common.client_id,
    grant_type: 'refresh_token',
    resource,
    refresh_token: pair.refresh_token,
  };
  assert.equal(
    (await token(other, { ...rotation, resource: other + '/mcp' })).status,
    400,
  );
  assert.equal((await token(other, rotation)).status, 400);
  assert.equal(
    (await token(base, { ...rotation, client_secret: 'secret' })).status,
    400,
  );
  assert.equal(
    (await token(base, { ...rotation, resource: other + '/mcp' })).status,
    400,
  );
  assert.equal(
    (await token(base, [...Object.entries(rotation), ['resource', resource]]))
      .status,
    400,
  );
  assert.equal(tokenCalls, 1);
  assert.equal(peerCalls, 0);
  const rotated = await token(base, rotation);
  assert.equal(rotated.status, 200);
  const fresh = await rotated.json();
  assert.equal((await rpc(base, pair.access_token)).status, 401);
  assert.equal((await rpc(base, fresh.access_token)).status, 200);
  oauth.revoke('owner');
  assert.equal((await rpc(base, fresh.access_token)).status, 401);
});

test('proxy identity is mandatory when enabled and budgets are per IPv4 or IPv6 /64, never arbitrary XFF', async (t) => {
  const origin = await setup(t, proxy);
  const health = origin + '/healthz';
  for (const headers of [
    {},
    { [proxyIp]: 'bad' },
    { [proxyIp]: '127.0.0.1,192.0.2.1' },
    { 'X-Forwarded-For': '127.0.0.1' },
  ]) {
    assert.equal((await fetch(health, { headers })).status, 403);
  }
  assert.equal(
    (await fetch(health, { headers: { [proxyIp]: '192.0.2.2' } })).status,
    200,
  );
  const [missing] = await once(socket(origin, key()), 'error');
  assert.match(missing.message, /403/);
  for (let i = 1; i <= 12; i++) {
    const ws = socket(origin, key(), {
      [proxyIp]: '2001:db8:0:1::' + i,
      'X-Forwarded-For': '192.0.2.' + i,
    });
    t.after(() => ws.terminate());
    await once(ws, 'open');
  }
  const [over] = await once(
    socket(origin, key(), { [proxyIp]: '2001:db8:0:1::fff' }),
    'error',
  );
  assert.match(over.message, /429/);
  const another = socket(origin, key(), { [proxyIp]: '2001:db8:0:2::1' });
  t.after(() => another.terminate());
  await once(another, 'open');
});

test('public consent never links to a blocked operator hostname, even with a trailing dot', async (t) => {
  const origin = await setup(t, {
    MAYPLANE_MCP_RELAY_BLOCKED_ORIGIN: 'https://admin.example',
  });
  const base = await panel(t, origin, (_req, res) => {
    res
      .writeHead(302, {
        location: 'https://admin.example./#mcp-authorize=' + randomUUID(),
      })
      .end();
  });
  const response = await fetch(
    base + '/oauth/authorize?resource=' + encodeURIComponent(base + '/mcp'),
    { redirect: 'manual' },
  );
  assert.equal(response.status, 403);
  assert.equal(response.headers.get('location'), null);
  assert.equal(await response.text(), '');
});

test('public registration only echoes the requested callbacks and never relays injected secrets or registration links', async (t) => {
  const origin = await setup(t);
  const redirect = 'https://client.example/oauth/return',
    clientId = randomUUID();
  let requests = 0;
  const base = await panel(t, origin, async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    assert.deepEqual(JSON.parse(Buffer.concat(parts).toString()), {
      client_name: 'Client',
      redirect_uris: [redirect],
    });
    requests++;
    res.writeHead(201, json).end(
      JSON.stringify({
        client_id: clientId,
        client_name: 'Unexpected',
        redirect_uris: [requests === 1 ? redirect : 'https://other.invalid'],
        grant_types: ['authorization_code', 'refresh_token'],
        registration_client_uri: 'https://other.invalid/manage',
        client_secret: 'must not cross',
      }),
    );
  });
  const register = () =>
    post(base + '/oauth/register', {
      client_name: 'Client',
      redirect_uris: [redirect],
      client_secret: 'must not cross',
    });
  const response = await register();
  assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), {
    client_id: clientId,
    client_name: 'Client',
    redirect_uris: [redirect],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  });
  assert.equal((await register()).status, 502);
});

test('one malformed WebSocket response closes only its own route without leaking payloads', async (t) => {
  const origin = await setup(t);
  const secret = key(),
    id = instanceId(digest(secret));
  const other = await panel(t, origin, () => {
    assert.fail('unexpected message');
  });
  const bad = socket(origin, secret);
  t.after(() => bad.terminate());
  await once(bad, 'open');
  bad.once('message', () => bad.send('not JSON, private contents'));
  const response = await post(
    origin + '/' + id + '/mcp',
    {},
    {
      authorization:
        'Bearer mpoa_' + id + '_' + randomBytes(32).toString('base64url'),
    },
  );
  assert.equal(response.status, 503);
  assert.equal(await response.text(), '');
  assert.equal((await post(origin + '/' + id + '/mcp', {})).status, 404);
  assert.equal((await post(other + '/mcp', {})).status, 401);
});
