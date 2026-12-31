import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { createMcpOAuth } from '../runner/mcp-oauth.mjs';
import { initializeOwner } from '../runner/owner-auth.mjs';
import { openStore } from '../runner/store.mjs';
import { createApp } from '../runner/server.mjs';

const panel = 'http://127.0.0.1:8788';
const relay = 'https://relay.example/' + 'a'.repeat(32);
const callback = 'https://client.example/oauth/return?client=demo';
const path = '/oauth/authorize?';
const register = '/oauth/register';
const token = '/oauth/token';
const issuer = '/.well-known/oauth-authorization-server';
const protectedResource = '/.well-known/oauth-protected-resource/mcp';

function fixture(t, base = relay) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const owner = { version: 1, active: true };
  const makeServer = () =>
    createMcpOAuth({
      db,
      active: (id) => owner.active && id === 'granted',
      ownerVersion: () => owner.version,
      delegationRevision: () => owner.delegationRevision ?? 0,
      connectionExpiry: () => owner.deadline ?? Number.MAX_SAFE_INTEGER,
      panelUrl: () => panel,
    });
  const auth = makeServer();
  const resource = base + '/mcp';
  const client = {
    client_name: 'Demo client',
    redirect_uris: [callback],
    token_endpoint_auth_method: 'none',
    response_types: ['code'],
    grant_types: ['authorization_code', 'refresh_token'],
  };
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  async function send(url, body, options = {}) {
    const data =
      body == null || typeof body === 'string'
        ? body
        : url === register
          ? JSON.stringify(body)
          : String(new URLSearchParams(body));
    const req = Object.assign(Readable.from(data ? [Buffer.from(data)] : []), {
      method: data == null ? 'GET' : 'POST',
      url,
      headers: {
        'content-type':
          url === register
            ? 'application/json'
            : 'application/x-www-form-urlencoded',
        ...options.headers,
      },
    });
    let status, headers, json;
    const res = {
      writeHead(s, h) {
        status = s;
        headers = h;
      },
      end(text) {
        json = text && JSON.parse(text);
      },
    };
    await (options.server || auth).handle(req, res, options.base || base);
    assert.equal(headers['Cache-Control'], 'no-store');
    return { status, headers, json };
  }
  async function setup(options = {}) {
    const registered = await send(register, { ...client, ...options });
    assert.equal(registered.status, 201);
    assert.equal(registered.json.client_secret, undefined);
    const clientId = registered.json.client_id;
    const authorize = {
      resource,
      response_type: 'code',
      client_id: clientId,
      redirect_uri: callback,
      state: 'space / + ? 💾',
      scope: 'mcp offline_access',
      code_challenge_method: 'S256',
      code_challenge: challenge,
    };
    return authorize;
  }
  async function ask(params) {
    const start = await send(path + new URLSearchParams(params));
    assert.equal(start.status, 302);
    const next = new URL(start.headers.Location);
    assert.equal(next.origin, panel);
    assert.equal(next.pathname, '/');
    assert.equal(next.search, '');
    assert.match(next.hash, /^#mcp-authorize=[a-f0-9-]{36}$/);
    return next.hash.split('=')[1];
  }
  function approve(id, params, allowRefresh, delegationRevision) {
    const answer = auth.decide({
      id,
      allow: true,
      connectionId: 'granted',
      allowRefresh,
      delegationRevision,
    });
    const next = new URL(answer.redirectUri);
    assert.equal(next.searchParams.get('iss'), base);
    assert.equal(next.searchParams.get('state'), params.state);
    return {
      grant_type: 'authorization_code',
      code: next.searchParams.get('code'),
      client_id: params.client_id,
      resource,
      code_verifier: verifier,
      ...(params.redirect_uri && { redirect_uri: params.redirect_uri }),
    };
  }
  return {
    auth,
    db,
    send,
    setup,
    ask,
    approve,
    resource,
    client,
    makeServer,
    owner,
  };
}

