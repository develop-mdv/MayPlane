import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { openStore } from '../runner/store.mjs';
import { createApp } from '../runner/server.mjs';
import { initializeOwner } from '../runner/owner-auth.mjs';
import { createMcpRelay } from '../runner/mcp-tunnel-relay.mjs';
import { createMcpTunnel, hostedRelay } from '../runner/mcp-tunnel.mjs';
import { digest, instanceId } from '../runner/mcp-tunnel-wire.mjs';

async function until(check) {
  const end = Date.now() + 18000;
  while (!(await check())) {
    assert.ok(Date.now() < end, 'Timed out waiting for the test route');
    await sleep(100);
  }
}
function database(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mp-hosted-'));
  const store = openStore(dir, randomBytes(32));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return store;
}
async function localRelay(t) {
  const s = createServer().listen(0, '127.0.0.1');
  await once(s, 'listening');
  const port = s.address().port;
  await new Promise((resolve) => s.close(resolve));
  const origin = 'http://127.0.0.1:' + port;
  const relay = createMcpRelay({
    env: { MAYPLANE_MCP_RELAY_URL: origin, MAYPLANE_MCP_RELAY_PUBLIC: 'true' },
  });
  relay.server.listen(port, '127.0.0.1');
  await once(relay.server, 'listening');
  t.after(() => relay.close());
  return origin;
}

test('hosted route is opt-in, encrypted, restartable and bound to the owner, panel and endpoint', async (t) => {
  const managedOrigin = await localRelay(t);
  const store = database(t);
  const { db } = store;
  let version = 1;
  const start = (env = {}, panelIdentity = 'home') => {
    const tunnel = createMcpTunnel({
      env,
      store,
      db,
      ownerVersion: () => version,
      managedOrigin,
      panelIdentity,
    });
    t.after(() => tunnel.close());
    return tunnel;
  };
  const saved = () => db.prepare('SELECT * FROM mcp_hosted_tunnel').get();
  const first = start();
  assert.equal(first.status().enabled, false);
  assert.throws(() => first.setEnabled(true));
  assert.equal(saved(), undefined);
  const { url } = first.setEnabled(true, true);
  await until(() => first.status().connected);
  const secret = store.decryptJson(saved().credential).token;
  assert.equal(url, managedOrigin + '/' + instanceId(digest(secret)) + '/mcp');
  assert(!JSON.stringify([first.status(), saved()]).includes(secret));
  first.close();
  await until(async () => (await fetch(url)).status === 404);
  const second = start();
  assert.equal(second.status().url, url);
  await until(() => second.status().connected);
  version++;
  second.ownerChanged();
  assert.equal(second.status().enabled, false);
  assert.equal(saved(), undefined);
  assert.notEqual(second.setEnabled(true, true).url, url);
  second.close();
  const moved = start({}, 'different');
  assert.equal(moved.status().enabled, false);
  moved.setEnabled(true, true);
  moved.close();
  const blocked = start({ MAYPLANE_MCP_RELAY_DISABLED: 'true' }, 'different');
  assert.equal(blocked.status().configured, false);
  assert.throws(() => blocked.setEnabled(true, true));
  assert.equal(saved(), undefined);
  const partial = start({ MAYPLANE_MCP_RELAY_URL: 'https://private.example' });
  assert.equal(partial.status().configured, false);
  assert.throws(() => partial.setEnabled(true, true));
});

