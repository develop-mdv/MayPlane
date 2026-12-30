import assert from 'node:assert/strict';
import test from 'node:test';
import { run } from './verify.mjs';

const base = 'https://panel.example';
const sha = '1'.repeat(40);
const main = 'https://api.github.com/repos/owner/repo/git/ref/heads/main';
const resource = '/.well-known/oauth-protected-resource/mcp';
const issuer = '/.well-known/oauth-authorization-server';
const health = (match, result = 'success') =>
  Response.json(
    { ok: true },
    {
      headers: {
        ...(match ? { 'x-mayplane-revision-match': 'true' } : {}),
        ...(result ? { 'x-mayplane-deployment-result': result } : {}),
      },
    },
  );
const tip = (value) => Response.json({ object: { sha: value } });
const oauth = {
  issuer: base,
  registration_endpoint: base + '/oauth/register',
  authorization_endpoint: base + '/oauth/authorize',
  token_endpoint: base + '/oauth/token',
  code_challenge_methods_supported: ['S256'],
};

function mock(override = () => undefined) {
  let time = 0;
  const calls = [],
    writes = [],
    logs = [];
  const env = {
    MAYPLANE_PUBLIC_URL: base,
    GITHUB_SHA: sha,
    GITHUB_RUN_ID: '321',
    GITHUB_RUN_ATTEMPT: '2',
    GH_TOKEN: 'secret',
    GITHUB_REPOSITORY: 'owner/repo',
    GITHUB_OUTPUT: 'output',
  };
  let mode;
  const options = {
    env,
    now: () => time,
    sleep: async (ms) => {
      time += ms;
    },
    append: (...args) => writes.push(args),
    log: (message) => logs.push(message),
    async request(url, { method, headers, redirect, signal }) {
      assert.equal(redirect, 'manual');
      assert(signal instanceof AbortSignal);
      const path = url === main ? 'main' : new URL(url).pathname;
      if (url !== main) assert.equal(new URL(url).origin, base);
      assert.equal(
        headers.Authorization,
        url === main ? 'Bearer secret' : undefined,
      );
      assert.equal(
        headers['X-MayPlane-Expected-Revision'],
        path === '/healthz' ? sha : undefined,
      );
      assert.equal(
        headers['X-MayPlane-Expected-Deployment'],
        path === '/healthz' && mode === '--wait' ? '321-2' : undefined,
      );
      assert.equal(method, path === '/mcp' ? 'POST' : 'GET');
      calls.push(path);
      const response = override(path, time);
      if (response) return response;
      switch (path) {
        case 'main':
          return tip(sha);
        case '/healthz':
          return health(true);
        case resource:
          return Response.json({
            resource: base + '/mcp',
            authorization_servers: [base],
          });
        case issuer:
          return Response.json(oauth);
        case '/mcp':
          return new Response(null, {
            status: 401,
            headers: {
              'www-authenticate':
                'Bearer resource_metadata="' +
                base +
                resource +
                '", scope="mcp"',
            },
          });
        case '/api/hub/mcp':
          return new Response(null, { status: 401 });
        default:
          assert.fail('Unexpected path ' + path);
      }
    },
  };
  return {
    calls,
    writes,
    logs,
    env,
    now: options.now,
    run: (value) => {
      mode = value;
      return run(mode, options);
    },
  };
}

test('wait needs two consecutive matches and rechecks main before returning', async () => {
  const app = mock(
    (path, time) => path === '/healthz' && time === 15_000 && health(false),
  );
  await app.run('--wait');
  assert.equal(app.now(), 45_000);
  assert.deepEqual(app.calls, [
    'main',
    '/healthz',
    '/healthz',
    '/healthz',
    '/healthz',
    'main',
  ]);
  assert.deepEqual(app.writes, []);
});

test('wait reports superseded at startup, at the minute check or at confirmation', async () => {
  for (const movedAt of [0, 60_000, 15_000]) {
    const app = mock((path, time) => {
      if (path === 'main' && time >= movedAt) return tip('2'.repeat(40));
      if (path === '/healthz' && movedAt === 60_000) return health(false);
    });
    await app.run('--wait');
    assert.equal(app.now(), movedAt);
    assert.deepEqual(app.writes, [['output', 'superseded=true\n']]);
    assert.match(app.logs.at(-1), /^::notice::/);
    assert.equal(app.calls.at(-1), 'main');
  }
});