test('discovery identifies direct and tunnel resources separately, offline access is optional', async (t) => {
  for (const base of [panel, relay]) {
    const { send, resource } = fixture(t, base);
    const protectedInfo = await send(protectedResource);
    assert.equal(protectedInfo.status, 200);
    assert.equal(protectedInfo.json.resource, resource);
    assert.deepEqual(protectedInfo.json.authorization_servers, [base]);
    assert.deepEqual(protectedInfo.json.scopes_supported, ['mcp']);
    const { json } = await send(issuer);
    assert.equal(json.issuer, base);
    assert.equal(json.authorization_endpoint, base + '/oauth/authorize');
    assert.equal(json.registration_endpoint, base + register);
    assert.equal(json.token_endpoint, base + token);
    assert.deepEqual(json.scopes_supported, ['mcp', 'offline_access']);
    assert.deepEqual(json.code_challenge_methods_supported, ['S256']);
    assert.equal(json.authorization_response_iss_parameter_supported, true);
    assert.equal((await send('/api/hub')).status, 404);
    assert.equal((await send(token)).status, 405);
  }
});

test('registration rejects unsafe redirects and unsupported client configurations before storage', async (t) => {
  const { db, client, send } = fixture(t);
  for (const bad of [
    'not a URL',
    'javascript:alert(1)',
    'http://client.example/return',
    'https://:password@example.org',
    'https://user@example.org/path',
    'https://trusted.example\\@other.example',
    'https://exam\u202eple.org/',
    'https://client.example/#fragment',
    'https:////client.example',
    'https://client.example/cb?code=existing',
    'https://client.example/cb?%73tate=existing',
    'https://client.example/cb?access_token=secret',
  ]) {
    const result = await send(register, { ...client, redirect_uris: [bad] });
    assert.equal(result.json.error, 'invalid_redirect_uri', bad);
    assert.equal(result.headers.Location, undefined);
  }
  for (const fields of [
    { client_name: 'bad\nname' },
    { token_endpoint_auth_method: 'client_secret_basic' },
    { response_types: ['token'] },
    { grant_types: ['client_credentials'] },
  ])
    assert.equal(
      (await send(register, { ...client, ...fields })).json.error,
      'invalid_client_metadata',
    );
  assert.equal((await send(register, 'x'.repeat(16385))).status, 413);
  assert.equal(
    (
      await send(register, client, {
        headers: { 'content-type': 'text/plain' },
      })
    ).status,
    415,
  );
  assert.equal((await send(register, '{')).status, 400);
  assert.equal(
    db.prepare('SELECT count(*) AS n FROM mcp_oauth_clients').get().n,
    0,
  );
});

test('unapproved flows cannot issue tokens or redirect to an unregistered callback', async (t) => {
  const { auth, send, ask, setup, resource } = fixture(t);
  const params = await setup();
  for (const wrong of [
    { client_id: 'other' },
    { response_type: 'token' },
    { resource: panel + '/mcp' },
    { scope: 'mcp root' },
    { redirect_uri: callback + '&x=1' },
    { code_challenge_method: 'plain' },
    { code_challenge: 'invalid' },
  ]) {
    const res = await send(path + new URLSearchParams({ ...params, ...wrong }));
    assert.equal(res.status, 400);
    assert.equal(res.headers.Location, undefined);
  }
  assert.equal(
    (await send(path + new URLSearchParams(params) + '&resource=other')).status,
    400,
  );
  const id = await ask(params);
  assert.deepEqual(auth.info(id), {
    id,
    name: 'Demo client',
    resource,
    redirectUri: callback,
    offlineAccess: true,
    canRefresh: true,
  });
  assert.throws(
    () => auth.decide({ id, connectionId: 'unknown', allow: true }),
    { status: 409 },
  );
  assert.throws(
    () => auth.decide({ id, connectionId: 'granted', allow: 'true' }),
    { status: 400 },
  );
  const denied = new URL(auth.decide({ id, allow: false }).redirectUri);
  assert.equal(denied.searchParams.get('error'), 'access_denied');
  assert.equal(denied.searchParams.get('code'), null);
  assert.equal(denied.searchParams.get('state'), params.state);
  assert.equal(denied.searchParams.get('client'), 'demo');
  assert.throws(() => auth.info(id), { status: 409 });
});