// The live smoke test uses only this disposable owner and synthetic servers.
// CI normally runs the same flow against an isolated loopback Relay.
test(
  'hosted Relay: consent, scoped MCP, refresh, request cancellation and immediate URL retirement',
  { timeout: 90000 },
  async (t) => {
    const origin =
      process.env.MAYPLANE_TEST_HOSTED_RELAY === 'true'
        ? hostedRelay
        : await localRelay(t);
    const store = database(t);
    const owner = await initializeOwner(store.db);
    const machineId = randomUUID();
    store.save(
      'servers',
      { id: machineId, name: 'Relay test machine', transport: 'local' },
      { password: 'synthetic-secret' },
    );
    store.save(
      'servers',
      { id: randomUUID(), name: 'Forbidden machine', transport: 'local' },
      {},
    );
    const origins = [];
    const app = createApp({
      store,
      origins,
      engine: {},
      ownerAuth: true,
      relayOptions: { managedOrigin: origin, env: {} },
    });
    t.after(async () => {
      app.closeMcp();
      app.terminals.close();
      app.hub.close();
      await new Promise((resolve) => app.server.close(resolve));
    });
    app.server.listen(0, '127.0.0.1');
    await once(app.server, 'listening');
    const base = 'http://127.0.0.1:' + app.server.address().port;
    origins.push(base);
    const api = base + '/api/hub/mcp';
    const post = (path, input, headers = {}) =>
      fetch(path, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(12000),
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(input),
      });
    const session = await post(base + '/api/auth/login', owner, {
      origin: base,
    });
    assert.equal(session.status, 200);
    const cookie = session.headers.get('set-cookie').split(';')[0];
    const headers = {
      origin: base,
      cookie,
      'X-MayPlane-CSRF': (await session.json()).csrf,
    };
    const set = (enabled) =>
      post(api + '/tunnel', { enabled, acceptRelay: true }, headers);
    const state = () =>
      fetch(api + '?view=settings', { headers }).then((r) => r.json());
    assert.equal((await state()).tunnel.enabled, false);
    assert.equal(
      (
        await post(
          api + '/tunnel',
          { enabled: true, acceptRelay: true },
          { origin: base, cookie },
        )
      ).status,
      403,
    );
    assert.equal(
      (await post(api + '/tunnel', { enabled: true }, headers)).status,
      409,
    );
    const { connection, token } = await (
      await post(
        api + '/connections',
        { name: 'Relay test', mode: 'ask', machineIds: [machineId] },
        headers,
      )
    ).json();
    const { url } = await (await set(true)).json();
    assert.equal(new URL(url).origin, origin);
    await until(async () => (await state()).tunnel.connected);
    const issuer = url.slice(0, -4);
    const raw = async (path) =>
      fetch(path, { redirect: 'manual', signal: AbortSignal.timeout(12000) });
    const route = new URL(issuer).pathname;
    const discovery =
      origin + '/.well-known/oauth-protected-resource' + route + '/mcp';
    const rpc = (auth, name) =>
      post(
        url,
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: {} },
        },
        auth ? { authorization: 'Bearer ' + auth } : {},
      );
    assert.equal((await raw(issuer + '/api/hub/mcp')).status, 404);
    assert.equal((await raw(issuer + '/')).status, 404);
    const denied = await rpc(null, 'list_servers');
    assert.equal(denied.status, 401);
    assert.ok(denied.headers.get('www-authenticate').includes(discovery));
    assert.equal((await rpc(token, 'list_servers')).status, 401);
    assert.equal((await (await raw(discovery)).json()).resource, url);
    const config = await (
      await raw(origin + '/.well-known/oauth-authorization-server' + route)
    ).json();
    assert.equal(config.issuer, issuer);
    const redirect_uri = 'https://client.example/oauth/return';
    const dcr = await post(issuer + '/oauth/register', {
      client_name: 'Release check',
      redirect_uris: [redirect_uri],
      token_endpoint_auth_method: 'none',
    });
    assert.equal(dcr.status, 201);
    const { client_id } = await dcr.json();
    const code_verifier = randomBytes(32).toString('base64url');
    const params = {
      client_id,
      redirect_uri,
      resource: url,
      scope: 'mcp',
      response_type: 'code',
      code_challenge_method: 'S256',
      code_challenge: createHash('sha256')
        .update(code_verifier)
        .digest('base64url'),
    };
    const request = async () => {
      const page = await raw(
        issuer + '/oauth/authorize?' + new URLSearchParams(params),
      );
      assert.equal(page.status, 200);
      const href = (await page.text()).match(
        /href="([^"]+#mcp-authorize=[a-f0-9-]+)"/,
      )?.[1];
      assert.equal(new URL(href).origin, base);
      return new URL(href).hash.split('=')[1];
    };
    const id = await request();
    const authorize = (id) =>
      post(
        api + '/authorize',
        { id, connectionId: connection.id, allow: true, allowRefresh: true },
        headers,
      );
    const callback = new URL((await (await authorize(id)).json()).redirectUri);
    assert.equal(callback.searchParams.get('iss'), issuer);
    const exchange = async (fields) => {
      const result = await fetch(issuer + '/oauth/token', {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(12000),
        body: new URLSearchParams({ client_id, resource: url, ...fields }),
      });
      assert.equal(result.status, 200);
      return result.json();
    };
    const first = await exchange({
      grant_type: 'authorization_code',
      code: callback.searchParams.get('code'),
      code_verifier,
      redirect_uri,
    });
    const next = await exchange({
      grant_type: 'refresh_token',
      refresh_token: first.refresh_token,
    });
    assert.equal(next.scope, 'mcp');
    assert.ok(next.refresh_token && next.refresh_token !== first.refresh_token);
    assert.equal((await rpc(first.access_token, 'list_servers')).status, 401);
    const reply = await rpc(next.access_token, 'list_servers');
    assert.equal(reply.status, 200);
    const result = await reply.json();
    assert.equal(result.result.structuredContent.items.length, 1);
    assert.equal(result.result.structuredContent.items[0].id, machineId);
    assert.doesNotMatch(
      JSON.stringify(result),
      /Forbidden machine|synthetic-secret/,
    );
    const pending = (await (await rpc(next.access_token, 'list_chats')).json())
      .result.structuredContent;
    assert.equal(pending.status, 'pending');
    const stale = await request();
    assert.equal((await set(false)).status, 200);
    await until(async () => (await raw(discovery)).status === 404);
    assert.equal((await authorize(stale)).status, 409);
    assert.equal(
      (
        await post(
          api + '/approvals/' + pending.operationId,
          { decision: 'accept' },
          headers,
        )
      ).status,
      409,
    );
    assert.equal((await rpc(next.access_token, 'list_servers')).status, 404);
    assert.equal((await state()).connections[0].oauthClient, undefined);
    for (const table of [
      'mcp_oauth_grants',
      'mcp_oauth_clients',
      'mcp_oauth_registrations',
      'mcp_hosted_tunnel',
    ])
      assert.equal(
        store.db.prepare('SELECT count(*) AS n FROM ' + table).get().n,
        0,
      );
    const newRoute = await (await set(true)).json();
    assert.notEqual(newRoute.url, url);
    await until(async () => (await state()).tunnel.connected);
    assert.equal(
      (
        await post(
          newRoute.url,
          {},
          { authorization: 'Bearer ' + next.access_token },
        )
      ).status,
      401,
    );
    await set(false);
  },
);
