import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import test from 'node:test';

const exec = promisify(execFile);
const caddy =
  process.env.MAYPLANE_TEST_CADDY ||
  '/opt/mayplane/panel/tools/caddy-2.11.8/caddy';

async function listen(t, handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

test(
  'Caddy keeps verified service routes through update, rollback and a bad fragment',
  {
    skip: process.platform !== 'linux' || !existsSync(caddy),
    timeout: 35000,
  },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'mayplane-caddy-test-'));
    const config = join(directory, 'etc');
    const routes = join(config, 'routes.d');
    const active = join(config, 'caddy.json');
    const source = join(config, 'Caddyfile');
    const unit = join(directory, 'mayplane-proxy.service');
    const hook = join(unit + '.d', 'local-ai-route.conf');
    const hookScript = join(config, 'ensure-local-ai-route.py');
    const backups = join(directory, 'backups');
    const home = join(directory, 'home');
    let proxy;
    const stop = async () => {
      if (!proxy || proxy.exitCode !== null || proxy.signalCode !== null)
        return;
      const exited = once(proxy, 'exit');
      proxy.kill('SIGTERM');
      await exited;
    };
    t.after(async () => {
      await stop();
      await rm(directory, { recursive: true, force: true });
    });
    await Promise.all([
      mkdir(routes, { recursive: true }),
      mkdir(unit + '.d'),
      mkdir(home),
    ]);
    const panel = await listen(t, (req, res) => res.end(`panel ${req.url}`));
    const provider = await listen(t, (req, res) => {
      if (req.url === '/admin') return res.end('local admin');
      res.statusCode =
        req.headers.authorization === 'Bearer test-key' ? 200 : 401;
      res.end('models');
    });
    const second = await listen(t, (req, res) => res.end(`second ${req.url}`));
    const reservation = createServer();
    reservation.listen(0, '127.0.0.1');
    await once(reservation, 'listening');
    const publicUrl = `http://127.0.0.1:${reservation.address().port}`;
    await new Promise((resolve) => reservation.close(resolve));

    let rejectRestart = false;
    let restarts = 0;
    async function restart(file) {
      await stop();
      proxy = spawn(caddy, ['run', '--config', file], {
        env: { HOME: home, PATH: process.env.PATH },
        stdio: 'ignore',
      });
      await once(proxy, 'spawn');
      for (let attempt = 0; attempt < 50; attempt++) {
        try {
          const response = await fetch(publicUrl + '/healthz');
          await response.text();
          if (response.ok) return;
        } catch {
          if (proxy.exitCode !== null) break;
        }
        await delay(50);
      }
      throw new Error('Test Caddy did not start');
    }
    const systemd = await listen(t, async (_, res) => {
      restarts++;
      if (rejectRestart) {
        rejectRestart = false;
        res.statusCode = 500;
      } else {
        try {
          await restart(active);
        } catch (error) {
          res.writeHead(500);
          return res.end(error.message);
        }
      }
      res.end();
    });

    const installer = await readFile(
      new URL('../scripts/install.sh', import.meta.url),
      'utf8',
    );
    const functions = installer.slice(
      installer.indexOf('caddyfile()'),
      installer.indexOf('if ((PRINT_CADDY))'),
    );
    // Use the installer functions with an isolated filesystem and simulated systemd.
    const harness = `
set -Eeuo pipefail
umask 077
fail() { printf '%s\\n' "$*" >&2; exit 1; }
id() { printf '999\\n'; }
getent() { printf 'mayplane-proxy:x:999:999::%s:/bin/false\\n' "$PROXY_HOME"; }
chgrp() { :; }
systemd-run() {
  while [[ "$1" = -* ]]; do
    case "$1" in
      -p) shift 2;;
      --setenv=*) export "${'${1#--setenv=}'}"; shift;;
      *) shift;;
    esac
  done
  "$@"
}
install() {
  local -a args=()
  while (($#)); do
    case "$1" in -o|-g) shift 2;; *) args+=("$1"); shift;; esac
  done
  command install "${'${args[@]}'}"
}
systemctl() {
  case "$1" in restart) command curl -fsS -X POST "$TEST_SYSTEMD";; *) :;; esac
}
curl() {
  local -a args=()
  while (($#)); do
    case "$1" in --connect-to) shift 2;; *) args+=("$1"); shift;; esac
  done
  command curl "${'${args[@]}'}"
}
${functions.replace('127.0.0.1:8788', new URL(panel).host)}
MODE=domain EMAIL='' legacy_route=0
ROUTES="$CONFIG/routes.d"
LEGACY_ROUTE_HOOK="$PROXY_UNIT.d/local-ai-route.conf"
LEGACY_ROUTE_SCRIPT="$CONFIG/ensure-local-ai-route.py"
WORK=$(mktemp -d "$TEST_ROOT/work.XXXXXXXX")
printf '# Managed by MayPlane installer\\n' > "$WORK/mayplane-proxy.service"
prepare_proxy
apply_proxy
`;
    const apply = (proxyOnly = true) =>
      exec('bash', ['-c', harness], {
        timeout: 15000,
        env: {
          ...process.env,
          TEST_ROOT: directory,
          TEST_SYSTEMD: systemd,
          CADDY: caddy,
          CONFIG: config,
          PROXY_UNIT: unit,
          PROXY_HOME: home,
          PROXY_BACKUPS: backups,
          PROXY_ONLY: proxyOnly ? '1' : '0',
          PUBLIC_URL: publicUrl,
        },
      });
    const request = (path, headers) => fetch(publicUrl + path, { headers });
    const checkLocalAi = async () => {
      assert.equal(
        await (await request('/local-ai/admin')).text(),
        'local admin',
      );
      const denied = await request('/local-ai/v1/models');
      assert.equal(denied.status, 401);
      await denied.text();
      const models = await request('/local-ai/v1/models', {
        Authorization: 'Bearer test-key',
      });
      assert.equal(models.status, 200);
      assert.equal(await models.text(), 'models');
    };

    await apply();
    assert.equal(await (await request('/')).text(), 'panel /');
    assert.equal(await (await request('/api/test')).text(), 'panel /api/test');

    const legacyRoute = `  # Local model provider route
  @local_ai path /local-ai/v1/* /local-ai/admin
  handle @local_ai {
    uri strip_prefix /local-ai
    reverse_proxy ${new URL(provider).host}
  }
`;
    await writeFile(
      source,
      `${publicUrl} {
${legacyRoute}  handle {
    reverse_proxy ${new URL(panel).host}
  }
}
`,
    );
    await writeFile(
      hook,
      '[Service]\nReadWritePaths=/etc/mayplane\nExecStartPre=+/usr/bin/python3 /etc/mayplane/ensure-local-ai-route.py\n',
    );
    await writeFile(hookScript, '# legacy startup hook');
    await apply();
    assert.equal(existsSync(hook), false);
    assert.equal(existsSync(hookScript), false);
    assert.equal(
      await readFile(join(routes, 'local-ai.caddy'), 'utf8'),
      legacyRoute.replace(/^  /gm, ''),
    );
    await checkLocalAi();

    const secondRoute = join(routes, 'second.caddy');
    await writeFile(
      secondRoute,
      `handle_path /second/* {
  reverse_proxy ${new URL(second).host}
}
`,
    );
    await apply(false);
    const checkServices = async () => {
      await checkLocalAi();
      assert.equal(
        await (await request('/second/test')).text(),
        'second /test',
      );
      assert.equal(await (await request('/')).text(), 'panel /');
      assert.equal(
        await (await request('/api/test')).text(),
        'panel /api/test',
      );
    };
    await checkServices();
    const previous = await readFile(active, 'utf8');
    const previousSource = await readFile(source, 'utf8');
    const restartCount = restarts;
    const previousArchives = new Set(await readdir(backups));
    await apply(false);
    assert.equal(restarts, restartCount);
    const archives = (await readdir(backups)).filter(
      (name) => !previousArchives.has(name),
    );
    assert.equal(archives.length, 1);
    const archive = await exec('tar', ['-tzf', join(backups, archives[0])]);
    assert.match(archive.stdout, /routes\.d\/local-ai\.caddy/);
    assert.match(archive.stdout, /routes\.d\/second\.caddy/);

    const broken = join(routes, 'broken.caddy');
    await writeFile(broken, 'handle /broken {\n  not_a_caddy_directive\n}\n');
    await assert.rejects(apply(), (error) => error.stderr.includes(broken));
    assert.equal(restarts, restartCount);
    assert.equal(await readFile(active, 'utf8'), previous);
    assert.equal(await readFile(source, 'utf8'), previousSource);
    await checkServices();

    await writeFile(
      broken,
      '@broken path_regexp broken [\nrespond @broken 200\n',
    );
    await assert.rejects(apply(), (error) => error.stderr.includes(broken));
    assert.equal(restarts, restartCount);
    assert.equal(await readFile(active, 'utf8'), previous);

    // A process restart still uses the verified JSON while the broken source is present.
    await restart(active);
    await checkServices();
    await writeFile(broken, 'respond /candidate 200\n');
    rejectRestart = true;
    await assert.rejects(apply(false), /Restored the previous proxy configuration/);
    assert.equal(await readFile(active, 'utf8'), previous);
    assert.equal(await readFile(broken, 'utf8'), 'respond /candidate 200\n');
    await checkServices();
  },
);