test('wait times out after 25 minutes if the runner never changes', async () => {
  const app = mock((path) => path === '/healthz' && health(false));
  await assert.rejects(app.run('--wait'), /Timed out/);
  assert.equal(app.now(), 25 * 60_000);
  assert.equal(app.calls.filter((path) => path === '/healthz').length, 100);
  assert.equal(app.calls.filter((path) => path === 'main').length, 25);
  assert.deepEqual(app.writes, []);
});

test('wait fails closed when main is inaccessible or invalid', async () => {
  for (const response of [new Response(null, { status: 403 }), tip('short')]) {
    const app = mock(() => response);
    await assert.rejects(app.run('--wait'), /403|Invalid main/);
    assert.deepEqual(app.calls, ['main']);
    assert.deepEqual(app.writes, []);
  }
});

test('verify checks the public endpoints without GitHub credentials', async () => {
  const app = mock();
  delete app.env.GH_TOKEN;
  await app.run('--verify');
  assert.deepEqual(app.calls, [
    '/healthz',
    resource,
    issuer,
    '/mcp',
    '/api/hub/mcp',
  ]);
  assert.deepEqual(app.writes, []);
});

test('verify retries transient failures and bounds attempts', async () => {
  const app = mock((path, time) => {
    if (path !== issuer) return;
    if (!time) throw new TypeError('fetch failed');
    if (time === 2000) return new Response(null, { status: 502 });
  });
  await app.run('--verify');
  assert.equal(app.now(), 6000);
  const down = mock(() => new Response(null, { status: 503 }));
  await assert.rejects(down.run('--verify'), /503/);
  assert.equal(down.calls.length, 3);
});

test('verify rejects mismatches, redirects and broken protection without retrying', async () => {
  for (const [path, response, error] of [
    ['/healthz', health(false), /tested commit/],
    ['/healthz', new Response('not json'), SyntaxError],
    [resource, Response.redirect(base), /302/],
    [
      resource,
      Response.json({ resource: base + '/mcp', authorization_servers: [] }),
      /authorization server/,
    ],
    [
      issuer,
      Response.json({ ...oauth, token_endpoint: base }),
      /token_endpoint/,
    ],
    [
      issuer,
      Response.json({ ...oauth, code_challenge_methods_supported: [] }),
      /PKCE/,
    ],
    ['/mcp', new Response(null, { status: 401 }), /challenge/],
    ['/mcp', new Response(null), /200/],
    ['/api/hub/mcp', new Response(null), /200/],
  ]) {
    const app = mock((p) => path === p && response);
    await assert.rejects(app.run('--verify'), error);
    assert.equal(app.now(), 0);
  }
});

test('certificate failures are not transient', async () => {
  const app = mock(() => {
    throw new TypeError('fetch failed', {
      cause: { code: 'CERT_HAS_EXPIRED' },
    });
  });
  await assert.rejects(app.run('--verify'), /fetch failed/);
  assert.equal(app.calls.length, 1);
});

test('invalid inputs never trigger network calls', async () => {
  for (const bad of [
    { MAYPLANE_PUBLIC_URL: 'http://example.org' },
    { GITHUB_SHA: 'abc' },
    { GH_TOKEN: '' },
    { GITHUB_REPOSITORY: 'x/../../y' },
    { GITHUB_OUTPUT: '' },
  ]) {
    const app = mock();
    Object.assign(app.env, bad);
    await assert.rejects(app.run('--wait'));
    assert.deepEqual(app.calls, []);
  }
});

test('wait requires installer completion for this attempt and rejects rollback', async () => {
  const app = mock(
    (path, time) => path === '/healthz' && time < 30_000 && health(true, null),
  );
  await app.run('--wait');
  assert.equal(app.now(), 45_000);
  const rollback = mock(
    (path) => path === '/healthz' && health(false, 'failure'),
  );
  await assert.rejects(rollback.run('--wait'), /Production installer failed/);
  assert.equal(rollback.now(), 0);
});