test('PKCE, exact client, issuer and resource binding; code is one use with replay detection', async (t) => {
  const { auth, send, ask, setup, approve, resource } = fixture(t);
  const params = await setup();
  const id = await ask(params);
  const data = approve(id, params);
  assert.throws(() => approve(id, params), { status: 409 });
  for (const wrong of [
    { code: 'unknown' },
    { code_verifier: 'x'.repeat(43) },
    { redirect_uri: callback + '&a=1' },
    { client_id: 'other' },
    { scope: 'mcp root' },
    { resource: panel + '/mcp' },
  ])
    assert.equal((await send(token, { ...data, ...wrong })).status, 400);
  assert.equal(
    (await send(token, { ...data, resource: panel + '/mcp' }, { base: panel }))
      .status,
    400,
  );
  assert.equal(
    (
      await send(
        token,
        new URLSearchParams(data).toString() + '&resource=' + resource,
      )
    ).status,
    400,
  );
  const response = await send(token, data);
  assert.equal(response.status, 200);
  assert.equal(auth.authenticate(response.json.access_token, relay), 'granted');
  assert.equal(auth.authenticate(response.json.access_token, panel), null);
  assert.equal(auth.authenticate(response.json.refresh_token, relay), null);
  assert.equal((await send(token, data)).json.error, 'invalid_grant');
  assert.equal(auth.authenticate(response.json.access_token, relay), null);
});

test('changing delegation invalidates stale consent and unused codes but keeps existing OAuth sessions', async (t) => {
  const { owner, auth, send, ask, setup, approve } = fixture(t);
  const params = await setup();
  const issued = approve(await ask(params), params, true);
  const live = (await send(token, issued)).json;
  const unused = approve(await ask(params), params, true);
  const consent = await ask(params);
  owner.delegationRevision = 1;
  assert.throws(() => approve(consent, params, true), { status: 409 });
  assert.equal((await send(token, unused)).json.error, 'invalid_grant');
  const updated = approve(consent, params, true, 1);
  assert.equal((await send(token, updated)).status, 200);
  assert.equal(auth.authenticate(live.access_token, relay), 'granted');
  const renewed = await send(token, {
    grant_type: 'refresh_token',
    client_id: params.client_id,
    resource: params.resource,
    refresh_token: live.refresh_token,
  });
  assert.equal(renewed.status, 200);
  assert.equal(auth.authenticate(renewed.json.access_token, relay), 'granted');
  // Replay protection still revokes the grant after a policy update.
  assert.equal((await send(token, issued)).json.error, 'invalid_grant');
  assert.equal(auth.authenticate(renewed.json.access_token, relay), null);
});

test('public client can omit its sole registered URI, and native loopback ports may change', async (t) => {
  const { auth, send, ask, setup, approve } = fixture(t, panel);
  const params = await setup({ redirect_uris: ['http://127.0.0.1:9876/cb'] });
  params.scope = 'mcp';
  params.redirect_uri = 'http://127.0.0.1:9877/cb';
  const id = await ask(params);
  assert.equal(auth.info(id).redirectUri, params.redirect_uri);
  assert.equal(auth.info(id).offlineAccess, false);
  assert.equal(
    (
      await send(
        path +
          new URLSearchParams({
            ...params,
            redirect_uri: params.redirect_uri + '/',
          }),
      )
    ).status,
    400,
  );
  const first = approve(id, params);
  delete first.redirect_uri;
  const response = await send(token, first);
  assert.equal(response.json.refresh_token, undefined);
  assert.equal(auth.authenticate(response.json.access_token, panel), 'granted');
  delete params.redirect_uri;
  assert.equal(
    auth.info(await ask(params)).redirectUri,
    'http://127.0.0.1:9876/cb',
  );
});

