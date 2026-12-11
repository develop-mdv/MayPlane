import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, randomUUID, generateKeyPairSync } from 'node:crypto';
import ssh2 from 'ssh2';
import { openStore } from '../runner/store.mjs';
import { createApp } from '../runner/server.mjs';
import { createEngine } from '../runner/engine.mjs';
import { fingerprint } from '../runner/ssh.mjs';
import { serverCredentials } from '../runner/server-editor.mjs';
import { sshAddressFields, sshAddressInput } from '../lib/machine-connection.mjs';

test('SSH address fields allow IPv6 alone and keep the current family on edit', () => {
  const ipv4 = '192.0.2.1';
  const ipv6 = '2001:db8::10';
  assert.deepEqual(sshAddressFields({ host: ipv6 }), { ipv4: '', ipv6 });
  assert.deepEqual(sshAddressInput({ ipv4: '', ipv6 }), { host: ipv6, alternateHost: '' });
  assert.deepEqual(sshAddressInput({ ipv4, ipv6 }), { host: ipv4, alternateHost: ipv6 });
  const edited = sshAddressInput({ ipv4, ipv6 }, ipv6);
  assert.deepEqual(edited, { host: ipv6, alternateHost: ipv4 });
  assert.deepEqual(sshAddressFields(edited), { ipv4, ipv6 });
});

