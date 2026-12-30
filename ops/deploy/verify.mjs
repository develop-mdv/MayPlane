import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const resource = '/.well-known/oauth-protected-resource/mcp';
const issuer = '/.well-known/oauth-authorization-server';
const poll = 15_000;
const maxWait = 25 * 60_000;

class TransientFailure extends Error {}

export async function run(
  mode,
  {
    env = process.env,
    request = fetch,
    sleep = delay,
    now = Date.now,
    append = appendFileSync,
    log = console.log,
  } = {},
) {
  assert(mode === '--wait' || mode === '--verify', 'Use --wait or --verify');
  const { MAYPLANE_PUBLIC_URL: base, GITHUB_SHA: sha } = env;
  assert(
    base && new URL(base).origin === base && base.startsWith('https://'),
    'Expected a public HTTPS origin',
  );
  assert(/^[a-f0-9]{40}$/.test(sha), 'Expected a full GITHUB_SHA');
  const attempt = `${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}`;
  if (mode === '--wait')
    assert(
      /^\d{1,20}-\d{1,10}$/.test(attempt),
      'Expected a workflow run and attempt',
    );
  const deadline = mode === '--wait' ? now() + maxWait : Infinity;

  async function check(path, status = 200, method = 'GET') {
    // The GitHub token must never reach the panel or follow a redirect.
    const github = path === 'main';
    const url = github
      ? 'https://api.github.com/repos/' +
        env.GITHUB_REPOSITORY +
        '/git/ref/heads/main'
      : base + path;
    const headers = github
      ? {
          Accept: 'application/vnd.github+json',
          Authorization: 'Bearer ' + env.GH_TOKEN,
        }
      : { Accept: 'application/json, text/event-stream' };
    if (path === '/healthz') headers['X-MayPlane-Expected-Revision'] = sha;
    if (path === '/healthz' && mode === '--wait')
      headers['X-MayPlane-Expected-Deployment'] = attempt;
    const timeout = Math.min(15_000, deadline - now());
    assert(timeout > 0, 'Timed out waiting for the tested revision');
    try {
      const res = await request(url, {
        method,
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeout),
      });
      const failure = method + ' ' + path + ' returned ' + res.status;
      if (res.status !== status) {
        await res.body?.cancel();
        if (res.status >= 500 && res.status <= 599)
          throw new TransientFailure(failure);
        throw new Error(failure);
      }
      if (status === 401) {
        await res.body?.cancel();
        return res.headers.get('www-authenticate');
      }
      const data = await res.json();
      if (path === '/healthz' && mode === '--wait') {
        const result = res.headers.get('x-mayplane-deployment-result');
        if (result === 'failure')
          throw new Error(
            'Production installer failed. Check mayplane-deploy-poll.service on the host.',
          );
        if (result !== 'success') return false;
      }
      if (path === '/healthz')
        return (
          data?.ok === true &&
          res.headers.get('x-mayplane-revision-match') === 'true'
        );
      return data;
    } catch (error) {
      const code = error.cause?.code ?? error.code;
      if (
        error.name === 'TimeoutError' ||
        (!code &&
          error instanceof TypeError &&
          error.message === 'fetch failed') ||
        /^(EAI_AGAIN|ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|UND_ERR_(SOCKET|CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT))$/.test(
          code,
        )
      )
        throw new TransientFailure('Network error requesting ' + path);
      throw error;
    }
  }

  if (mode === '--wait') {
    const {
      GH_TOKEN: token,
      GITHUB_REPOSITORY: repo,
      GITHUB_OUTPUT: output,
    } = env;
    assert(
      token && /^[\w-]+\/[\w-][\w.-]*$/.test(repo) && output,
      'Expected GH_TOKEN, GITHUB_REPOSITORY and GITHUB_OUTPUT',
    );
    async function superseded() {
      const tip = (await check('main'))?.object?.sha;
      assert(
        typeof tip === 'string' && /^[a-f0-9]{40}$/.test(tip),
        'Invalid main branch response',
      );
      if (tip === sha) return false;
      append(output, 'superseded=true\n');
      log('::notice::Skipping ' + sha + ' because main has moved to ' + tip);
      return true;
    }

    let matches = 0,
      nextTip = 0;
    while (now() < deadline) {
      try {
        if (now() >= nextTip) {
          if (await superseded()) return;
          nextTip = now() + 60_000;
        }
        matches = (await check('/healthz')) ? matches + 1 : 0;
        if (matches === 2) {
          if (await superseded()) return;
          log('Installer succeeded and running revision confirmed twice', sha);
          return;
        }
      } catch (error) {
        if (!(error instanceof TransientFailure)) throw error;
        log(error.message);
        matches = 0;
      }
      await sleep(Math.min(poll, Math.max(0, deadline - now())));
    }
    throw new Error('Timed out waiting for the tested revision');
  }

  for (let attempt = 1; ; attempt++) {
    try {
      assert(
        await check('/healthz'),
        'The running panel must match the tested commit',
      );
      const info = await check(resource);
      assert(info?.resource === base + '/mcp', 'Wrong protected resource');
      assert.deepEqual(
        info.authorization_servers,
        [base],
        'Wrong authorization server',
      );
      const oauth = await check(issuer);
      assert(oauth?.issuer === base, 'Wrong issuer');
      for (const [field, path] of Object.entries({
        registration_endpoint: '/oauth/register',
        authorization_endpoint: '/oauth/authorize',
        token_endpoint: '/oauth/token',
      }))
        assert(oauth[field] === base + path, 'Wrong ' + field);
      assert(
        Array.isArray(oauth.code_challenge_methods_supported) &&
          oauth.code_challenge_methods_supported.includes('S256'),
        'Missing PKCE S256',
      );
      const challenge = await check('/mcp', 401, 'POST');
      assert(
        challenge?.startsWith('Bearer ') &&
          challenge.includes('resource_metadata="' + base + resource + '"'),
        'Invalid MCP challenge',
      );
      await check('/api/hub/mcp', 401);
      log('Verified running revision, OAuth and protected endpoints', sha);
      return;
    } catch (error) {
      if (!(error instanceof TransientFailure) || attempt === 3) throw error;
      log(error.message);
      await sleep(attempt * 2000);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await run(process.argv.length === 3 ? process.argv[2] : undefined);
