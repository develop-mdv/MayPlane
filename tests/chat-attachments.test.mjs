import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { chatFileSize, clipboardFiles } from '../lib/chat-attachments.mjs';
import { createApp } from '../runner/server.mjs';
import { initializeOwner } from '../runner/owner-auth.mjs';
import { openStore } from '../runner/store.mjs';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRSEAAAAASUVORK5CYII=',
  'base64',
);

test('clipboard files work with and without a populated FileList', () => {
  const file = new File([png], 'image.png', { type: 'image/png' });
  assert.deepEqual(clipboardFiles({ files: [file] }), [file]);
  assert.deepEqual(clipboardFiles({
    files: [],
    items: [{ kind: 'string' }, { kind: 'file', getAsFile: () => file }],
  }), [file]);
});

for (const provider of ['codex', 'claude', 'opencode']) {
  test(`multipart attachments reach ${provider} and remain downloadable from chat history`, { timeout: 10000 }, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mayplane-attachment-test-'));
    const store = openStore(dir, randomBytes(32));
    const machineId = randomUUID();
    const token = randomUUID();
    const ownerAuth = provider === 'codex';
    const password = 'isolated attachment test password';
    const origins = [];
    if (ownerAuth) await initializeOwner(store.db, { username: 'fixture', password });
    const turn = Promise.withResolvers();
    store.save('servers', { id: machineId, transport: 'local', platform: process.platform }, {});
    const { server, hub } = createApp({
      store,
      token,
      ownerAuth,
      origins,
      engine: {},
      hubOptions: {
        resolveHome: async () => dir,
        openProcess: async (_, { operation }) => {
          const input = new PassThrough();
          const stdout = new PassThrough();
          const stderr = new PassThrough();
          const events = new EventEmitter();
          const emit = (obj) => stdout.write(JSON.stringify(obj) + '\n');
          const responses = {
            initialize: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: provider === 'claude' } } },
            'account/read': { account: { type: 'chatgpt' } },
            'thread/start': { thread: { id: 'thread' } },
            'session/new': { sessionId: 'session' },
            'turn/start': { turn: { id: 'turn' } },
            'turn/interrupt': {},
            'session/prompt': { stopReason: 'end_turn' },
          };
          input.on('data', (payload) => {
            const { id, method, params } = JSON.parse(payload.toString());
            if (method === 'turn/start' || method === 'session/prompt') turn.resolve(params.input || params.prompt);
            if (responses[method]) emit({ id, result: responses[method] });
          });
          if (operation !== 'agent') {
            setImmediate(() => {
              stdout.write(operation === 'auth-status' ? '{"loggedIn":true}' : '1.0.0');
              events.emit('close', 0);
            });
          }
          return { input, stdout, stderr, events, close() {} };
        },
      },
    });
    t.after(async () => {
      hub.close();
      await new Promise((resolve) => server.close(resolve));
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    origins.push(origin);
    const base = origin + '/api/hub';
    let credentials = { Authorization: `Bearer ${token}` };
    if (ownerAuth) {
      const login = await fetch(origin + '/api/auth/login', {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'fixture', password }),
      });
      assert.equal(login.status, 200);
      credentials = {
        Cookie: login.headers.get('set-cookie').split(';')[0],
        'X-MayPlane-CSRF': (await login.json()).csrf,
      };
    }
    const request = (path, method = 'GET', body, headers = {}) => fetch(base + path, {
      method,
      headers: {
        Origin: origin,
        ...credentials,
        ...(typeof body === 'string' ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      ...(method !== 'GET' && body !== undefined ? { body } : {}),
    });
    const session = await (await request('/sessions', 'POST', JSON.stringify({ provider, machineId }))).json();
    const route = '/sessions/' + session.id;
    const form = new FormData();
    form.set('message', JSON.stringify({ message: '' }));
    form.append('files', new Blob([png], { type: 'image/png' }), 'Снимок.png');
    const binary = Buffer.alloc(140000, 0x81);
    form.append('files', new Blob([binary], { type: 'text/html' }), 'данные.bin');
    if (ownerAuth) {
      assert.equal((await request(route + '/message', 'POST', form, { 'X-MayPlane-CSRF': '' })).status, 403);
      assert.equal((await request('/sessions', 'POST', form)).status, 415);
    }
    const response = await request(route + '/message', 'POST', form);
    assert.equal(response.status, 202, await response.text());
    const [prompt, image] = await turn.promise;
    const files = JSON.parse(prompt.text.split('\n')[1].split(': ').at(-1));
    assert.deepEqual(files.map(({ name }) => name), ['Снимок.png', 'данные.bin']);
    assert.deepEqual(readFileSync(files[0].path), png);
    assert.deepEqual(readFileSync(files[1].path), binary);
    assert.deepEqual(image,
      provider === 'codex' ? { type: 'localImage', path: files[0].path }
        : provider === 'claude' ? { type: 'image', data: png.toString('base64'), mimeType: 'image/png' }
        : undefined);

    const detail = await (await request(route)).json();
    const [message] = detail.messages;
    assert.equal(message.content, '');
    assert.equal(message.attachments.length, 2);
    assert.ok(!JSON.stringify(detail).includes(png.toString('base64')));
    const imagePath = route + '/attachments/' + message.attachments[0].id;
    const preview = await request(imagePath);
    assert.equal(preview.headers.get('content-type'), 'image/png');
    assert.match(preview.headers.get('content-disposition'), /^inline/);
    assert.deepEqual(Buffer.from(await preview.arrayBuffer()), png);
    const download = await request(route + '/attachments/' + message.attachments[1].id);
    assert.equal(download.headers.get('content-type'), 'application/octet-stream');
    assert.match(download.headers.get('content-disposition'), /^attachment/);
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), binary);
    assert.equal((await fetch(base + imagePath)).status, 401);
    assert.equal((await request('/sessions/' + randomUUID() + '/attachments/' + message.attachments[0].id)).status, 404);

    if (provider === 'codex') {
      const tooLarge = new FormData();
      tooLarge.set('message', JSON.stringify({ message: '' }));
      tooLarge.append('files', new Blob([Buffer.alloc(chatFileSize + 1)]), 'too-large.bin');
      assert.equal((await request(route + '/message', 'POST', tooLarge)).status, 413);
    }
    await request(route + '/stop', 'POST', '{}');
    assert.equal((await request(route, 'DELETE', JSON.stringify({ confirm: true }))).status, 200);
    assert.equal((await request(imagePath)).status, 404);
  });
}
