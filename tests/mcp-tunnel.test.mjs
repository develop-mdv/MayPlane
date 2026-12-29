import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocket, WebSocketServer } from 'ws';
import { createMcpOAuth } from '../runner/mcp-oauth.mjs';
import { createMcpRelay } from '../runner/mcp-tunnel-relay.mjs';
import { createMcpTunnel } from '../runner/mcp-tunnel.mjs';
import {
  connectPath,
  decodeBody,
  digest,
  publicRoute,
  requestHeaders,
  requestLimit,
  responseHeaders,
  responseLimit,
} from '../runner/mcp-tunnel-wire.mjs';

const key = () => randomBytes(32).toString('hex');
const enabled = (tunnel) => tunnel.status().connected;
async function until(check) {
  const end = Date.now() + 5000;
  while (!(await check())) {
    assert.ok(Date.now() < end, 'Timed out waiting for the MCP tunnel');
    await sleep(20);
  }
}

function database(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  return db;
}

function panel(t, origin, token, handle, db = database(t)) {
  const env = {
    MAYPLANE_MCP_RELAY_URL: origin,
    MAYPLANE_MCP_RELAY_TOKEN: token,
  };
  const tunnel = createMcpTunnel({ env, db, handle });
  t.after(() => tunnel.close());
  return tunnel;
}

async function setup(t, tokens) {
  const temporary = createServer().listen(0, '127.0.0.1');
  await once(temporary, 'listening');
  const port = temporary.address().port;
  temporary.close();
  await once(temporary, 'close');
  const origin = 'http://127.0.0.1:' + port;
  const env = {
    MAYPLANE_MCP_RELAY_URL: origin,
    MAYPLANE_MCP_RELAY_TOKEN_HASHES: tokens.map(digest).join(','),
  };
  const relay = createMcpRelay({ env });
  t.after(() => relay.close());
  relay.server.listen(port, '127.0.0.1');
  await once(relay.server, 'listening');
  return origin;
}

test('relay requires operator enrollment and a separate owner opt-in for each destination', (t) => {
  const token = key();
  assert.throws(() => createMcpRelay({ env: {} }));
  for (const origin of [
    '',
    'http://relay.example',
    'https://x:y@relay.example',
    'https://relay.example/path',
    'https://relay.example?x=1',
  ]) {
    const tunnel = panel(t, origin, token);
    assert.equal(tunnel.status().configured, false);
    assert.throws(() => tunnel.setEnabled(true));
    assert.ok(!JSON.stringify(tunnel.status()).includes(token));
  }
  const db = database(t);
  const a = panel(t, 'https://relay.example', token, undefined, db);
  assert.throws(() => a.setEnabled('true'));
  assert.equal(a.status().enabled, false);
  assert.equal(a.status().url, '');
  // Seed the previous endpoint without dialing a non-local address.
  db.prepare('INSERT INTO mcp_tunnel VALUES (1, ?)').run(
    'https://old.example/id/mcp',
  );
  const b = panel(t, 'https://relay.example', token, undefined, db);
  assert.equal(b.status().enabled, false);
  assert.equal(db.prepare('SELECT * FROM mcp_tunnel').get(), undefined);
});

