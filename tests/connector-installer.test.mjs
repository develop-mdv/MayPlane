import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { get } from 'node:https';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { connectorInstallCommand } from '../lib/machine-connection.mjs';
import { createApp } from '../runner/server.mjs';
import { openStore } from '../runner/store.mjs';

const code = 'x'.repeat(32);
const pin = Buffer.alloc(32, 1).toString('base64');

test('install commands keep the ticket out of the download URL and pin LAN downloads', () => {
  const endpoint = 'wss://192.168.1.20:8790/api/connector';
  const windows = connectorInstallCommand({
    platform: 'windows',
    endpoint,
    pin,
    code,
  });
  const unix = connectorInstallCommand({
    platform: 'macos',
    endpoint,
    pin,
    code,
  });
  assert.ok(
    windows.includes("'https://192.168.1.20:8790/api/connector/install.ps1'"),
  );
  assert.ok(
    unix.includes("'https://192.168.1.20:8790/api/connector/install.sh'"),
  );
  for (const command of [windows, unix]) {
    assert.ok(command.includes(`--pinnedpubkey 'sha256//${pin}'`));
    assert.ok(
      command.includes(`MAYPLANE_PAIR_CODE='${code}'`) ||
        command.includes(`MAYPLANE_PAIR_CODE = '${code}'`),
    );
    assert.doesNotMatch(command, new RegExp(`https://[^ ']*${code}`));
  }
  const hosted = connectorInstallCommand({
    platform: 'linux',
    endpoint: 'https://panel.example.com',
    code,
  });
  assert.doesNotMatch(hosted, /--insecure|--pinnedpubkey/);
  assert.throws(() =>
    connectorInstallCommand({
      platform: 'windows',
      endpoint,
      code: "'; echo injected",
    }),
  );
});

function httpsGet(url, options = {}) {
  return new Promise((resolve, reject) => {
    get(url, options, async (response) => {
      try {
        const parts = [];
        for await (const part of response) parts.push(part);
        resolve({
          status: response.statusCode,
          body: Buffer.concat(parts).toString('utf8'),
        });
      } catch (error) {
        reject(error);
      }
    }).on('error', reject);
  });
}

test(
  'LAN enrollment authenticates configuration, serves a minimal trusted package and allows connector pairing',
  { timeout: 30000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'mayplane-connector-installer-'));
    const store = openStore(join(root, 'panel'), Buffer.alloc(32, 2));
    const owner = 'local-test-owner';
    const app = createApp({
      store,
      token: owner,
      connectorLanOptions: { port: 0 },
    });
    const followers = [];
    t.after(async () => {
      for (const child of followers) child.kill();
      await app.connectorLan.close();
      app.hub.close();
      if (app.server.listening)
        await new Promise((resolve) => app.server.close(resolve));
      store.close();
      await rm(root, { force: true, recursive: true, maxRetries: 5 });
    });
    await new Promise((resolve, reject) => {
      app.server.once('error', reject);
      app.server.listen(0, '127.0.0.1', resolve);
    });
    const panel = `http://127.0.0.1:${app.server.address().port}`;
    const headers = {
      Authorization: `Bearer ${owner}`,
      'Content-Type': 'application/json',
    };
    const configure = (body) =>
      fetch(`${panel}/api/hub/connector-lan`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });
    assert.equal((await fetch(`${panel}/api/hub/connector-lan`)).status, 401);
    assert.equal((await configure({ address: '0.0.0.0' })).status, 400);
    const publicInstaller = await fetch(`${panel}/api/connector/install.sh`);
    assert.equal(publicInstaller.status, 200);
    const installScript = await publicInstaller.text();
    const encoded = installScript.match(
      /printf '%s' '([A-Za-z0-9+/=]+)' \| base64/,
    )?.[1];
    const packageData = JSON.parse(
      Buffer.from(encoded, 'base64')
        .toString('utf8')
        .split('\n')[0]
        .slice('const packageData = '.length, -1),
    );
    const files = JSON.parse(
      gunzipSync(Buffer.from(packageData.files, 'base64')),
    );
    assert.equal(packageData.ca, '');
    assert.ok(files['runner/connector.mjs']);
    assert.deepEqual(
      Object.keys(JSON.parse(files['package.json']).dependencies).sort(),
      ['@lydell/node-pty', 'ws'],
    );
    assert.ok(
      Object.keys(files).every(
        (file) => !/server\.mjs|store\.mjs|\.env|\.git/.test(file),
      ),
    );
    const packageDir = join(root, 'release');
    for (const [file, contents] of Object.entries(files)) {
      const target = join(packageDir, file);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, contents);
    }
    await symlink(
      resolve('node_modules'),
      join(packageDir, 'node_modules'),
      'junction',
    );
    const cli = join(packageDir, 'runner', 'connector.mjs');

    const [adapter] = app.connectorLan.state().addresses;
    if (!adapter)
      return t.diagnostic('Нет частного IPv4-адреса для проверки LAN');
    const response = await configure({ address: adapter.address });
    const state = await response.json();
    assert.equal(response.status, 200, JSON.stringify(state));
    const lan = new URL(state.active.url);
    lan.protocol = 'https:';
    const cert = store.get('settings', 'connector-lan').secret.cert;
    const scriptUrl = new URL('/api/connector/install.ps1', lan);
    await assert.rejects(httpsGet(scriptUrl), /self.signed/i);
    const result = await httpsGet(scriptUrl, { ca: cert });
    assert.equal(result.status, 200);
    const payload = result.body.match(
      /FromBase64String\('([A-Za-z0-9+/=]+)'\)/,
    )?.[1];
    assert.ok(
      Buffer.from(payload, 'base64')
        .toString('utf8')
        .includes(JSON.stringify(cert)),
    );
    assert.equal(
      (await httpsGet(new URL('/api/hub', lan), { ca: cert })).status,
      404,
    );

    const profile = join(root, 'profile');
    await mkdir(profile);
    const caFile = join(root, 'ca.pem');
    await writeFile(caFile, cert);
    const setupArgs = [
      cli,
      '--setup',
      '--data-dir',
      profile,
      '--url',
      state.active.url,
      '--ca-file',
      caFile,
    ];
    const rejected = spawn(process.execPath, setupArgs, {
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    followers.push(rejected);
    rejected.stdin.end(code);
    assert.equal((await once(rejected, 'close'))[0], 1);
    const ticket = app.hub.connectors.pair('Установленный ПК');
    const child = spawn(process.execPath, setupArgs);
    followers.push(child);
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (data) => {
      stderr += data;
    });
    child.stdin.end(ticket.code);
    assert.equal((await once(child, 'close'))[0], 0, stderr);
    const config = JSON.parse(
      await readFile(join(profile, 'connection.json'), 'utf8'),
    );
    assert.equal(config.url, state.active.url);
    assert.equal(config.ca, cert);
    assert.equal(config.managed, true);
    assert.notEqual(config.token, ticket.code);
    const paired = app.hub.connectors.pairStatus(ticket.pairingId);
    assert.equal(paired.status, 'paired');

    await app.connectorLan.close();
    await app.connectorLan.restore();
    assert.equal(app.connectorLan.state().active.pin, state.active.pin);
    app.connectorLan.disable();
    assert.equal(app.connectorLan.state().active, null);
  },
);