test('stored hashes survive restart; rotating refresh revokes old access and detects replay', async (t) => {
  const { db, send, setup, ask, approve, makeServer, resource } = fixture(t);
  const params = await setup();
  const code = approve(await ask(params), params);
  const { json: initial } = await send(token, code);
  const restarted = makeServer();
  assert.equal(restarted.authenticate(initial.access_token, relay), 'granted');
  const stored = JSON.stringify(
    db.prepare('SELECT * FROM mcp_oauth_grants').all(),
  );
  for (const raw of [
    initial.access_token,
    initial.refresh_token,
    code.code,
    code.code_verifier,
  ])
    assert.ok(!stored.includes(raw));
  const refresh = {
    grant_type: 'refresh_token',
    resource,
    client_id: params.client_id,
    refresh_token: initial.refresh_token,
  };
  const options = { server: restarted };
  assert.equal(
    (await send(token, { ...refresh, scope: 'mcp admin' }, options)).status,
    400,
  );
  assert.equal(
    (await send(token, { ...refresh, client_id: 'other' }, options)).status,
    400,
  );
  const second = await send(
    token,
    { ...refresh, scope: 'offline_access mcp' },
    options,
  );
  assert.equal(second.status, 200);
  assert.notEqual(initial.refresh_token, second.json.refresh_token);
  assert.equal(restarted.authenticate(initial.access_token, relay), null);
  assert.equal(
    restarted.authenticate(second.json.access_token, relay),
    'granted',
  );
  assert.equal(
    (await send(token, refresh, options)).json.error,
    'invalid_grant',
  );
  assert.equal(restarted.authenticate(second.json.access_token, relay), null);
  assert.equal(
    db.prepare('SELECT count(*) AS n FROM mcp_oauth_spent').get().n,
    0,
  );
});

test('expired authorizations and codes fail closed; revocation and owner rotation invalidate grants', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { auth, setup, ask, approve, send, owner, resource } = fixture(t);
  const params = await setup();
  const expired = await ask(params);
  t.mock.timers.tick(10 * 60000);
  assert.throws(() => auth.info(expired), { status: 409 });
  const staleCode = approve(await ask(params), params);
  t.mock.timers.tick(2 * 60000);
  assert.equal((await send(token, staleCode)).status, 400);
  const exchange = async () =>
    (await send(token, approve(await ask(params), params))).json;
  const first = await exchange();
  auth.revoke('granted');
  assert.equal(auth.authenticate(first.access_token, relay), null);
  const next = await exchange();
  t.mock.timers.tick(60 * 60000);
  assert.equal(auth.authenticate(next.access_token, relay), null);
  const last = await exchange();
  assert.equal(auth.authenticate(last.access_token, relay), 'granted');
  owner.active = false;
  assert.equal(auth.authenticate(last.access_token, relay), null);
  owner.active = true;
  const pending = await ask(params);
  owner.version++;
  assert.throws(() => auth.info(pending), { status: 409 });
  assert.equal(auth.authenticate(last.access_token, relay), null);
  assert.equal(
    (
      await send(token, {
        resource,
        grant_type: 'refresh_token',
        client_id: params.client_id,
        refresh_token: last.refresh_token,
      })
    ).status,
    400,
  );
});