test('two instances use distinct routes, dispatch only MCP/OAuth and strip panel headers', async (t) => {
  const one = key(),
    two = key();
  const origin = await setup(t, [one, two]);
  const db = database(t);
  const calls = [];
  const handle = async (req, res, baseUrl) => {
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    calls.push({
      url: req.url,
      headers: req.headers,
      baseUrl,
      body: Buffer.concat(parts).toString(),
    });
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Set-Cookie': 'session=secret',
      'Access-Control-Allow-Origin': '*',
      Location: 'https://unexpected.example',
    });
    res.end(JSON.stringify({ instance: 'one' }));
  };
  const first = panel(t, origin, one, handle, db);
  const second = panel(t, origin, two, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('two');
  });
  const a = first.setEnabled(true).url;
  const b = second.setEnabled(true).url;
  const base = a.slice(0, -4);
  const id = base.slice(origin.length + 1);
  assert.match(id, /^[0-9a-f]{32}$/);
  assert.notEqual(a, b);
  assert.ok(!JSON.stringify(first.status()).includes(one));
  assert.ok(
    !JSON.stringify(db.prepare('SELECT * FROM mcp_tunnel').get()).includes(one),
  );
  await until(() => enabled(first) && enabled(second));
  const result = await fetch(a, {
    method: 'POST',
    headers: {
      authorization: 'Bearer mcp-credential',
      'content-type': 'application/json',
      'mcp-protocol-version': '2025-11-25',
      cookie: 'mayplane_session=private',
      'x-mayplane-csrf': 'private',
      'x-forwarded-host': 'untrusted.example',
      origin: 'https://client.example',
    },
    body: '{"text":"сервис"}',
  });
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('cache-control'), 'no-store');
  for (const name of ['set-cookie', 'access-control-allow-origin', 'location'])
    assert.equal(result.headers.get(name), null);
  assert.deepEqual(await result.json(), { instance: 'one' });
  assert.equal(calls[0].baseUrl, base);
  assert.equal(calls[0].url, '/mcp');
  assert.equal(calls[0].body, '{"text":"сервис"}');
  const headers = calls[0].headers;
  assert.equal(headers.authorization, 'Bearer mcp-credential');
  assert.equal(headers.origin, 'https://client.example');
  assert.equal(headers['mcp-protocol-version'], '2025-11-25');
  for (const name of ['cookie', 'x-mayplane-csrf', 'x-forwarded-host'])
    assert.equal(headers[name], undefined);

  const other = await fetch(b, { method: 'POST' });
  assert.match(other.headers.get('content-type'), /text\/plain/);
  assert.equal(await other.text(), 'two');
  for (const path of [
    '/api/auth/login',
    '/api/terminal',
    '/api/hub',
    '/mcp/extra',
    '/mcp?token=leak',
    '/oauth/token?query=x',
    '/%61pi/auth',
    '/service-page/abc',
  ]) {
    assert.equal((await fetch(base + path, { method: 'POST' })).status, 404);
  }
  assert.equal((await fetch(a, { method: 'DELETE' })).status, 404);
  assert.equal(
    (await fetch(a, { method: 'POST', body: 'x'.repeat(requestLimit + 1) }))
      .status,
    413,
  );
  assert.equal(calls.length, 1);

  for (const [pathname, expect, method = 'GET'] of [
    [
      '/.well-known/oauth-protected-resource/' + id + '/mcp',
      '/.well-known/oauth-protected-resource/mcp',
    ],
    [
      '/.well-known/oauth-authorization-server/' + id,
      '/.well-known/oauth-authorization-server',
    ],
    ['/' + id + '/oauth/register', '/oauth/register', 'POST'],
    ['/' + id + '/oauth/token', '/oauth/token', 'POST'],
    [
      '/' + id + '/oauth/authorize?code_challenge=test',
      '/oauth/authorize?code_challenge=test',
    ],
  ]) {
    assert.equal((await fetch(origin + pathname, { method })).status, 200);
    assert.equal(calls.at(-1).url, expect);
  }

  first.close();
  await until(async () => (await fetch(a)).status === 404);
  assert.equal((await fetch(b)).status, 200);
  const restored = panel(t, origin, one, handle, db);
  assert.equal(restored.status().url, a);
  await until(() => enabled(restored));
  restored.setEnabled(false);
  await until(async () => (await fetch(a)).status === 404);
  assert.equal(panel(t, origin, one, handle, db).status().enabled, false);
});

