// Run after the production build; uses a disposable database, never the owner's data.
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { withoutPanelSecrets } from '../runner/config.mjs';
import { openStore } from '../runner/store.mjs';

const directory = await mkdtemp(join(tmpdir(), 'mayplane-production-'));
const freePort = async () => {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise((r) => server.close(r));
  return port;
};
const port = await freePort(),
  webPort = await freePort(),
  base = `http://127.0.0.1:${port}`;
const config = join(directory, 'panel.env'),
  key = randomBytes(32).toString('hex');
const env = {
  ...withoutPanelSecrets(),
  MAYPLANE_ENV_FILE: config,
  HOST: '127.0.0.1',
  PORT: String(port),
};
await writeFile(
  config,
  `MAYPLANE_ENCRYPTION_KEY=${key}\nMAYPLANE_DATA_DIR=${join(directory, 'data').replaceAll('\\', '/')}\nHOST=127.0.0.1\nPORT=${port}\nMAYPLANE_WEB_PORT=${webPort}\nMAYPLANE_PUBLIC_URL=${base}\n`,
  { mode: 0o600 },
);
const initial = 'production test passphrase 12345',
  next = 'replacement test passphrase 12345';
let app,
  output = '';
function capture(child) {
  child.stdout.on('data', (b) => {
    output = (output + b).slice(-16000);
  });
  child.stderr.on('data', (b) => {
    output = (output + b).slice(-16000);
  });
  return child;
}
async function setup(reset = false) {
  const child = capture(
    spawn(
      process.execPath,
      [
        'runner/setup.mjs',
        '--username',
        'smoke-owner',
        '--password-stdin',
        ...(reset ? ['--reset'] : []),
      ],
      { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
    ),
  );
  child.stdin.end(initial + '\n');
  assert.equal((await once(child, 'exit'))[0], 0);
}
async function request(path, { body, cookie, csrf } = {}) {
  return fetch(base + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      Origin: base,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
      ...(csrf ? { 'X-MayPlane-CSRF': csrf } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(10000),
  });
}
const pause = () => new Promise((r) => setTimeout(r, 100));
async function ready(path, check = () => Promise.resolve(true)) {
  for (let n = 0; n < 200; n++) {
    if (app.exitCode !== null) throw new Error('Production process exited');
    try {
      const response = await request(path);
      if (response.ok && (await check(response))) return;
    } catch {}
    await pause();
  }
  throw new Error('Production readiness timed out');
}
try {
  await setup();
  const machineId = randomUUID();
  const store = openStore(join(directory, 'data'), Buffer.from(key, 'hex'));
  try {
    store.save('servers', {
      id: machineId, name: 'Smoke machine', transport: 'ssh', platform: 'linux',
    }, {});
  } finally {
    store.close();
  }
  // IPC exists only in this test wrapper, allowing clean Windows shutdown of the supervised children.
  app = capture(
    spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        "await import('./runner/start.mjs');process.on('message',value=>{if(value==='stop')process.emit('SIGTERM')});",
      ],
      { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] },
    ),
  );
  await ready('/healthz');
  await ready('/', async (response) =>
    (await response.text()).includes('MayPlane'),
  );
  const page = await request('/');
  const html = await page.text();
  assert.match(html, /<html[^>]+lang="en"/);
  assert.match(html, /<link(?=[^>]*\brel="icon")(?=[^>]*\bhref="\/favicon\.svg")[^>]*>/);
  const favicon = await request('/favicon.svg');
  assert.equal(favicon.status, 200);
  assert.match(favicon.headers.get('content-type'), /image\/svg\+xml/);
  assert.match(await favicon.text(), /<svg\b/);
  assert.match(
    page.headers.get('content-security-policy'),
    /frame-ancestors 'none'/,
  );
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  assert.match(page.headers.get('permissions-policy'), /\bmicrophone=\(self\)/);
  const designFrame = await request('/service-card-design');
  assert.equal(designFrame.status, 200);
  assert.match(await designFrame.clone().text(), /<html lang="en">/);
  const russianFrame = await request('/service-card-design?lang=ru');
  assert.match(await russianFrame.text(), /<html lang="ru">/);
  assert.equal(designFrame.headers.get('x-frame-options'), 'SAMEORIGIN');
  const script = /<script>([\s\S]*?)<\/script>/.exec(
    await designFrame.text(),
  )?.[1];
  assert.ok(script);
  const policy = designFrame.headers.get('content-security-policy');
  assert.match(
    policy,
    /default-src 'none'.*frame-ancestors 'self'.*sandbox allow-scripts/,
  );
  const hash = createHash('sha256').update(script).digest('base64');
  assert.ok(policy.includes(`script-src 'sha256-${hash}'`));
  assert.equal((await request('/api/hub')).status, 401);
  assert.equal((await request('/api/hub/notifications/push')).status, 401);
  const login = await request('/api/auth/login', {
    body: { username: 'smoke-owner', password: initial },
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0],
    session = await login.json();
  assert.equal((await request('/api/hub', { cookie })).status, 200);
  const serviceResponse = await request('/api/hub/services', {
    cookie, csrf: session.csrf, body: { machineId, name: 'Smoke service' },
  });
  assert.equal(serviceResponse.status, 201);
  const service = await serviceResponse.json();
  const fieldsUrl = '/api/hub/services/' + service.id + '/input-fields';
  const value = '  sample-secret\n'.repeat(12_000);
  const fieldResponse = await request(fieldsUrl, {
    cookie, csrf: session.csrf, body: { label: 'Token', type: 'secret', value },
  });
  assert.equal(fieldResponse.status, 201);
  const field = await fieldResponse.json();
  assert.equal(field.value, undefined);
  const revealUrl = fieldsUrl + '/' + field.id + '/reveal';
  assert.equal((await request(revealUrl, { body: {} })).status, 401);
  assert.equal((await request(revealUrl, { cookie, body: {} })).status, 403);
  const reveal = await request(revealUrl, { cookie, csrf: session.csrf, body: {} });
  assert.equal(reveal.status, 200);
  assert.equal(reveal.headers.get('cache-control'), 'no-store');
  assert.equal((await reveal.json()).value, value);
  const push = await request('/api/hub/notifications/push', { cookie });
  assert.match((await push.json()).publicKey, /^[\w-]{87}$/);
  assert.equal(
    (await request('/api/hub/notifications/push', { cookie, body: {} })).status,
    403,
  );
  assert.equal(
    (await request('/api/auth/logout', { cookie, body: {} })).status,
    403,
  );
  const credentials = await request('/api/auth/credentials', {
    cookie,
    csrf: session.csrf,
    body: {
      username: 'changed-owner',
      currentPassword: initial,
      newPassword: next,
    },
  });
  assert.equal(credentials.status, 200);
  const currentCookie = credentials.headers.get('set-cookie').split(';')[0];
  assert.equal((await request('/api/hub', { cookie })).status, 401);
  assert.equal(
    (await request('/api/hub', { cookie: currentCookie })).status,
    200,
  );
  await setup(); // Re-running setup must not reset the changed password.
  assert.equal(
    (
      await request('/api/auth/login', {
        body: { username: 'changed-owner', password: next },
      })
    ).status,
    200,
  );
  await setup(true); // Recovery must invalidate already issued sessions without a restart.
  assert.equal(
    (await request('/api/hub', { cookie: currentCookie })).status,
    401,
  );
  assert.equal(
    (
      await request('/api/auth/login', {
        body: { username: 'smoke-owner', password: initial },
      })
    ).status,
    200,
  );
  assert.match(await readFile(config, 'utf8'), new RegExp(key));
  console.log(
    'Production smoke passed: standalone rendering, protected API, login, credential changes, idempotent setup, CLI recovery.',
  );
} catch (error) {
  console.error(
    output
      .replaceAll(initial, '[password]')
      .replaceAll(next, '[password]')
      .replaceAll(key, '[key]'),
  );
  throw error;
} finally {
  if (app && app.exitCode === null) {
    const exited = once(app, 'exit');
    app.send('stop');
    await exited;
  }
  await rm(directory, { recursive: true, force: true });
}