test('registration survives restart before the first consent and remains resource-specific', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { setup, send, makeServer, owner } = fixture(t);
  const params = await setup();
  t.mock.timers.tick(2 * 24 * 3600000);
  const server = makeServer();
  const foreign = { ...params, resource: panel + '/mcp' };
  const wrong = await send(path + new URLSearchParams(foreign), undefined, {
    server,
    base: panel,
  });
  assert.equal(wrong.json.error, 'invalid_client');
  const getConsent = async () => {
    const start = await send(path + new URLSearchParams(params), undefined, {
      server,
    });
    assert.equal(start.status, 302);
    return new URL(start.headers.Location).hash.split('=')[1];
  };
  const stale = await getConsent();
  owner.version++;
  assert.throws(() => server.info(stale), { status: 409 });
  const fresh = await getConsent();
  assert.equal(server.info(fresh).redirectUri, callback);
  t.mock.timers.tick(28 * 24 * 3600000);
  assert.equal(
    (await send(path + new URLSearchParams(params), undefined, { server })).json
      .error,
    'invalid_client',
  );
});

test('public registration throttling persists across restarts without evicting approved clients', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { client, send, setup, approve, ask, db, makeServer, auth, owner } =
    fixture(t);
  const confirmed = await setup();
  const grant = (await send(token, approve(await ask(confirmed), confirmed)))
    .json;
  t.mock.timers.tick(60000);
  const first = await setup();
  for (let i = 1; i < 16; i++)
    assert.equal((await send(register, client)).status, 201);
  const limited = await send(register, client, { server: makeServer() });
  assert.equal(limited.status, 429);
  assert.equal(limited.headers['Retry-After'], '60');
  for (let i = 16; i <= 256; i++) {
    if (i % 16 === 0) t.mock.timers.tick(60000);
    assert.equal((await send(register, client)).status, 201);
  }
  assert.equal(
    db.prepare('SELECT count(*) AS n FROM mcp_oauth_registrations').get().n,
    256,
  );
  assert.equal(
    (await send(path + new URLSearchParams(first))).json.error,
    'invalid_client',
  );
  assert.equal(auth.authenticate(grant.access_token, relay), 'granted');
  assert.equal(auth.info(await ask(confirmed)).redirectUri, callback);
  owner.version++;
  assert.equal(auth.authenticate(grant.access_token, relay), null);
  t.mock.timers.tick(180 * 24 * 3600000);
  await setup();
  assert.equal(
    db.prepare('SELECT count(*) AS n FROM mcp_oauth_registrations').get().n,
    1,
  );
  const reconnected = await send(
    token,
    approve(await ask(confirmed), confirmed),
  );
  assert.equal(reconnected.status, 200);
  assert.equal(
    auth.authenticate(reconnected.json.access_token, relay),
    'granted',
  );
});

test('one connection supports independent sessions, including two sign-ins by one client', async (t) => {
  const { auth, send, setup, ask, approve, resource } = fixture(t);
  const a = await setup();
  const b = await setup({ client_name: 'Another client' });
  const first = (await send(token, approve(await ask(a), a, true))).json;
  const secondCode = approve(await ask(a), a, true);
  const other = (await send(token, approve(await ask(b), b, true))).json;
  const second = (await send(token, secondCode)).json;
  const sessions = auth.clientsByConnection().get('granted');
  assert.equal(sessions.length, 3);
  assert.equal(new Set(sessions.map((s) => s.id)).size, 3);
  assert.ok(
    sessions.every(
      (s) => s.resource === resource && s.offlineAccess && !s.expiresAt,
    ),
  );
  assert.equal(sessions[1].name, 'Another client');
  assert.doesNotMatch(JSON.stringify(sessions), /mpoa_|mpor_|_hash|client_id/);
  const { grantId } = auth.resolve(second.access_token, relay);
  auth.touch(grantId);
  assert.ok(
    auth
      .clientsByConnection()
      .get('granted')
      .find((s) => s.id === grantId).lastUsedAt,
  );
  assert.throws(() => auth.revokeSession('other', grantId), { status: 404 });
  auth.revokeSession('granted', grantId);
  assert.equal(auth.authenticate(second.access_token, relay), null);
  assert.equal(
    (
      await send(token, {
        resource,
        client_id: a.client_id,
        grant_type: 'refresh_token',
        refresh_token: second.refresh_token,
      })
    ).json.error,
    'invalid_grant',
  );
  for (const session of [first, other])
    assert.equal(auth.authenticate(session.access_token, relay), 'granted');
  assert.equal(auth.clientsByConnection().get('granted').length, 2);
  auth.revoke('granted');
  assert.equal(auth.clientsByConnection().size, 0);
});