test('relay checks the route credential, refuses duplicate claims and blocks browser upgrades', async (t) => {
  const token = key();
  const origin = await setup(t, [token]);
  const tunnel = panel(t, origin, token, (_req, res) => res.end('active'));
  const { url } = tunnel.setEnabled(true);
  await until(() => enabled(tunnel));
  for (const [credential, extra, status] of [
    [key(), {}, 403],
    [digest(token), {}, 403],
    [token, { Origin: 'https://example.com' }, 403],
    [token, {}, 409],
  ]) {
    const ws = new WebSocket(origin.replace('http:', 'ws:') + connectPath, {
      headers: { Authorization: 'Bearer ' + credential, ...extra },
    });
    const [error] = await once(ws, 'error');
    assert.match(error.message, new RegExp(String(status)));
  }
  assert.equal(await (await fetch(url)).text(), 'active');
});

test('OAuth redirects, bearer challenges and errors use an explicit response allowlist', async (t) => {
  const token = key();
  const consent = 'https://panel.example/#mcp-authorize=' + randomUUID();
  const origin = await setup(t, [token]);
  const tunnel = panel(t, origin, token, (req, res, base) => {
    if (req.url.startsWith('/oauth/authorize')) {
      res.writeHead(302, { Location: consent });
      return res.end();
    }
    if (req.method === 'POST' && req.headers.authorization)
      throw new Error('private');
    if (req.method === 'POST') return res.end('x'.repeat(responseLimit + 1));
    res.writeHead(401, {
      'WWW-Authenticate': 'Bearer resource_metadata="' + base + '/metadata"',
    });
    return res.end();
  });
  const { url } = tunnel.setEnabled(true);
  await until(() => enabled(tunnel));
  const redirect = await fetch(url.slice(0, -4) + '/oauth/authorize?state=x', {
    redirect: 'manual',
  });
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get('location'), consent);
  const challenge = await fetch(url);
  assert.equal(challenge.status, 401);
  assert.equal(
    challenge.headers.get('www-authenticate'),
    'Bearer resource_metadata="' + url.slice(0, -4) + '/metadata"',
  );
  for (const headers of [{}, { authorization: 'Bearer token' }]) {
    const error = await fetch(url, { method: 'POST', headers });
    assert.equal(error.status, 502);
    assert.equal(await error.text(), '');
  }
});

test('wire accepts only exact endpoint paths, bounded bodies and panel consent redirects', () => {
  const id = key().slice(0, 32);
  const auth = '/oauth/authorize?client_id=client';
  const hash = '/#mcp-authorize=' + randomUUID();
  for (const prefix of ['https://panel.example', 'http://127.0.0.1:8788']) {
    const location = prefix + hash;
    assert.deepEqual(responseHeaders({ location }, 302, auth), { location });
    assert.deepEqual(responseHeaders({ location }, 302, '/mcp'), {});
  }
  for (const location of [
    'https://panel.example/',
    'https://panel.example/path' + hash,
    'https://panel.example/?state=secret' + hash.substring(1),
    'https://user:password@panel.example' + hash,
    'http://panel.example' + hash,
    'javascript:alert(1)',
  ])
    assert.throws(() => responseHeaders({ location }, 302, auth));
  assert.throws(() =>
    requestHeaders({ authorization: 'Bearer value\r\nInjected: true' }),
  );
  assert.throws(() => decodeBody('malformed!', 10));
  assert.throws(() => decodeBody('YWJj', 2));
  assert.equal(decodeBody('YWJj', 3).toString(), 'abc');
  for (const path of ['//mcp', '/mcp/..', '/%2fmcp', '/oauth/authorize/../mcp'])
    assert.equal(publicRoute('GET', '/' + id + path), undefined);
  assert.deepEqual(publicRoute('GET', '/' + id + auth), { id, url: auth });
});

