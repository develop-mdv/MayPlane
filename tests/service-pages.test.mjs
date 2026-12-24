import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
} from 'node:crypto';
import { createServer, request } from 'node:http';
import { connect as tcp } from 'node:net';
import { once } from 'node:events';
import { Duplex, Transform, duplexPair } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ssh2 from 'ssh2';
import { createApp } from '../runner/server.mjs';
import { openStore } from '../runner/store.mjs';
import { initializeOwner } from '../runner/owner-auth.mjs';
import { serviceInput } from '../runner/service-model.mjs';
import { connect } from '../runner/ssh.mjs';

import { createServices } from '../runner/services.mjs';
import { addServiceConversationBatch } from '../runner/service-conversation.mjs';
import { addCustomizationDraft } from '../runner/service-customization.mjs';

const origin = 'https://panel.example.test';
const domain = 'pages.example.test';
const password = 'owner test password long enough';
const sshPassword = 'temporary fixture password';

test('service pages normalize optional configuration and use only the selected machine', () => {
  const machine = { id: randomUUID(), transport: 'ssh' };
  const existing = serviceInput({ name: 'Existing card' }, machine);
  assert.equal(existing.page, undefined);
  const external = serviceInput(
    {
      page: {
        type: 'external',
        label: ' Open ',
        url: 'https://example.test/interface',
        host: 'ignored',
      },
    },
    machine,
    { previous: existing },
  );
  assert.deepEqual(external.page, {
    type: 'external',
    label: 'Open',
    url: 'https://example.test/interface',
  });
  assert.deepEqual(
    serviceInput({ name: 'Rename' }, machine, { previous: external }).page,
    external.page,
  );
  assert.equal(
    serviceInput({ page: null }, machine, { previous: external }).page,
    undefined,
  );
  assert.equal(
    serviceInput({ page: { type: 'panel' } }, machine, { previous: existing })
      .page.type,
    'panel',
  );
  for (const page of [
    { type: 'external', url: 'javascript:alert(1)' },
    { type: 'external', url: 'https://user:pass@example.test' },
    { type: 'ssh', port: 65536, path: '/' },
    { type: 'ssh', port: 8787, path: '//example.test' },
    { type: 'ssh', port: 8787, path: '/dir/..//example.test' },
    { type: 'ssh', port: 8787, path: '/admin?token=secret' },
  ])
    assert.throws(() =>
      serviceInput({ page }, machine, { previous: existing }),
    );
  assert.throws(() =>
    serviceInput(
      { page: { type: 'ssh', port: 8787 } },
      { ...machine, transport: 'connector' },
      { previous: existing },
    ),
  );
});

