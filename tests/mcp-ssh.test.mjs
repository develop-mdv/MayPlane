import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
} from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ssh2 from 'ssh2';
import { createMcpAccess } from '../runner/mcp-access.mjs';
import { openStore } from '../runner/store.mjs';

const password = 'fake-ssh-password';
const command = "printf '%s\\n' 'status: тест'\n  hostname";
const privateData =
  /fake-ssh-password|private-stdout|private-stderr|PRIVATE KEY|fake-passphrase/;
const key = () =>
  generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
    type: 'pkcs1',
    format: 'pem',
  });
const hostKey = key();
const credential = {
  password,
  passphrase: 'fake-passphrase',
  privateKey: key(),
};
const fingerprint =
  'SHA256:' +
  createHash('sha256')
    .update(ssh2.utils.parseKey(hostKey).getPublicSSH())
    .digest('base64')
    .replace(/=+$/, '');

// The SSH endpoint records the exact framed script and emits canned output.
// No shell is started, even after the owner accepts the action.
async function target(t) {
  const clients = new Set();
  const events = { connections: 0, logins: 0, scripts: [] };
  const server = new ssh2.Server({ hostKeys: [hostKey] }, (client) => {
    events.connections++;
    clients.add(client);
    client.on('error', () => {});
    client.once('close', () => clients.delete(client));
    client.on('authentication', (ctx) => {
      if (
        ctx.method !== 'password' ||
        ctx.username !== 'operator' ||
        ctx.password !== password
      )
        return ctx.reject();
      events.logins++;
      events.beforeLogin?.();
      ctx.accept();
    });
    client.on('ready', () =>
      client.on('session', (accept) => {
        accept().on('exec', (open) => {
          const channel = open();
          const chunks = [];
          channel.on('data', (chunk) => {
            chunks.push(chunk);
            if (chunk.at(-1) !== 0) return;
            events.scripts.push(Buffer.concat(chunks).toString());
            channel.write('private-stdout ' + password + '\n');
            channel.stderr.write(
              'private-stderr ' + credential.passphrase + '\n',
            );
            channel.exit(7);
            channel.end();
          });
        });
      }),
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = new Promise((resolve) => server.close(resolve));
    for (const client of clients) client.end();
    await closed;
  });
  return { events, port: server.address().port };
}

function fixture(t, port) {
  const dir = mkdtempSync(join(tmpdir(), 'mayplane-mcp-ssh-'));
  const store = openStore(dir, randomBytes(32));
  const machine = {
    id: randomUUID(),
    name: 'Build host',
    transport: 'ssh',
    platform: 'linux',
    host: '127.0.0.1',
    port,
    username: 'operator',
    fingerprint,
  };
  const save = (changes = {}, secret = credential) =>
    store.save('servers', { ...machine, ...changes }, secret);
  save();
  const access = createMcpAccess({
    store,
    hub: {},
    ownerVersion: () => 1,
    panelUrl: () => 'https://panel.example',
  });
  t.after(() => {
    access.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const { connection } = access.create({
    name: 'Infra client',
    machineIds: [machine.id],
    mode: 'safe',
  });
  const args = { serverId: machine.id, command };
  const run = (request = args) =>
    access.call(connection, 'server_exec', request);
  const poll = ({ operationId }) =>
    access.call(connection, 'get_operation', { operationId });
  const approve = ({ operationId }) =>
    access.decide(operationId, { decision: 'accept' });
  return { access, connection, machine, save, run, poll, approve, args };
}

test('direct MCP SSH requires a single-use decision for the exact command and returns only exit status', async (t) => {
  const { events, port } = await target(t);
  const { access, connection, machine, run, poll, approve, args } = fixture(
    t,
    port,
  );
  const request = { ...args };
  const pending = await run(request);
  request.command = 'hostname';
  assert.equal(pending.status, 'pending');
  assert.equal((await run()).operationId, pending.operationId);
  const review = access.snapshot().approvals[0];
  assert.equal(review.parameters.command, command);
  assert.ok(review.details.includes('operator@127.0.0.1:' + port));
  assert.ok(review.details.includes(command));
  assert.equal(review.allowTemporary, false);
  await assert.rejects(
    access.decide(pending.operationId, { decision: 'accept', minutes: 30 }),
  );
  assert.equal(events.connections, 0);
  assert.equal((await poll(pending)).status, 'pending');

  const accepted = approve(pending);
  await assert.rejects(approve(pending));
  assert.equal((await accepted).status, 'completed');
  assert.equal(events.logins, 1);
  assert.deepEqual(events.scripts, [command + '\n\0']);
  const result = await poll(pending);
  assert.deepEqual(result.result, { serverId: machine.id, exitCode: 7 });
  const server = await access.call(connection, 'get_server', {
    serverId: machine.id,
  });
  for (const item of [pending, result, server]) {
    const data = JSON.stringify(item);
    assert.doesNotMatch(data, privateData);
    assert.doesNotMatch(
      data,
      /127\.0\.0\.1|operator@|printf|SHA256:|privateKey/,
    );
  }
  assert.doesNotMatch(JSON.stringify(access.snapshot()), privateData);
  const again = await run();
  assert.equal(again.status, 'pending');
  assert.notEqual(again.operationId, pending.operationId);
  await access.decide(again.operationId, { decision: 'decline' });
  assert.equal((await poll(again)).status, 'denied');
  assert.equal(events.scripts.length, 1);
});

test('direct MCP SSH checks the pinned key before login and rechecks the approved target after login', async (t) => {
  const { events, port } = await target(t);
  const { save, run, poll, approve } = fixture(t, port);
  save({ fingerprint: 'SHA256:' + 'x'.repeat(43) });
  const wrongKey = await run();
  assert.equal((await approve(wrongKey)).status, 'failed');
  assert.doesNotMatch(JSON.stringify(await poll(wrongKey)), privateData);
  assert.equal(events.logins, 0);
  assert.equal(events.scripts.length, 0);

  save();
  events.beforeLogin = () => save({ username: 'new-user' });
  const changed = await run();
  assert.equal((await approve(changed)).status, 'failed');
  assert.equal(events.logins, 1);
  assert.equal(events.scripts.length, 0);
});

test('MCP rejects changed SSH credentials, target changes, malformed commands and revoked grants before dispatch', async (t) => {
  const { events, port } = await target(t);
  const { access, connection, run, approve, save, args } = fixture(t, port);
  for (const extra of [
    { host: 'example.test' },
    { username: 'unknown' },
    { command: 'host\0name' },
    { command: 'host\u202ename' },
    { command: 'host\u001bname' },
  ])
    await assert.rejects(run({ ...args, ...extra }));
  assert.equal(access.pendingCount(), 0);

  const changed = await run();
  save({ username: 'new-user' });
  assert.equal((await approve(changed)).status, 'failed');

  save();
  const rotated = await run();
  save({}, { ...credential, password: 'replacement' });
  assert.equal((await approve(rotated)).status, 'failed');

  const revoked = await run();
  access.revoke(connection.id);
  await assert.rejects(approve(revoked));
  await assert.rejects(run());
  assert.equal(access.pendingCount(), 0);
  assert.equal(events.connections, 0);
});