test('even a misconfigured relay cannot dispatch private panel routes or inject session headers', async (t) => {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  t.after(() => wss.close());
  await once(wss, 'listening');
  const calls = [];
  const tunnel = panel(
    t,
    'http://127.0.0.1:' + wss.address().port,
    key(),
    (req, res) => {
      calls.push(req);
      return res.end('received');
    },
  );
  tunnel.setEnabled(true);
  const [ws] = await once(wss, 'connection');
  const send = async (url) => {
    ws.send(
      JSON.stringify({
        id: randomUUID(),
        method: 'POST',
        url,
        body: '',
        headers: {
          'x-mayplane-csrf': 'secret',
          cookie: 'owner=true',
          host: 'internal.example',
        },
      }),
    );
    const [raw] = await once(ws, 'message');
    return JSON.parse(raw.toString()).status;
  };
  for (const url of [
    '/api/hub',
    '/mcp/../api',
    'http://127.0.0.1/api',
    '/mcp?key=1',
  ])
    assert.equal(await send(url), 404);
  assert.equal(calls.length, 0);
  assert.equal(await send('/mcp'), 200);
  assert.equal(calls[0].headers.cookie, undefined);
  assert.equal(calls[0].headers['x-mayplane-csrf'], undefined);
  assert.match(calls[0].headers.host, /^127\.0\.0\.1:/);
});

test('OAuth discovery and authorization across a tunnel bind the token to its instance', async (t) => {
  const token = key();
  const db = database(t);
  const origin = await setup(t, [token]);
  const connectionId = randomUUID();
  const ownerUrl = 'http://127.0.0.1:8788';
  const oauth = createMcpOAuth({
    db,
    panelUrl: () => ownerUrl,
    ownerVersion: () => 1,
    active: (id) => id === connectionId,
  });
  const tunnel = panel(t, origin, token, oauth.handle, db);
  const { url } = tunnel.setEnabled(true);
  const { pathname } = new URL(url);
  const issuer = url.slice(0, -4);
  await until(() => enabled(tunnel));

  const metadata = await fetch(
    origin + '/.well-known/oauth-protected-resource' + pathname,
  ).then((r) => r.json());
  assert.equal(metadata.resource, url);
  assert.deepEqual(metadata.authorization_servers, [issuer]);
  const config = await fetch(
    origin +
      '/.well-known/oauth-authorization-server' +
      new URL(issuer).pathname,
  ).then((r) => r.json());
  assert.equal(config.issuer, issuer);
  assert.equal(config.registration_endpoint, issuer + '/oauth/register');
  assert.equal(config.authorization_endpoint, issuer + '/oauth/authorize');
  assert.equal(config.token_endpoint, issuer + '/oauth/token');
  const redirect = 'https://client.example/callback';
  const client = await fetch(config.registration_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Local test',
      redirect_uris: [redirect],
      token_endpoint_auth_method: 'none',
    }),
  }).then((r) => r.json());
  const verifier = key();
  const oauthClient = {
    client_id: client.client_id,
    redirect_uri: redirect,
    resource: url,
  };
  const authorize = new URLSearchParams({
    ...oauthClient,
    response_type: 'code',
    code_challenge_method: 'S256',
    code_challenge: Buffer.from(digest(verifier), 'hex').toString('base64url'),
    state: 'test-state',
    scope: 'mcp',
  });
  const response = await fetch(
    config.authorization_endpoint + '?' + authorize,
    {
      redirect: 'manual',
    },
  );
  assert.equal(response.status, 302);
  const consent = new URL(response.headers.get('location'));
  assert.equal(consent.origin, ownerUrl);
  const id = consent.hash.slice('#mcp-authorize='.length);
  assert.equal(oauth.info(id).resource, url);
  const { redirectUri } = oauth.decide({ id, connectionId, allow: true });
  const callback = new URL(redirectUri).searchParams;
  assert.equal(callback.get('state'), 'test-state');
  const grant = await fetch(config.token_endpoint, {
    method: 'POST',
    body: new URLSearchParams({
      ...oauthClient,
      grant_type: 'authorization_code',
      code_verifier: verifier,
      code: callback.get('code'),
    }),
  }).then((r) => r.json());
  assert.equal(oauth.authenticate(grant.access_token, issuer), connectionId);
  assert.equal(oauth.authenticate(grant.access_token, ownerUrl), null);
});