test('server editing validates SSH before committing and preserves linked projects', async (t) => {
  const privateKey = generateKeyPairSync('rsa', {
    modulusLength: 2048,
  }).privateKey.export({ type: 'pkcs1', format: 'pem' });
  let password = 'initial-ssh-password',
    attempts = 0;
  const clients = new Set();
  const ssh = new ssh2.Server({ hostKeys: [privateKey] }, (client) => {
    clients.add(client);
    client.on('error', () => {});
    client.on('close', () => clients.delete(client));
    client.on('authentication', (ctx) => {
      attempts++;
      if (ctx.method === 'password' && ctx.password === password) ctx.accept();
      else ctx.reject();
    });
  });
  await new Promise((resolve) => ssh.listen(0, '127.0.0.1', resolve));
  const dir = mkdtempSync(join(tmpdir(), 'mayplane-server-edit-'));
  const key = randomBytes(32);
  const store = openStore(dir, key);
  const id = randomUUID();
  const initial = {
    id,
    name: 'old-name',
    region: 'old-region',
    host: '127.0.0.1',
    port: ssh.address().port,
    username: 'root',
    status: 'offline',
    secret: { password },
  };
  initial.fingerprint = await fingerprint(initial);
  store.save('servers', initial);
  let afterInspect = () => {};
  const engine = createEngine(store, {
    metrics: async () => {
      afterInspect();
      return { status: 'online', cpu: 5, memory: 10, disk: 15 };
    },
  });
  const { server, terminals } = createApp({
    store,
    token: 'owner-token',
    engine,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const request = (body, token = 'owner-token') =>
    fetch(base + '/servers/' + id, {
      method: 'PATCH',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
  t.after(async () => {
    terminals.close();
    for (const client of clients) client.end();
    await Promise.all([
      new Promise((r) => server.close(r)),
      new Promise((r) => ssh.close(r)),
    ]);
    store.close();
    assert.ok(dir.startsWith(join(tmpdir(), 'mayplane-server-edit-')));
    rmSync(dir, { recursive: true, force: true });
  });
  assert.equal((await request({ name: 'denied' }, 'wrong')).status, 401);
  await t.test(
    'metadata and blank credentials retain access while offline',
    async () => {
      const count = attempts;
      assert.equal(
        (
          await request({
            name: 'new-name',
            region: 'new-region',
            password: '',
          })
        ).status,
        200,
      );
      const saved = store.get('servers', id);
      assert.equal(saved.name, 'new-name');
      assert.equal(saved.region, 'new-region');
      assert.equal(saved.status, 'offline');
      assert.deepEqual(saved.secret, initial.secret);
      assert.equal(attempts, count);
    },
  );
  await t.test(
    'invalid data and failed SSH leave the complete record untouched',
    async () => {
      const before = store.get('servers', id);
      for (const body of [
        { port: 0 },
        { port: 65536 },
        { host: 'example.invalid' },
        { alternateHost: 'example.invalid' },
        { alternateHost: '192.0.2.1' },
        { username: 'someone;id' },
        { password: {} },
        { password: 'one', privateKey: 'two' },
        { fingerprint: 'bad' },
        { name: 'changed', password: 'wrong' },
      ]) {
        assert.equal((await request(body)).status, 400);
        assert.deepEqual(store.get('servers', id), before);
      }
    },
  );
  await t.test('adding and removing a second address keeps the SSH connection', async () => {
    const count = attempts;
    assert.equal((await request({ alternateHost: '2001:db8::10' })).status, 200);
    assert.equal((await request({ name: 'dual-stack' })).status, 200);
    assert.equal(store.get('servers', id).alternateHost, '2001:db8::10');
    assert.equal((await request({ alternateHost: '' })).status, 200);
    assert.equal(store.get('servers', id).alternateHost, '');
    assert.equal(attempts, count);
  });
  await t.test(
    'verified credential rotation persists encrypted values and keeps project identity',
    async () => {
      const project = {
        id: randomUUID(),
        name: 'project-one',
        serverId: id,
        secret: { env: 'SECRET=project-value' },
      };
      store.save('projects', project);
      password = 'rotated-ssh-password';
      const response = await request({ password });
      assert.equal(response.status, 200);
      assert.ok(!(await response.text()).includes(password));
      assert.equal(store.get('servers', id).secret.password, password);
      assert.equal(store.get('servers', id).status, 'online');
      assert.deepEqual(store.get('projects', project.id), project);
      assert.ok(!JSON.stringify(store.snapshot()).includes(password));
      assert.ok(!readFileSync(join(dir, 'mayplane.sqlite')).includes(password));
      const reopened = openStore(dir, key);
      assert.equal(reopened.get('servers', id).secret.password, password);
      reopened.close();
      const stable = store.get('servers', id);
      assert.equal(
        (await request({ fingerprint: 'SHA256:' + 'A'.repeat(43) })).status,
        409,
      );
      assert.deepEqual(store.get('servers', id), stable);
    },
  );
  await t.test(
    'duplicates, running transfers and concurrent changes are rejected',
    async () => {
      store.save('servers', { ...initial, id: randomUUID(), port: 2222 });
      const stable = store.get('servers', id);
      assert.equal((await request({ port: 2222 })).status, 409);
      const job = {
        id: randomUUID(),
        type: 'migration',
        target: id,
        status: 'pending',
        createdAt: new Date().toISOString(),
      };
      store.save('jobs', job);
      assert.equal((await request({ name: 'blocked' })).status, 409);
      assert.deepEqual(store.get('servers', id), stable);
      store.save('jobs', { ...job, status: 'success' });
      password = 'another-password';
      afterInspect = () =>
        store.save('servers', {
          ...store.get('servers', id),
          region: 'concurrent-edit',
        });
      assert.equal((await request({ password })).status, 409);
      assert.equal(
        store.get('servers', id).secret.password,
        stable.secret.password,
      );
      assert.equal(store.get('servers', id).region, 'concurrent-edit');
    },
  );
  await t.test('loopback root and mayplane have independent SSH credentials on one port', async () => {
    afterInspect = () => {};
    const addMayPlane = () => fetch(base + '/servers', {
      method: 'POST',
      headers: { Authorization: 'Bearer owner-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Local mayplane', host: initial.host, port: initial.port,
        username: 'mayplane', fingerprint: initial.fingerprint, password,
      }),
    });
    const responses = await Promise.all([addMayPlane(), addMayPlane()]);
    assert.deepEqual(responses.map((response) => response.status).sort((a, b) => a - b), [201, 409]);
    const profiles = store.list('servers').filter((server) => server.port === initial.port);
    assert.deepEqual(profiles.map((server) => server.username).sort(), ['mayplane', 'root']);
    assert.equal((await request({ username: 'mayplane' })).status, 409);
    assert.equal(store.get('servers', id).username, 'root');
  });
});

test('switching SSH authentication removes obsolete credentials', () => {
  assert.deepEqual(
    serverCredentials({ privateKey: 'new-key' }, { password: 'old' }),
    { privateKey: 'new-key' },
  );
  assert.deepEqual(
    serverCredentials({ password: 'new' }, { privateKey: 'old-key' }),
    { password: 'new' },
  );
  assert.deepEqual(
    serverCredentials({ password: '', privateKey: '' }, { password: 'old' }),
    { password: 'old' },
  );
});