test('chat page drafts change the registry only after the owner saves them', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mayplane-page-draft-'));
  const store = openStore(dir, randomBytes(32));
  const machine = { id: randomUUID(), transport: 'ssh' };
  const services = createServices({
    store,
    machine: () => machine,
    save: (record) => store.save('settings', record, {}),
  });
  t.after(() => {
    services.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const page = {
    type: 'ssh',
    label: 'Открыть админку',
    port: 8787,
    path: '/api/v1/admin/',
  };
  const message = (tag, value) => ({
    id: randomUUID(),
    role: 'assistant',
    content: '```' + tag + '\n' + JSON.stringify(value) + '\n```',
  });
  const creation = message('mayplane-services', {
    services: [{ name: 'Quiet Helper', page }],
  });
  const session = { machineId: machine.id, secret: { messages: [creation] } };
  addServiceConversationBatch(session, new Set([creation.id]), (fields) =>
    services.chatDraft(fields, session),
  );
  const batch = session.secret.serviceBatches[0];
  assert.deepEqual(batch.cards[0].fields.page, page);
  assert.deepEqual(services.list(), []);
  const [{ serviceId }] = services.saveChatDrafts(
    machine.id,
    batch.cards,
    () => {},
  );
  assert.deepEqual(services.get(serviceId).page, page);

  const update = message('mayplane-service-config', { card: { page: null } });
  session.secret.messages.push(update);
  addCustomizationDraft(
    session,
    {
      messages: new Set([update.id]),
      customization: { service: services.get(serviceId), selected: machine },
    },
    services,
  );
  const draft = session.secret.serviceCustomizations[0];
  assert.deepEqual(draft.card, { page: null });
  assert.deepEqual(services.get(serviceId).page, page);
  services.saveCustomization(services.get(serviceId), draft, () => {});
  assert.equal(services.get(serviceId).page, undefined);
});

function localSocket(stream) {
  return Object.assign(stream, {
    remoteAddress: '127.0.0.1',
    remotePort: 50000,
    remoteFamily: 'IPv4',
    setTimeout() {
      return this;
    },
  });
}

function sshStream(ssh) {
  // Deliver SSH packets asynchronously, as a TCP socket would.
  const pipe = () =>
    new Transform({
      transform(chunk, _encoding, done) {
      setImmediate(() => done(null, chunk));
      },
    });
  const incoming = pipe(),
    outgoing = pipe();
  ssh.injectSocket(
    localSocket(Duplex.from({ readable: outgoing, writable: incoming })),
  );
  return localSocket(Duplex.from({ readable: incoming, writable: outgoing }));
}

async function listenLoopback(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

for (const inProcess of [true, false])
  test(
    'owner opens a loopback admin over SSH and uses its own login, resources and API (' +
      (inProcess ? 'in-process' : 'TCP loopback') +
      ')',
    { timeout: 30000 },
    async (t) => {
      const observed = [];
      const backend = createServer(async (req, res) => {
        observed.push({ url: req.url, headers: req.headers });
        if (req.url === '/api/v1/admin/') {
          res.end(
            '<script src="/static/admin.js"></script><a href="/redirect">Next</a>',
          );
        } else if (req.url === '/static/admin.js') {
          res.end('fetch("/admin/login")');
        } else if (req.url === '/redirect') {
          res
            .writeHead(302, {
              Location: 'http://127.0.0.1:' + backendPort + '/api/v1/admin/',
            })
            .end();
        } else if (req.url === '/admin/login') {
          let body = '';
          for await (const chunk of req) body += chunk;
          assert.equal(body, '{"token":"fixture-app-token"}');
          res
            .writeHead(200, {
              'Set-Cookie': [
                'app_session=fixture; Path=/; Domain=localhost',
                '__Host-mayplane_page=bad; Path=/; Secure',
              ],
            })
            .end('logged in');
        } else if (req.url === '/admin/data?limit=1') {
          assert.equal(req.headers.authorization, 'Bearer fixture-app-token');
          assert.equal(req.headers.cookie, 'app_session=fixture');
          res.end('private data');
        } else if (req.url === '/admin/events') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write('data: fixture\n\n');
        } else res.writeHead(404).end();
      });
      const backendPort = inProcess ? 8787 : await listenLoopback(backend);
      if (!inProcess) t.after(() => backend.close());
      const { privateKey } = generateKeyPairSync('rsa', {
        modulusLength: 2048,
      });
      const key = privateKey.export({ type: 'pkcs1', format: 'pem' });
      const fingerprint =
        'SHA256:' +
        createHash('sha256')
          .update(ssh2.utils.parseKey(key).getPublicSSH())
          .digest('base64')
          .replace(/=+$/, '');
      const forwarding = [];
      const ssh = new ssh2.Server({ hostKeys: [key] }, (client) => {
        client.on('error', () => {});
        client.on('authentication', (ctx) => {
          if (
            ctx.method === 'password' &&
            ctx.username === 'fixture' &&
            ctx.password === sshPassword
          )
            ctx.accept();
          else ctx.reject(['password']);
        });
        client.on('tcpip', (accept, reject, info) => {
          forwarding.push([info.destIP, info.destPort]);
          if (info.destIP !== '127.0.0.1' || info.destPort !== backendPort)
            return reject();
          const channel = accept();
          if (inProcess) {
            backend.emit('connection', localSocket(channel));
            return;
          }
          const port = tcp(backendPort, '127.0.0.1');
          channel.pipe(port).pipe(channel);
          channel.on('close', () => port.destroy());
        });
      });
      const sshPort = inProcess ? 22 : await listenLoopback(ssh);
      if (!inProcess) t.after(() => ssh.close());
      const dir = mkdtempSync(join(tmpdir(), 'mayplane-pages-'));
      const store = openStore(dir, randomBytes(32));
      await initializeOwner(store.db, { username: 'owner', password });
      const machineId = randomUUID();
      store.save(
        'servers',
        {
          id: machineId,
          name: 'Для тихого помошника',
          transport: 'ssh',
          host: '127.0.0.1',
          username: 'fixture',
          port: sshPort,
          fingerprint,
        },
        { password: sshPassword },
      );
      const app = createApp({
        store,
        ownerAuth: true,
        publicUrl: origin,
        origins: [origin],
        trustProxy: true,
        servicePagesDomain: domain,
        engine: {},
        ...(inProcess && {
          servicePageOptions: {
            connectSsh(machine, options) {
              return connect(
                {
                  ...machine,
                  secret: { ...machine.secret, sock: sshStream(ssh) },
                },
                options,
              );
            },
          },
        }),
      });
      const panelPort = inProcess ? 8788 : await listenLoopback(app.server);
      t.after(async () => {
        app.terminals.close();
        if (inProcess) app.server.emit('close');
        else await new Promise((resolve) => app.server.close(resolve));
        store.close();
        rmSync(dir, { recursive: true, force: true });
      });
      function send(
        path,
        {
          host = new URL(origin).host,
          method = 'GET',
          body,
          headers = {},
          onChunk,
        } = {},
      ) {
        return new Promise((resolve, reject) => {
          const createConnection = inProcess
            ? () => {
                const [client, server] = duplexPair();
                app.server.emit('connection', localSocket(server));
                return localSocket(client);
              }
            : undefined;
          const req = request(
            {
              host: '127.0.0.1',
              port: panelPort,
              createConnection,
              path,
              method,
              headers: {
                Host: host,
                'X-Forwarded-Proto': 'https',
                ...(body ? { 'Content-Length': Buffer.byteLength(body) } : {}),
                ...headers,
              },
            },
            (res) => {
              let data = '';
              res.on('data', (chunk) => {
                data += chunk;
                onChunk?.(chunk);
              });
              res.on('error', reject);
              res.on('end', () =>
                resolve({ status: res.statusCode, headers: res.headers, data }),
              );
            },
          );
          req.on('error', reject);
          req.end(body);
        });
      }
      const login = await send('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ username: 'owner', password }),
        headers: { Origin: origin, 'Content-Type': 'application/json' },
      });
      assert.equal(login.status, 200, login.data);
      let ownerCookie = login.headers['set-cookie'][0].split(';')[0];
      let csrf = JSON.parse(login.data).csrf;
      function mutate(path, body, method = 'POST') {
        return send(path, {
          method,
          body: JSON.stringify(body),
          headers: {
            Origin: origin,
            Cookie: ownerCookie,
            'X-MayPlane-CSRF': csrf,
            'Content-Type': 'application/json',
          },
        });
      }
      const root = '/api/hub/services';
      const page = {
        type: 'ssh',
        label: 'Открыть админку',
        port: backendPort,
        path: '/api/v1/admin/',
      };
      const created = await mutate(root, {
        name: 'Quiet Helper',
        machineId,
        page,
      });
      assert.equal(created.status, 201, created.data);
      const service = root + '/' + JSON.parse(created.data).id;
      const check = await mutate(service + '/page-check', {
        machineId: randomUUID(),
        page: { ...page, port: 9 },
      });
      assert.deepEqual(JSON.parse(check.data), {
        status: 200,
        available: true,
      });
      assert.deepEqual(forwarding, [['127.0.0.1', backendPort]]);
      const savedMachine = store.get('servers', machineId);
      store.save('servers', {
        ...savedMachine,
        fingerprint: 'SHA256:' + 'X'.repeat(43),
      });
      const wrongKey = await mutate(service + '/page-check', {});
      assert.equal(wrongKey.status, 502);
      assert.match(wrongKey.data, /отпечаток ключа/);
      assert.ok(!wrongKey.data.includes(sshPassword));
      store.save('servers', savedMachine);
      assert.deepEqual(forwarding, [['127.0.0.1', backendPort]]);
      const closed = await mutate(root, {
        name: 'Closed port',
        machineId,
        page: { ...page, port: 9 },
      });
      assert.equal(closed.status, 201, closed.data);
      const denied = await mutate(
        root + '/' + JSON.parse(closed.data).id + '/page-check',
        {},
      );
      assert.equal(denied.status, 502);
      assert.match(denied.data, /127.0.0.1/);
      forwarding.length = 0;
      assert.equal(
        (await send(service + '/page-open', { method: 'POST' })).status,
        401,
      );
      const launch = await mutate(service + '/page-open', {
        machineId: randomUUID(),
        host: 'ignored',
        port: 123,
      });
      assert.equal(launch.status, 200, launch.data);
      const { url, token } = JSON.parse(launch.data);
      const isolated = new URL(url);
      const host = isolated.host;
      assert.notEqual(isolated.origin, origin);
      const other = await mutate(root, {
        name: 'Other dashboard',
        machineId,
        page,
      });
      assert.equal(other.status, 201, other.data);
      const otherLaunch = await mutate(
        root + '/' + JSON.parse(other.data).id + '/page-open',
        {},
      );
      assert.equal(otherLaunch.status, 200, otherLaunch.data);
      const otherHost = new URL(JSON.parse(otherLaunch.data).url).host;
      assert.notEqual(host, otherHost);
      assert.equal((await send(page.path, { host })).status, 401);
      assert.equal(
        (await send(page.path, { host, headers: { Cookie: ownerCookie } }))
          .status,
        401,
      );
      assert.equal(
        (
          await send(page.path, {
            host,
            headers: { 'X-Forwarded-Proto': 'http' },
          })
        ).status,
        403,
      );
      assert.equal(forwarding.length, 0);
      const redeem = (destination = host) =>
        send(isolated.pathname, {
          host: destination,
          method: 'POST',
          headers: {
            Origin: origin,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams({ ticket: token }).toString(),
        });
      assert.equal((await redeem(otherHost)).status, 401);
      const opened = await redeem();
      assert.equal(opened.status, 200, opened.data);
      assert.match(opened.data, /location.replace\("\/api\/v1\/admin\/"\)/);
      assert.equal((await redeem()).status, 401);
      const pageCookie = opened.headers['set-cookie'][0].split(';')[0];
      assert.match(
        opened.headers['set-cookie'][0],
        /HttpOnly; Secure; SameSite=Strict/,
      );
      assert.equal(
        (
          await send(page.path, {
            host: otherHost,
            headers: { Cookie: pageCookie },
          })
        ).status,
        401,
      );
      const browse = (path, options = {}) =>
        send(path, {
          ...options,
          host,
          headers: {
            ...options.headers,
            Cookie: pageCookie + '; ' + ownerCookie + (options.cookie || ''),
            'X-MayPlane-CSRF': csrf,
          },
        });
      assert.match((await browse(page.path)).data, /admin.js/);
      assert.match((await browse('/static/admin.js')).data, /admin\/login/);
      assert.equal(
        (
          await browse('/static/admin.js', {
            headers: { 'Sec-Fetch-Dest': 'serviceworker' },
          })
        ).status,
        403,
      );
      assert.equal(
        (await browse('/redirect')).headers.location,
        isolated.origin + page.path,
      );
      const appLogin = await browse('/admin/login', {
        method: 'POST',
        body: '{"token":"fixture-app-token"}',
        headers: {
          Origin: isolated.origin,
          'Content-Type': 'application/json',
        },
      });
      assert.equal(appLogin.status, 200);
      assert.deepEqual(appLogin.headers['set-cookie'], [
        'app_session=fixture; Path=/',
      ]);
      assert.equal(
        (
          await browse('/admin/data?limit=1', {
            headers: { Authorization: 'Bearer fixture-app-token' },
            cookie: '; app_session=fixture',
          })
        ).data,
        'private data',
      );
      assert.equal(
        (await browse('/admin/data?limit=1', { headers: { Origin: origin } }))
          .status,
        403,
      );
      assert.equal(
        (await send('/api/state', { headers: { Cookie: pageCookie } })).status,
        401,
      );
      assert.ok(
        observed.every(
          ({ headers }) =>
            !headers.cookie?.includes('mayplane') &&
            !headers['x-mayplane-csrf'] &&
            !headers['x-forwarded-proto'],
        ),
      );
      assert.ok(
        forwarding.every(
          ([network, port]) => network === '127.0.0.1' && port === backendPort,
        ),
      );
      const firstEvent = Promise.withResolvers();
      const eventStream = browse('/admin/events', {
        onChunk: firstEvent.resolve,
      });
      const streamClosed = assert.rejects(eventStream, { code: 'ECONNRESET' });
      assert.match((await firstEvent.promise).toString(), /data: fixture/);
      assert.equal((await mutate('/api/auth/logout', {})).status, 200);
      await streamClosed;
      assert.equal((await browse(page.path)).status, 401);
      const relogin = await send('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ username: 'owner', password }),
        headers: { Origin: origin, 'Content-Type': 'application/json' },
      });
      ownerCookie = relogin.headers['set-cookie'][0].split(';')[0];
      csrf = JSON.parse(relogin.data).csrf;
      assert.equal(
        (
          await mutate(
            service,
            { page: { ...page, path: '/changed/' } },
            'PATCH',
          )
        ).status,
        200,
      );
      assert.equal((await browse(page.path)).status, 404);
      assert.equal((await mutate(service, { page }, 'PATCH')).status, 200);
      assert.equal((await browse(page.path)).status, 404);
    },
  );