test('owner-approved mcp-only refresh survives restarts, long idle periods and over 4096 rotations', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { auth, send, ask, setup, approve, makeServer, resource, db } =
    fixture(t);
  const params = await setup();
  params.scope = 'mcp';
  const id = await ask(params);
  assert.equal(auth.info(id).canRefresh, true);
  const session = (await send(token, approve(id, params, true))).json;
  assert.equal(session.scope, 'mcp');
  assert.equal(session.expires_in, 3600);
  assert.match(session.refresh_token, /^mpor_/);
  const initial = auth.resolve(session.access_token, relay);
  t.mock.timers.tick(210 * 86400000);
  const server = makeServer();
  assert.equal(server.authenticate(session.access_token, relay), null);
  db.prepare('UPDATE mcp_oauth_grants SET rotations=4096').run();
  const refresh = {
    grant_type: 'refresh_token',
    client_id: params.client_id,
    refresh_token: session.refresh_token,
    resource,
  };
  const renewed = await send(token, refresh, { server });
  assert.equal(renewed.status, 200);
  assert.equal(renewed.json.scope, 'mcp');
  assert.equal(renewed.json.expires_in, 3600);
  assert.notEqual(renewed.json.refresh_token, session.refresh_token);
  assert.deepEqual(server.resolve(renewed.json.access_token, relay), initial);
  const sibling = (await send(token, approve(await ask(params), params, true)))
    .json;
  assert.equal(
    (await send(token, refresh, { server })).json.error,
    'invalid_grant',
  );
  assert.equal(server.authenticate(renewed.json.access_token, relay), null);
  assert.equal(server.authenticate(sibling.access_token, relay), 'granted');
});

test('renewal requires compatible registration, explicit consent and an active connection', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { auth, send, ask, setup, approve, owner, resource } = fixture(t);
  const basic = await setup({ grant_types: ['authorization_code'] });
  basic.scope = 'mcp';
  const id = await ask(basic);
  assert.equal(auth.info(id).canRefresh, false);
  assert.throws(() => approve(id, basic, true), { status: 400 });
  assert.equal(
    (await send(token, approve(id, basic, false))).json.refresh_token,
    undefined,
  );
  const params = await setup();
  params.scope = 'mcp';
  for (const flag of [false, undefined]) {
    const session = (
      await send(token, approve(await ask(params), params, flag))
    ).json;
    assert.equal(session.refresh_token, undefined);
  }
  owner.deadline = Date.now() + 3700000;
  const short = (await send(token, approve(await ask(params), params, true)))
    .json;
  const rotate = (refresh_token) =>
    send(token, {
      grant_type: 'refresh_token',
      client_id: params.client_id,
      resource,
      refresh_token,
    });
  t.mock.timers.tick(3600000);
  const renewed = (await rotate(short.refresh_token)).json;
  assert.equal(renewed.expires_in, 100);
  t.mock.timers.tick(100000);
  assert.equal(
    (await rotate(renewed.refresh_token)).json.error,
    'invalid_grant',
  );
  assert.equal(auth.authenticate(renewed.access_token, relay), null);
});

