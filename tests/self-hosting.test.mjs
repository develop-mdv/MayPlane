import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { tmpdir } from 'node:os';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import ssh2 from 'ssh2';
import { certificateStatus } from '../runner/tls-status.mjs';
import { withoutPanelSecrets } from '../runner/config.mjs';
import { openStore } from '../runner/store.mjs';
import { fingerprint } from '../runner/ssh.mjs';

const bash =
  process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash';
const hasBash = process.platform !== 'win32' || existsSync(bash);
test('setup cannot replace a missing database key or initialize owner credentials using a wrong key', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'mayplane-missing-key-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const data = join(directory, 'data'),
    envFile = join(directory, 'panel.env'),
    key = randomBytes(32);
  const store = openStore(data, key);
  store.save(
    'servers',
    { id: 'existing', name: 'Existing machine' },
    { password: 'encrypted existing secret' },
  );
  store.close();
  const args = [
    fileURLToPath(new URL('../runner/setup.mjs', import.meta.url)),
    '--password-stdin',
  ];
  const env = {
    ...withoutPanelSecrets(),
    MAYPLANE_ENV_FILE: envFile,
    MAYPLANE_DATA_DIR: data,
  };
  const absent = spawnSync(process.execPath, args, {
    env,
    input: 'setup test passphrase 12345\n',
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.notEqual(absent.status, 0);
  assert.match(absent.stderr, /Restore the original MAYPLANE_ENCRYPTION_KEY/);
  assert.equal(existsSync(envFile), false);
  const wrong = spawnSync(process.execPath, args, {
    env: { ...env, MAYPLANE_ENCRYPTION_KEY: randomBytes(32).toString('hex') },
    input: 'setup test passphrase 12345\n',
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.notEqual(wrong.status, 0);
  assert.match(wrong.stderr, /Ключ шифрования не подходит/);
  assert.equal(existsSync(envFile), false);
  const reopened = openStore(data, key);
  assert.equal(
    reopened.get('servers', 'existing').secret.password,
    'encrypted existing secret',
  );
  assert.equal(
    reopened.db
      .prepare("SELECT name FROM sqlite_master WHERE name='owner_credentials'")
      .get(),
    undefined,
  );
  reopened.close();
});
test('CI setup refuses to initialize owner credentials and never prints a password', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'mayplane-ci-setup-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const envFile = join(directory, 'panel.env');
  await writeFile(
    envFile,
    `MAYPLANE_ENCRYPTION_KEY=${randomBytes(32).toString('hex')}\nMAYPLANE_DATA_DIR=${directory}\n`,
  );
  const setup = (...args) =>
    spawnSync(
      process.execPath,
      [fileURLToPath(new URL('../runner/setup.mjs', import.meta.url)), ...args],
      {
        env: { ...withoutPanelSecrets(), MAYPLANE_ENV_FILE: envFile },
        encoding: 'utf8',
        timeout: 10000,
      },
    );

  const missing = setup('--require-existing-owner');
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /existing MayPlane owner account/);
  assert.equal(missing.stdout, '');
  const initialized = setup();
  assert.equal(initialized.status, 0, initialized.stderr);
  assert.match(initialized.stdout, /Password:/);
  const existing = setup('--require-existing-owner');
  assert.equal(existing.status, 0, existing.stderr);
  assert.doesNotMatch(existing.stdout, /Password:/);
});
const install = (...args) =>
  execFileSync(bash, ['scripts/install.sh', ...args], {
    encoding: 'utf8',
    timeout: 10000,
  });
test('installer previews the selected version without contacting GitHub', { skip: !hasBash }, () => {
  const planVersion = (...args) =>
    JSON.parse(install('--mode', 'local', '--plan', ...args)).version;

  assert.equal(planVersion(), 'latest');
  assert.equal(planVersion('--version', 'latest'), 'latest');
  assert.equal(planVersion('--version', 'v0.2.0'), 'v0.2.0');
  assert.equal(planVersion('--version', 'main'), 'main');
  assert.equal(planVersion('--update'), 'saved');
  assert.equal(planVersion('--update', '--version', 'v0.2.0'), 'v0.2.0');
});
test(
  'installer keeps the selected release separate from OS VERSION and repairs v0.2.2 settings',
  { skip: !hasBash },
  async (t) => {
    const cwd = await mkdtemp(join(tmpdir(), 'mayplane-release-'));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const distro = '26.04 LTS (Resolute Raccoon)';
    await writeFile(join(cwd, 'os-release'), `ID=ubuntu\nVERSION="${distro}"\n`);
    const script = await readFile(new URL('../scripts/install.sh', import.meta.url), 'utf8');
    // Run just the real option parser and version helpers, never the installation.
    const options = script.match(/^[\s\S]*?\nwhile \(\(\$#\)\); do\n[\s\S]*?\ndone\n/);
    assert.ok(options);
    const harness = `${options[0]}
os_version=$(read_os_version ./os-release)
select_install_version "$os_version" ./mayplane.env
printf '%s' "$VERSION"`;
    const select = (...args) =>
      execFileSync(bash, ['-c', harness, 'installer-test', ...args], {
        cwd,
        encoding: 'utf8',
        stdio: 'pipe',
        timeout: 5000,
      });
    const save = (version) =>
      writeFile(join(cwd, 'mayplane.env'), `MAYPLANE_INSTALL_VERSION=${version}\n`);
    assert.equal(select(), 'latest');
    assert.equal(select('--version', 'v0.3.0'), 'v0.3.0');
    await save('v0.2.2');
    assert.equal(select('--update'), 'v0.2.2');
    assert.equal(select('--update', '--version', 'latest'), 'latest');
    await save('main');
    assert.equal(select('--update'), 'main');
    await save(distro);
    assert.equal(select('--update'), 'latest');
    assert.equal(select('--update', '--revision', 'a'.repeat(40)), 'main');
    assert.equal(select('--update', '--version', 'v0.3.0'), 'v0.3.0');
    await save('unrecognized');
    assert.throws(() => select('--update'), {
      status: 1,
      stderr: /^MayPlane: Invalid saved installation version/,
    });
    assert.equal(select('--update', '--version', 'latest'), 'latest');
  },
);
test(
  'installer plans are read-only, loopback-bound, with automatic TLS only for public modes',
  { skip: !hasBash },
  () => {
    execFileSync(bash, ['-n', 'scripts/install.sh']);
    for (const [mode, address, url, tls] of [
      ['local', '', 'http://127.0.0.1:8788', false],
      ['ip', '192.0.2.24', 'https://192.0.2.24', true],
      ['ip', '2001:db8::24', 'https://[2001:db8::24]', true],
      ['domain', 'panel.example.com', 'https://panel.example.com', true],
    ]) {
      const plan = JSON.parse(
        install(
          '--mode',
          mode,
          ...(address ? ['--address', address] : []),
          '--plan',
        ),
      );
      assert.equal(plan.mode, mode);
      assert.equal(plan.url, url);
      assert.equal(plan.automaticTls, tls);
      assert.equal(plan.bind, '127.0.0.1');
    }
    const ip = install(
      '--mode',
      'ip',
      '--address',
      '192.0.2.24',
      '--print-caddy',
    );
    assert.match(ip, /default_sni 192\.0\.2\.24/);
    assert.match(ip, /issuer acme/);
    assert.match(ip, /profile shortlived/);
    assert.match(ip, /https:\/\/acme-v02\.api\.letsencrypt\.org\/directory/);
    assert.doesNotMatch(ip, /internal|insecure/);
    const domain = install(
      '--mode',
      'domain',
      '--address',
      'panel.example.com',
      '--email',
      'owner@example.com',
      '--print-caddy',
    );
    assert.match(domain, /https:\/\/panel\.example\.com/);
    assert.match(domain, /email owner@example\.com/);
    assert.match(domain, /route \{\n\s+import "\/etc\/mayplane\/routes\.d\/\*\.caddy"\n\s+handle \{/);
    assert.match(domain, /reverse_proxy 127\.0\.0\.1:8788/);
    assert.match(domain, /^import "\/etc\/mayplane\/service-pages\.d\/\*\.caddy"$/m);
    assert.doesNotMatch(domain, /shortlived|tls internal/);
    assert.equal(install('--mode', 'local', '--print-caddy'), '');
  },
);
test(
  'installer rejects command/config injection before its read-only preview',
  { skip: !hasBash },
  () => {
    for (const args of [
      ['--mode', 'bad'],
      ['--mode', 'ip', '--address', '1.2.3.4;id'],
      ['--mode', 'domain', '--address', 'example.com\n{tls internal}'],
      ['--username', 'a b'],
      ['--mode', 'domain', '--address', 'https://example.com'],
      ['--update', '--revision', 'main'],
      ['--update', '--revision', 'a'.repeat(39)],
      ['--revision', 'a'.repeat(40)],
      ['--version'],
      ['--version', '--help'],
      ['--version', 'refs/heads/main'],
      ['--version', 'v0.2.0;id'],
      ['--update', '--revision', 'a'.repeat(40), '--version', 'main'],
      ['--apply-proxy', '--version', 'main'],
      ['--email', 'evil@example.com\nadmin off'],
    ]) {
      const result = spawnSync(
        bash,
        ['scripts/install.sh', ...args, '--plan'],
        { encoding: 'utf8', timeout: 10000 },
      );
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /MayPlane:/);
    }
  },
);

test('installer uses the detected public IP when no address is supplied', {
  skip: process.platform === 'win32',
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'mayplane-ip-detection-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'curl'), '#!/bin/sh\nprintf "2606:4700::1111\\n"\n', {
    mode: 0o700,
  });
  const args = ['scripts/install.sh', '--mode', 'ip', '--plan'];
  const env = { ...process.env, PATH: directory + delimiter + process.env.PATH };
  const plan = JSON.parse(execFileSync(bash, args, { env, encoding: 'utf8' }));
  assert.equal(plan.url, 'https://[2606:4700::1111]');
  const override = JSON.parse(execFileSync(bash, [...args, '--address', '192.0.2.24'], {
    env, encoding: 'utf8',
  }));
  assert.equal(override.url, 'https://192.0.2.24');
});

test('installer SSH registration pins the host key and preserves the existing record', async (t) => {
  const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ type: 'pkcs1', format: 'pem' });
  const publicKey = ssh2.utils.parseKey(privateKey).getPublicSSH();
  const ssh = new ssh2.Server({ hostKeys: [privateKey] }, (client) => {
    client.on('error', () => {});
    client.on('authentication', (ctx) => {
      if (ctx.username === 'mayplane' && ctx.method === 'publickey' &&
          ctx.key.data.equals(publicKey) &&
          (!ctx.signature || ssh2.utils.parseKey(privateKey).verify(ctx.blob, ctx.signature, ctx.hashAlgo))) {
        ctx.accept();
      } else {
        ctx.reject();
      }
    });
    client.on('ready', () => client.on('session', (accept) => {
      accept().on('exec', (accept) => {
        const channel = accept();
        channel.write('CORES:4\nDOCKER:yes\n');
        channel.exit(0);
        channel.end();
      });
    }));
  });
  await new Promise((resolve) => ssh.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => ssh.close(resolve)));
  const directory = await mkdtemp(join(tmpdir(), 'mayplane-register-ssh-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const key = randomBytes(32);
  const port = ssh.address().port;
  const pin = await fingerprint({ host: '127.0.0.1', port, username: 'mayplane' });
  const register = (hostKey) => new Promise((resolve, reject) => {
    const child = execFile(process.execPath, ['runner/register-host-ssh.mjs', String(port), hostKey], {
      timeout: 20000,
      env: {
        ...withoutPanelSecrets(),
        MAYPLANE_ENV_FILE: join(directory, 'missing.env'),
        MAYPLANE_DATA_DIR: directory,
        MAYPLANE_ENCRYPTION_KEY: key.toString('hex'),
      },
    }, (error) => error ? reject(error) : resolve());
    child.stdin.end(privateKey);
  });
  await assert.rejects(register(`SHA256:${'A'.repeat(43)}`), /verification/i);
  await register(pin);
  const store = openStore(directory, key);
  try {
    const [machine] = store.list('servers');
    assert.equal(machine.username, 'mayplane');
    assert.equal(machine.fingerprint, pin);
    assert.equal(machine.secret, undefined);
    assert.equal(store.get('servers', machine.id).secret.privateKey, privateKey);
    await register(pin);
    assert.deepEqual(store.list('servers'), [machine]);
  } finally {
    store.close();
  }
});

function probe({
  managed = true,
  url = 'https://panel.example.com',
  expiry = Date.now() + 5 * 86400000,
  error = false,
  timeout = false,
} = {}) {
  let options,
    destroyed = false;
  const promise = certificateStatus(url, {
    managed,
    connect(value) {
      options = value;
      const socket = new EventEmitter();
      socket.destroy = () => {
        destroyed = true;
      };
      socket.setTimeout = (_ms, callback) => {
        if (timeout) setImmediate(() => callback());
      };
      socket.getPeerCertificate = () => ({
        valid_to: new Date(expiry).toUTCString(),
        issuer: { CN: 'Test issuer' },
      });
      if (!timeout)
        setImmediate(() =>
          socket.emit(
            error ? 'error' : 'secureConnect',
            new Error('test failure'),
          ),
        );
      return socket;
    },
  });
  return {
    promise,
    get options() {
      return options;
    },
    get destroyed() {
      return destroyed;
    },
  };
}
test('TLS status validates the requested hostname even when connecting to the local Caddy', async () => {
  const p = probe(),
    status = await p.promise;
  assert.equal(status.state, 'valid');
  assert.equal(status.managed, true);
  assert.equal(p.options.host, '127.0.0.1');
  assert.equal(p.options.servername, 'panel.example.com');
  assert.equal(p.options.rejectUnauthorized, true);
  assert.ok(p.destroyed);
  assert.ok(
    p.options.checkServerIdentity('127.0.0.1', {
      subjectaltname: 'DNS:wrong.example.com',
    }),
  );
  assert.equal(
    p.options.checkServerIdentity('127.0.0.1', {
      subjectaltname: 'DNS:panel.example.com',
    }),
    undefined,
  );
  const ip = probe({ url: 'https://192.0.2.24' });
  await ip.promise;
  assert.equal(ip.options.servername, undefined);
  assert.equal(
    ip.options.checkServerIdentity('127.0.0.1', {
      subjectaltname: 'IP Address:192.0.2.24',
    }),
    undefined,
  );
  assert.ok(
    ip.options.checkServerIdentity('127.0.0.1', {
      subjectaltname: 'IP Address:127.0.0.1',
    }),
  );
});
test('TLS status distinguishes local access, near expiry, failed validation and unresponsive proxies', async () => {
  assert.deepEqual(await certificateStatus('http://127.0.0.1:8788'), {
    enabled: false,
    managed: false,
    state: 'local',
  });
  assert.equal(
    (await probe({ expiry: Date.now() + 3600000 }).promise).state,
    'expiring',
  );
  for (const options of [{ error: true }, { timeout: true }]) {
    const p = probe(options);
    assert.equal((await p.promise).state, 'unavailable');
    assert.ok(p.destroyed);
  }
  const external = probe({
    managed: false,
    url: 'https://external.example.com:8443',
  });
  await external.promise;
  assert.equal(external.options.host, 'external.example.com');
  assert.equal(external.options.port, 8443);
});