test('legacy grant migration preserves its original deadline and spent refresh tokens', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { db, send, ask, setup, approve, makeServer, resource } = fixture(t);
  const params = await setup();
  const first = (await send(token, approve(await ask(params), params))).json;
  const rotate = {
    grant_type: 'refresh_token',
    resource,
    client_id: params.client_id,
    refresh_token: first.refresh_token,
  };
  const current = (await send(token, rotate)).json;
  db.exec(
    'DROP TABLE mcp_oauth_activity; CREATE UNIQUE INDEX old_unique_connection ON mcp_oauth_grants(connection_id)',
  );
  const upgraded = makeServer();
  const [legacy] = upgraded.clientsByConnection().get('granted');
  assert.equal(Date.parse(legacy.expiresAt), Date.now() + 30 * 86400000);
  assert.equal(upgraded.authenticate(current.access_token, relay), 'granted');
  assert.equal(
    (await send(token, rotate, { server: upgraded })).json.error,
    'invalid_grant',
  );
  assert.equal(upgraded.authenticate(current.access_token, relay), null);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('HTTP OAuth consent requires owner CSRF; the resulting scoped bearer cannot use the panel API', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'mayplane-mcp-consent-'));
  const store = openStore(directory, randomBytes(32));
  const owner = await initializeOwner(store.db);
  const machineId = randomUUID();
  store.save(
    'servers',
    { id: machineId, name: 'Local test machine', transport: 'local' },
    {},
  );
  const origins = [];
  const revision = 'a'.repeat(40);
  const deploymentResult = join(directory, 'deployment-result');
  const app = createApp({
    deploymentResult,
    store,
    origins,
    ownerAuth: true,
    engine: {},
    revision,
  });
  t.after(async () => {
    app.terminals.close();
    app.hub.close();
    await new Promise((resolve) => app.server.close(resolve));
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  for (const expected of ['', 'b'.repeat(40), revision]) {
    const health = await fetch(base + '/healthz', {
      headers: expected ? { 'X-MayPlane-Expected-Revision': expected } : {},
    });
    assert.equal(
      health.headers.get('x-mayplane-revision-match'),
      expected === revision ? 'true' : null,
    );
    assert.deepEqual(await health.json(), { ok: true });
  }
  for (const [result, wanted] of [
    ['', null],
    [`success ${revision} 32-1`, null],
    [`success ${'c'.repeat(40)} 32-2`, null],
    [`failure ${revision} 32-2`, 'failure'],
    [`success ${revision} 32-2`, 'success'],
  ]) {
    writeFileSync(deploymentResult, result + '\n');
    const health = await fetch(base + '/healthz', {
      headers: {
        'X-MayPlane-Expected-Revision': revision,
        'X-MayPlane-Expected-Deployment': '32-2',
      },
    });
    assert.equal(health.headers.get('x-mayplane-deployment-result'), wanted);
    assert.deepEqual(await health.json(), { ok: true });
  }
  const resource = base + '/mcp';
  origins.push(base);
  const ownerApi = '/api/hub/mcp';
  const json = (route, body, headers = {}) =>
    fetch(base + route, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...headers,
      },
      body: JSON.stringify(body),
    });
  const login = await json('/api/auth/login', owner, { origin: base });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const ownerHeaders = {
    origin: base,
    cookie,
    'X-MayPlane-CSRF': (await login.json()).csrf,
  };
  const creation = await json(
    ownerApi + '/connections',
    {
      name: 'HTTP client',
      mode: 'read',
      machineIds: [machineId],
    },
    ownerHeaders,
  );
  assert.ok(creation.ok, await creation.clone().text());
  const { connection } = await creation.json();
  const rpc = { jsonrpc: '2.0', method: 'tools/list', id: 1 };
  const unauthorized = await json('/mcp', rpc, { cookie });
  assert.equal(unauthorized.status, 401);
  assert.ok(
    unauthorized.headers
      .get('www-authenticate')
      .includes(base + protectedResource),
  );
  const discovery = await fetch(base + issuer);
  assert.equal((await discovery.json()).issuer, base);
  const registered = await json(register, {
    client_name: 'Loopback application',
    redirect_uris: [callback],
  });
  assert.equal(registered.status, 201);
  const clientId = (await registered.json()).client_id;
  const verifier = randomBytes(32).toString('base64url');
  const redirect = await fetch(
    base +
      path +
      new URLSearchParams({
        client_id: clientId,
        resource,
        response_type: 'code',
        scope: 'mcp',
        redirect_uri: callback,
        code_challenge_method: 'S256',
        code_challenge: createHash('sha256')
          .update(verifier)
          .digest('base64url'),
      }),
    { redirect: 'manual' },
  );
  assert.equal(redirect.status, 302);
  const consent = new URL(redirect.headers.get('location'));
  assert.equal(consent.origin, base);
  const id = consent.hash.split('=')[1];
  const pending = await fetch(base + ownerApi + '?authorize=' + id, {
    headers: ownerHeaders,
  });
  assert.equal((await pending.json()).oauth.redirectUri, callback);
  const grant = {
    id,
    connectionId: connection.id,
    allow: true,
    allowRefresh: true,
  };
  const decide = ownerApi + '/authorize';
  assert.equal(
    (await json(decide, grant, { origin: base, cookie })).status,
    403,
  );
  const allowed = await json(decide, grant, ownerHeaders);
  assert.equal(allowed.status, 200);
  const code = new URL((await allowed.json()).redirectUri).searchParams.get(
    'code',
  );
  const response = await fetch(base + token, {
    method: 'POST',
    body: new URLSearchParams({
      code,
      client_id: clientId,
      redirect_uri: callback,
      code_verifier: verifier,
      grant_type: 'authorization_code',
      resource,
    }),
  });
  assert.equal(response.status, 200);
  const credentials = await response.json();
  assert.ok(credentials.refresh_token);
  const authorization = 'Bearer ' + credentials.access_token;
  const headers = { authorization };
  const tools = await json('/mcp', rpc, headers);
  assert.equal(tools.status, 200);
  const names = (await tools.json()).result.tools.map((tool) => tool.name);
  assert.ok(names.includes('list_servers'));
  assert.ok(!names.includes('server_exec'));
  assert.equal((await fetch(base + ownerApi, { headers })).status, 401);
  const state = await (
    await fetch(base + ownerApi, { headers: ownerHeaders })
  ).json();
  const session = state.connections[0].oauthClients[0];
  assert.ok(session.offlineAccess && session.lastUsedAt);
  assert.ok(!JSON.stringify(state).includes(credentials.refresh_token));
  const editable = await json(
    ownerApi + '/connections',
    { name: 'Delegate', mode: 'ask', machineIds: [machineId] },
    ownerHeaders,
  );
  const route =
    ownerApi +
    '/connections/' +
    (await editable.json()).connection.id +
    '/delegation';
  const policy = {
    delegate: 'auto',
    allowAgentAutoApprove: true,
    expectedRevision: 0,
  };
  assert.equal(
    (await json(route, policy, { origin: base, cookie })).status,
    403,
  );
  assert.equal((await json(route, policy, headers)).status, 401);
  assert.equal((await json(route, policy, ownerHeaders)).status, 200);
  const sessionUrl =
    base +
    ownerApi +
    '/connections/' +
    connection.id +
    '/sessions/' +
    session.id;
  const remove = (headers) =>
    fetch(sessionUrl, {
      method: 'DELETE',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: '{}',
    });
  assert.equal((await remove({ origin: base, cookie })).status, 403);
  assert.equal((await remove(headers)).status, 401);
  assert.equal((await remove(ownerHeaders)).status, 200);
  assert.equal((await json('/mcp', rpc, headers)).status, 401);
  const revoked = await fetch(
    base + ownerApi + '/connections/' + connection.id,
    {
      method: 'DELETE',
      headers: { ...ownerHeaders, 'Content-Type': 'application/json' },
      body: '{}',
    },
  );
  assert.ok(revoked.ok);
  assert.equal((await json('/mcp', rpc, headers)).status, 401);
});
