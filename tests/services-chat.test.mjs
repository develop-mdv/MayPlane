import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { setTimeout as pause } from 'node:timers/promises';
import { createHub } from '../runner/hub.mjs';
import { openStore } from '../runner/store.mjs';
import { serviceHasChat } from '../lib/service-workspace.mjs';
import { serviceFieldContext, unwrapServiceFieldContext } from '../lib/service-field-context.mjs';
import {
  hasServiceCustomizationChanges,
  serviceFieldLink,
  serviceMetricKey,
  unwrapServiceCustomizationInput,
} from '../lib/service-customization.mjs';
import {
  chatCommandQuery,
  serviceChatCommand,
  serviceChatDefaultRequest,
  serviceChatInput,
  serviceChatRequest,
  splitServiceChatCommand,
  visibleServiceChatInput,
} from '../lib/service-chat.mjs';

const web = { type: 'compose', stack: 'intranet', component: 'web' };
const api = { type: 'compose', stack: 'intranet', component: 'api' };
const omega = { type: 'systemd', unit: 'omega-server.service' };
const tracker = { type: 'compose', stack: 'tasks', component: 'app' };
const repo = 'https://github.com/example/intranet';
const format = (services) =>
  'Подготовил карточки.\n\n```mayplane-services\n' +
  JSON.stringify({ services }) +
  '\n```';
const formatCustomization = (patch) =>
  'Предлагаю такую карточку.\n\n```mayplane-service-config\n' +
  JSON.stringify(patch) +
  '\n```';

function fakeAgent(reply, messages, factoryState) {
  const stdout = new PassThrough(),
    stderr = new PassThrough();
  const events = new EventEmitter();
  const emit = (message) => {
    if (!closed) stdout.write(JSON.stringify(message) + '\n');
  };
  const id = 'native-chat';
  let closed = false;
  const input = new Writable({
    write(bytes, _encoding, next) {
      const message = JSON.parse(bytes.toString());
      messages.push(message);
      queueMicrotask(async () => {
        const respond = (result) => emit({ id: message.id, result });
        if (message.method === 'initialize')
          respond({
            protocolVersion: 1,
            agentCapabilities: { loadSession: true },
          });
        if (message.method === 'account/read')
          respond({ requiresOpenaiAuth: false });
        if (['thread/start', 'thread/resume'].includes(message.method))
          respond({ thread: { id } });
        if (['session/new', 'session/load'].includes(message.method))
          respond({ sessionId: id });
        if (message.method === 'turn/interrupt') respond({});
        if (message.method === 'turn/start') {
          const turnId = 'turn-' + ++factoryState.turns;
          const text = await reply();
          respond({ turn: { id: turnId } });
          emit({
            method: 'turn/started',
            params: { threadId: id, turn: { id: turnId } },
          });
          emit({
            method: 'item/completed',
            params: {
              threadId: id,
              turnId,
              item: { id: turnId + '-answer', type: 'agentMessage', text },
            },
          });
          emit({
            method: 'turn/completed',
            params: { threadId: id, turn: { id: turnId, status: 'completed' } },
          });
        }
        if (message.method === 'session/prompt') {
          const text = await reply();
          for (const content of [text.slice(0, 20), text.slice(20)]) {
            emit({
              method: 'session/update',
              params: {
                sessionId: id,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: content },
                },
              },
            });
          }
          respond({ stopReason: 'end_turn' });
        }
      });
      next();
    },
  });
  return {
    input,
    stdout,
    stderr,
    events,
    close() {
      closed = true;
      events.emit('close');
    },
  };
}

function fixture(t, provider = 'opencode', openAgent) {
  const directory = mkdtempSync(join(tmpdir(), 'mayplane-service-chat-'));
  const store = openStore(directory, randomBytes(32));
  const machineId = randomUUID(),
    projectId = randomUUID(),
    host = randomUUID(),
    dev = randomUUID();
  const messages = [],
    calls = [],
    replies = [];
  const state = { turns: 0 };
  const listed = [web, api, tracker].map((source, i) => ({
    ...source,
    id: String(i + 1).repeat(64),
    name: source.stack + '-' + source.component,
  }));
  store.save(
    'servers',
    { id: machineId, name: 'Test VPS', transport: 'ssh', platform: 'linux' },
    {},
  );
  store.save(
    'servers',
    { id: host, name: 'Panel Host', transport: 'local', platform: 'linux' },
    {},
  );
  store.save(
    'servers',
    { id: dev, name: 'Development', transport: 'connector', platform: 'linux' },
    {},
  );
  store.save(
    'settings',
    {
      id: projectId,
      recordType: 'workspace',
      machineId: dev,
      name: 'Intranet',
      path: '/projects/intranet',
      repo: repo + '.git',
    },
    {},
  );
  const hub = createHub(new EventEmitter(), store, {
    resolveHome: async () => openAgent ? directory : '/home/owner',
    openProcess: async (machine, options) => {
      assert([machineId, dev, host].includes(machine.id));
      assert.equal(options.provider, provider);
      if (openAgent) return openAgent(directory, options);
      return fakeAgent(
        () => {
          assert(replies.length, 'Unexpected agent turn');
          return replies.shift();
        },
        messages,
        state,
      );
    },
    serviceOptions: {
      withMachine: async (machine, work) => {
        assert([machineId, host].includes(machine.id));
        return work(async (file, args) => {
          calls.push([file, ...args]);
          if (file === 'systemctl') {
            if (args[0] === 'list-units') return '';
            return machine.id === machineId && args.includes(omega.unit)
              ? 'Id=' + omega.unit + '\nLoadState=loaded\nActiveState=active\nWorkingDirectory=/opt/omega\n'
              : '';
          }
          if (file === 'journalctl') {
            assert.equal(machine.id, machineId);
            assert(args.includes('--unit=' + omega.unit));
            return '2026-10-01T11:00:00Z omega started';
          }
          if (file === 'curl') {
            return args.at(-1).endsWith('/other.json')
              ? '{"queue":{"waiting":7}}\n200'
              : '{"queue":{"waiting":0,"workers":3,"private":"not-a-metric"}}\n200';
          }
          assert.equal(file, 'docker');
          const selected = listed.filter((entry) => args.includes(entry.id));
          if (args[0] === 'ps')
            return listed.map((entry) => JSON.stringify(entry)).join('\n');
          if (args[0] === 'inspect')
            return selected
              .map((entry) =>
                JSON.stringify({
                  id: entry.id,
                  image: entry.name,
                  state: 'running',
                  started: '2026-10-01T11:00:00Z',
                  restarts: 0,
                }),
              )
              .join('\n');
          if (args[0] === 'stats')
            return selected
              .map((entry) =>
                JSON.stringify({
                  id: entry.id,
                  cpu: '5.00%',
                  memory: '3MiB / 1GiB',
                }),
              )
              .join('\n');
          if (args[0] === 'logs')
            return '2026-10-01T11:00:00Z ' + selected[0].name;
          assert.fail('Unexpected Docker command');
        });
      },
    },
  });
  t.after(() => {
    hub.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  async function request(path = '', method = 'GET', body = {}) {
    let reply;
    try {
      assert(
        await hub.handle(
          '/api/hub' + path,
          method,
          body,
          (data, status = 200) => {
            reply = { data, status };
          },
        ),
      );
    } catch (error) {
      if (!error.status) throw error;
      return { data: { error: error.message }, status: error.status };
    }
    return reply;
  }
  return {
    machineId,
    host,
    dev,
    projectId,
    provider,
    messages,
    calls,
    replies,
    request,
  };
}

test('panel chat discovers named servers and preserves bindings across replies and mixed saves', async (t) => {
  const f = fixture(t, 'codex');
  const path = await chat(f, { machineId: f.host });
  const local = { name: 'Локальный сайт', machineId: f.host, sources: [web] };
  const remote = { name: 'Удалённый сайт', machineId: f.machineId, sources: [web], repo };
  await turn(f, path, '/services Оформи сайт на Test VPS и Panel Host', 'Уточни название.');
  const ready = await turn(f, path, 'Назови его сайтом.', format([
    local,
    remote,
    { name: 'Невыбранная машина', machineId: f.dev },
    { ...remote, sources: [{ type: 'systemd', unit: 'wrong.service' }] },
  ]));
  const prompt = f.messages.findLast(({ method }) => method === 'turn/start').params.input[0].text;
  assert(prompt.includes('"name":"Test VPS"'));
  assert(prompt.includes(JSON.stringify(web)));
  const [batch] = ready.serviceBatches;
  assert.deepEqual(batch.cards.map(({ fields }) => fields.machineId), [f.host, f.machineId]);
  assert.equal(batch.cards[1].fields.projectId, null);
  assert.equal(batch.warnings.length, 2);
  const save = path + '/service-drafts/' + batch.id + '/save';
  const ids = batch.cards.map(({ id }) => id);
  const saved = await f.request(save, 'POST', { ids });
  assert.equal(saved.status, 200, saved.data.error);
  assert.deepEqual(await f.request(save, 'POST', { ids }), saved);
  assert.deepEqual(
    new Set((await f.request()).data.services.map(({ machineId }) => machineId)),
    new Set([f.host, f.machineId]),
  );
  const monitored = await waitFor(
    () => f.request('/services/' + saved.data.results[1].serviceId),
    (service) => service.status === 'running',
  );
  assert.deepEqual(monitored.source, web);
  assert.equal(monitored.machineId, f.machineId);
});

test('panel chat uses a structured server mention even if the message uses an alias', async (t) => {
  const f = fixture(t);
  const path = await chat(f, { machineId: f.host });
  const message = '/services Оформи приложение на @dev';
  const ready = await turn(f, path, message, format([
    { name: 'Черновик на невыбранном сервере', machineId: f.host },
    { name: 'Приложение' },
  ]), {
    mentions: [{ kind: 'machine', id: f.dev, start: message.indexOf('@'), end: message.length }],
  });
  const [batch] = ready.serviceBatches;
  assert.equal(batch.warnings.length, 1);
  assert.equal(batch.cards[0].fields.machineId, f.dev);
  assert.equal(batch.cards[0].fields.source.type, 'manual');
});

test('a remote systemd unit missing from discovery is verified by name and uses its target directory', async (t) => {
  const f = fixture(t);
  const path = await chat(f, { machineId: f.host });
  const result = await turn(f, path, '/services Карточка Omega на Test VPS',
    format([{ name: 'Omega', directory: '', source: omega }]).slice(0, -4));
  const [batch] = result.serviceBatches;
  assert.deepEqual(batch.warnings, []);
  const [card] = batch.cards;
  assert.equal(card.fields.machineId, f.machineId);
  assert.equal(card.fields.directory, '/opt/omega');
  const saved = await f.request(path + '/service-drafts/' + batch.id + '/save', 'POST', { ids: [card.id] });
  assert.equal(saved.status, 200, saved.data.error);
  const url = '/services/' + saved.data.results[0].serviceId;
  assert.equal((await waitFor(() => f.request(url), (data) => data.status === 'running')).directory, '/opt/omega');
  assert.match((await f.request(url + '/logs')).data.lines[0].text, /omega started/);
});

test('real OpenCode creates and edits a remote card through ACP', {
  skip: process.env.MAYPLANE_TEST_OPENCODE !== '1',
  timeout: 45000,
}, async (t) => {
  const requests = [];
  const inputFields = [{ label: 'Password', type: 'secret' }];
  const creationReply = 'Готов черновик.\n\n```json\n' +
    JSON.stringify({ services: [{ name: 'Omega VPN', sources: [omega], inputFields }] }) +
    '\n```';
  // This drives the installed OpenCode binary and its ACP transport without a paid model or external account.
  const model = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    requests.push({ path: req.url, body });
    const settings = JSON.stringify(body.messages.findLast(({ role }) => role === 'user'));
    const reply = settings.includes('MAYPLANE_SERVICE_CUSTOMIZATION')
      ? 'Предлагаю обновить настройки.\n\n```json\n' +
        JSON.stringify({ card: { notes: 'Maintained from chat', healthUrl: 'http://127.0.0.1:8080' } })
      : creationReply;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (delta, finish_reason = null) => res.write('data: ' + JSON.stringify({
      id: 'chatcmpl-fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture',
      choices: [{ index: 0, delta, finish_reason }],
    }) + '\n\n');
    send({ role: 'assistant' });
    send({ content: reply.slice(0, 40) });
    send({ content: reply.slice(40) });
    send({}, 'stop');
    res.end('data: [DONE]\n\n');
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  t.after(() => { model.closeAllConnections(); model.close(); });
  let diagnostics = '';
  const f = fixture(t, 'opencode', (directory) => {
    const child = spawn('opencode', ['acp', '--pure', '--cwd', directory], {
      cwd: directory,
      env: {
        PATH: process.env.PATH,
        XDG_CONFIG_HOME: join(directory, 'config'),
        XDG_CACHE_HOME: join(directory, 'cache'),
        XDG_DATA_HOME: join(directory, 'data'),
        XDG_STATE_HOME: join(directory, 'state'),
        OPENCODE_DISABLE_MODELS_FETCH: '1',
        OPENCODE_DISABLE_AUTOUPDATE: '1',
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          model: 'fixture/fixture',
          provider: {
            fixture: {
              npm: '@ai-sdk/openai-compatible',
              options: { baseURL: 'http://127.0.0.1:' + model.address().port + '/v1', apiKey: 'fixture' },
              models: { fixture: { name: 'Fixture model' } },
            },
          },
        }),
      },
    });
    child.stderr.on('data', (data) => { diagnostics += data; });
    return { input: child.stdin, stdout: child.stdout, stderr: child.stderr, events: child, close: () => child.kill() };
  });
  const path = await chat(f, { machineId: f.host });
  const started = await f.request(path + '/message', 'POST', {
    message: '/services Создай карточку Omega на Test VPS для omega-server.service.',
  });
  assert.equal(started.status, 202, started.data.error || diagnostics);
  const ready = await waitFor(() => f.request(path),
    (data) => !['connecting', 'running'].includes(data.status), 2200);
  assert.equal(requests[0]?.path, '/v1/chat/completions', JSON.stringify(ready.messages) + diagnostics);
  assert.match(JSON.stringify(requests[0].body.messages), /MAYPLANE_SERVICE_CHAT/);
  const [batch] = ready.serviceBatches;
  assert(batch, JSON.stringify(ready.messages) + diagnostics);
  assert.deepEqual(batch.warnings, []);
  const [card] = batch.cards;
  assert.equal(card.fields.directory, '/opt/omega');
  assert.equal(card.fields.machineId, f.machineId);
  assert.deepEqual(card.fields.source, omega);
  const saved = await f.request(path + '/service-drafts/' + batch.id + '/save', 'POST', { ids: [card.id] });
  assert.equal(saved.status, 200, saved.data.error);
  const servicePath = '/services/' + saved.data.results[0].serviceId;
  assert.equal((await waitFor(() => f.request(servicePath), (data) => data.status === 'running')).name, 'Omega VPN');
  assert.match((await f.request(servicePath + '/logs')).data.lines[0].text, /omega started/);
  const { data: fields } = await f.request(servicePath + '/input-fields');
  assert.deepEqual(fields.fields.map(({ label, type, hasValue }) => ({ label, type, hasValue })),
    [{ ...inputFields[0], hasValue: false }]);

  const edit = await f.request(path + '/message', 'POST', {
    message: 'Укажи HTTP-проверку для @"Omega VPN".',
  });
  assert.equal(edit.status, 202, edit.data.error);
  const updatedChat = await waitFor(() => f.request(path),
    (data) => !['connecting', 'running'].includes(data.status), 2200);
  assert.match(JSON.stringify(requests.at(-1).body.messages.at(-1)), /MAYPLANE_SERVICE_CUSTOMIZATION/);
  const [settings] = updatedChat.serviceCustomizations;
  assert.equal(settings?.warning, undefined);
  assert.equal(settings?.configuration, undefined);
  assert(hasServiceCustomizationChanges(settings), JSON.stringify(updatedChat.messages) + diagnostics);
  assert.equal((await f.request(servicePath)).data.healthUrl, '');
  const applied = await f.request(path + '/service-customizations/' + settings.id + '/apply', 'POST');
  assert.equal(applied.status, 200, applied.data.error);
  const { data: updated } = await f.request(servicePath);
  assert.equal(updated.healthUrl, 'http://127.0.0.1:8080/');
  assert.equal(updated.notes, 'Maintained from chat');
  assert.deepEqual(updated.source, omega);
  assert.equal(updated.customization, undefined);
});

test('chat edits update saved services transactionally and reject stale suggestions', async (t) => {
  const f = fixture(t, 'codex');
  const path = await chat(f, { machineId: f.host });
  const { data: original } = await f.request('/services', 'POST', {
    machineId: f.machineId, name: 'Quantum VPN', notes: 'Keep', description: 'Original',
    customization: { fields: [{ label: 'Test', value: 'Demo' }] },
  });
  const servicePath = '/services/' + original.id;
  const makeProposal = () => turn(f, path,
    '/services Подключи systemd к Quantum VPN на Test VPS',
    format([{ serviceId: original.id, sources: [omega], description: 'Updated', customization: null }]));
  const save = ({ id, cards }) => f.request(path + '/service-drafts/' + id + '/save', 'POST', {
    ids: cards.map((card) => card.id),
  });
  const first = (await makeProposal()).serviceBatches.at(-1);
  assert.deepEqual(first.warnings, []);
  assert.equal(first.cards[0].fields.directory, '/opt/omega');
  assert.equal((await f.request(servicePath)).data.source.type, 'manual');
  await f.request(servicePath, 'PATCH', { notes: 'Concurrent change' });
  assert.equal((await save(first)).status, 409);
  const batch = (await makeProposal()).serviceBatches.at(-1);
  const saved = await save(batch);
  assert.equal(saved.status, 200, saved.data.error);
  assert.deepEqual(await save(batch), saved);
  assert.equal(saved.data.results[0].serviceId, original.id);
  assert.equal(saved.data.results[0].updated, true);
  const { data: updated } = await f.request(servicePath);
  assert.deepEqual(updated.source, omega);
  assert.equal(updated.description, 'Updated');
  assert.equal(updated.notes, 'Concurrent change');
  assert.equal(updated.customization, undefined);
  assert.equal((await f.request()).data.services.length, 1);
});

test('moving a card verifies the new source and clears the old machine bindings', async (t) => {
  const f = fixture(t);
  const path = await chat(f, { machineId: f.host });
  const { data: original } = await f.request('/services', 'POST', {
    name: 'Omega', machineId: f.host, directory: '/old/path', projectId: f.projectId,
    source: web, healthUrl: 'http://127.0.0.1:50',
  });
  const result = await turn(f, path,
    '/services Перенеси карточку Omega с Panel Host на Test VPS',
    format([{ serviceId: original.id, machineId: f.machineId, sources: [omega] }]));
  const [batch] = result.serviceBatches;
  assert.deepEqual(batch.warnings, []);
  const [card] = batch.cards;
  assert.equal(card.fields.directory, '/opt/omega');
  assert.equal(card.fields.projectId, null);
  assert.equal(card.fields.healthUrl, '');
  const saved = await f.request(path + '/service-drafts/' + batch.id + '/save', 'POST', { ids: [card.id] });
  assert.equal(saved.status, 200, saved.data.error);
  const { data: updated } = await f.request('/services/' + original.id);
  assert.equal(updated.machineId, f.machineId);
  assert.deepEqual(updated.source, omega);
  assert.equal(updated.directory, '/opt/omega');
});

test('selected-card chat changes monitoring and paths on the service machine', async (t) => {
  const f = fixture(t);
  const path = await chat(f, { machineId: f.host });
  const { data: original } = await f.request('/services', 'POST', {
    name: 'Omega', machineId: f.machineId,
  });
  const ready = await turn(f, path, 'Подключи логи и укажи каталог', formatCustomization({
    card: { sources: [omega], directory: '/opt/omega', healthUrl: 'http://127.0.0.1:50' },
  }), { customizeServiceId: original.id });
  const [draft] = ready.serviceCustomizations;
  assert.deepEqual(draft.card.source, omega);
  const apply = path + '/service-customizations/' + draft.id + '/apply';
  const applied = await f.request(apply, 'POST');
  assert.equal(applied.status, 200, applied.data.error);
  const { data: service } = await f.request('/services/' + original.id);
  assert.deepEqual(service.source, omega);
  assert.equal(service.directory, '/opt/omega');
  assert.equal(service.healthUrl, 'http://127.0.0.1:50/');
});

async function waitFor(read, condition, attempts = 100) {
  for (let i = 0; i < attempts; i++) {
    const { data } = await read();
    if (condition(data)) return data;
    await pause(10);
  }
  assert.fail('Expected state was not reached');
}

async function chat(f, options = {}) {
  const { data, status } = await f.request('/sessions', 'POST', {
    machineId: f.machineId,
    provider: f.provider,
    ...options,
  });
  assert.equal(status, 201);
  return '/sessions/' + data.id;
}

async function turn(f, path, message, reply, options = {}) {
  f.replies.push(reply);
  const result = await f.request(path + '/message', 'POST', {
    message,
    ...options,
  });
  assert.equal(result.status, 202, result.data.error);
  return waitFor(
    () => f.request(path),
    (detail) => detail.status === 'idle',
  );
}

test('settings-only drafts keep the dashboard, reject stale changes and can be retried in the same chat', async (t) => {
  const f = fixture(t, 'codex');
  const path = await chat(f, { machineId: f.host });
  const { data: original } = await f.request('/services', 'POST', {
    name: 'Omega VPN', machineId: f.machineId, source: omega, projectId: f.projectId,
    customization: { design: { html: '<section>Saved design</section>' } },
  });
  const servicePath = '/services/' + original.id;
  const patch = {
    card: { name: 'Omega', projectId: null, healthUrl: 'http://127.0.0.1:8080', directory: '/opt/new-omega' },
  };
  const draftReply = 'Готовы настройки.\n\n```json\n' + JSON.stringify(patch) + '\n```';
  const first = await turn(f, path, 'Обнови настройки для @"Omega VPN".', draftReply);
  const oldDraft = first.serviceCustomizations.at(-1);
  assert(hasServiceCustomizationChanges(oldDraft));
  assert.equal(first.serviceCardId, original.id);
  assert.equal(oldDraft.configuration, undefined);
  const apply = ({ id }) => f.request(path + '/service-customizations/' + id + '/apply', 'POST');
  assert.equal((await f.request(servicePath, 'PATCH', { notes: 'Concurrent owner edit' })).status, 200);
  assert.equal((await apply(oldDraft)).status, 409);

  const corrected = await turn(f, path, 'Повтори с актуальной карточкой', formatCustomization(patch));
  const revised = corrected.serviceCustomizations.at(-1);
  assert.equal(corrected.serviceCustomizations[0].replaced, true);
  assert.equal((await apply(revised)).status, 200);
  const { data: updated } = await f.request(servicePath);
  assert.equal(updated.name, 'Omega');
  assert.equal(updated.projectId, null);
  assert.equal(updated.healthUrl, 'http://127.0.0.1:8080/');
  assert.equal(updated.directory, '/opt/new-omega');
  assert.equal(updated.notes, 'Concurrent owner edit');
  assert.deepEqual(updated.customization, original.customization);
  assert.equal((await f.request(path + '/service-drafts', 'PATCH', { serviceCardId: null })).status, 200);
  await turn(f, path, 'Спасибо', 'Пожалуйста');
  const last = f.messages.findLast(({ method }) => method === 'turn/start');
  assert.equal(last.params.input[0].text, 'Спасибо');
});

test('two explicitly mentioned cards can be edited in one batch without changing unrelated cards', async (t) => {
  const f = fixture(t, 'codex');
  const path = await chat(f, { machineId: f.host });
  const a = (await f.request('/services', 'POST', { name: 'Alpha', machineId: f.machineId })).data;
  const b = (await f.request('/services', 'POST', { name: 'Beta', machineId: f.host })).data;
  const message = 'Обнови описания @Alpha и @Beta';
  const result = await turn(f, path, message, format([
    { serviceId: a.id, description: 'First service' },
    { serviceId: b.id, description: 'Second service' },
  ]), { mentions: [a, b].map(({ id, name }) => {
    const start = message.indexOf('@' + name);
    return { kind: 'service', id, start, end: start + 1 + name.length };
  }) });
  const [batch] = result.serviceBatches;
  assert.deepEqual(batch.warnings, []);
  assert.equal(result.serviceCardId, null);
  const saved = await f.request(path + '/service-drafts/' + batch.id + '/save', 'POST', {
    ids: batch.cards.map(({ id }) => id),
  });
  assert.equal(saved.status, 200, saved.data.error);
  assert.deepEqual(Object.fromEntries((await f.request()).data.services.map(({ id, description }) =>
    [id, description])), { [a.id]: 'First service', [b.id]: 'Second service' });
});

test('agents can propose empty text and secret fields when creating or customizing a card', async (t) => {
  const f = fixture(t, 'codex');
  const session = await chat(f);
  const inputFields = [
    { label: 'Password', type: 'secret' },
    { label: 'Username', type: 'text' },
  ];
  const creation = await turn(f, session, '/services Create a card for Admin', format([
    { name: 'Admin', inputFields },
  ]));
  const batch = creation.serviceBatches.at(-1);
  assert.deepEqual(batch.cards[0].fields.inputFields, inputFields);
  const saved = await f.request(session + '/service-drafts/' + batch.id + '/save', 'POST', {
    ids: [batch.cards[0].id],
  });
  assert.equal(saved.status, 200);
  const serviceId = saved.data.results[0].serviceId;
  const fields = '/services/' + serviceId + '/input-fields';
  const before = (await f.request(fields)).data.fields;
  assert.deepEqual(before.map(({ label, type, hasValue }) => ({ label, type, hasValue })), [
    { ...inputFields[0], hasValue: false },
    { ...inputFields[1], hasValue: false },
  ]);
  const secret = 'fixture-value-saved-only-in-card';
  await f.request(fields + '/' + before[0].id, 'PATCH', {
    revision: before[0].revision,
    value: secret,
  });

  const added = { label: 'API Token', type: 'secret' };
  const options = { customizeServiceId: serviceId };
  const detail = await turn(f, session, 'Add a token field', formatCustomization({
    inputFields: [...inputFields, added],
  }), options);
  const draft = detail.serviceCustomizations.at(-1);
  assert.deepEqual(draft.inputFields, [...inputFields, added]);
  assert.equal((await f.request(fields)).data.fields.length, 2);
  const apply = session + '/service-customizations/' + draft.id + '/apply';
  assert.equal((await f.request(apply, 'POST')).status, 200);
  assert.equal((await f.request(apply, 'POST')).status, 200);
  const after = (await f.request(fields)).data.fields;
  assert.deepEqual(after.map(({ label }) => label), ['Password', 'Username', 'API Token']);
  assert.equal(after[0].id, before[0].id);
  assert.equal((await f.request(fields + '/' + after[0].id + '/reveal', 'POST')).data.value, secret);
  assert(!JSON.stringify(detail).includes(secret));
  assert(!JSON.stringify(f.messages).includes(secret));

  const invalid = await turn(f, session, 'Prepare a second token field', formatCustomization({
    inputFields: [{ label: 'Other token', type: 'secret', value: 'fake-agent-supplied-secret' }],
  }), options);
  assert.ok(invalid.serviceCustomizations.at(-1).warning);
  assert(!JSON.stringify(invalid).includes('fake-agent-supplied-secret'));
});

for (const provider of ['codex', 'opencode']) {
  test(provider + ' receives only explicitly selected service values for the requested turn', async (t) => {
    const f = fixture(t, provider);
    const { data: service } = await f.request('/services', 'POST', { name: 'Admin', machineId: f.machineId });
    const { data: other } = await f.request('/services', 'POST', { name: 'Other', machineId: f.machineId });
    const fields = '/services/' + service.id + '/input-fields';
    const value = '  sample-secret\n\nwith "quotes" and 😀  ';
    const unused = 'other-saved-secret';
    const { data: secret } = await f.request(fields, 'POST', { label: 'API Token', type: 'secret', value });
    await f.request(fields, 'POST', { label: 'Password', type: 'secret', value: unused });
    const session = await chat(f);
    const selection = { serviceId: service.id, fields: [{ id: secret.id, revision: secret.revision }] };
    const prompt = () => {
      const last = f.messages.findLast(({ method }) => method === (provider === 'codex' ? 'turn/start' : 'session/prompt'));
      return (last?.params.input ?? last?.params.prompt)?.[0].text;
    };
    const wrongService = await f.request(session + '/message', 'POST', {
      message: 'Use the token', serviceFields: { ...selection, serviceId: other.id },
    });
    assert.equal(wrongService.status, 404);
    const stale = await f.request(session + '/message', 'POST', {
      message: 'Use the token', serviceFields: { ...selection, fields: [{ id: secret.id, revision: randomUUID() }] },
    });
    assert.equal(stale.status, 409);
    assert.equal(prompt(), undefined);
    const subject = 'Use the selected value';
    const detail = await turn(f, session, subject, 'Done', { serviceFields: selection });
    const user = detail.messages.find(({ role }) => role === 'user');
    assert.equal(user.content, subject);
    assert.deepEqual(user.serviceFieldLabels, ['API Token']);
    assert(!JSON.stringify(detail).includes('sample-secret'));
    assert.deepEqual(unwrapServiceFieldContext(prompt()), { id: user.id, text: subject });
    assert(prompt().includes(JSON.stringify(value)));
    assert(!prompt().includes(unused));
    const notice = await f.request(session + '/notice-preview');
    assert.equal(notice.data.reply.preview, null);
    await turn(f, session, 'One more request', 'Done');
    assert.equal(prompt(), 'One more request');
  });
}

test('importing a native prompt strips service field values even if the prompt is truncated', () => {
  const id = randomUUID();
  const input = 'Use the token\n\nThen describe the outcome 😀';
  const wrapped = serviceFieldContext(input, id, {
    serviceName: 'Admin',
    fields: [{ label: 'API Token', type: 'secret', value: 'sample-token' }],
  });
  assert.deepEqual(unwrapServiceFieldContext(wrapped), { id, text: input });
  assert.deepEqual(unwrapServiceFieldContext(wrapped.slice(0, -6)), { id, text: input });
  assert.deepEqual(unwrapServiceFieldContext(wrapped.slice(0, wrapped.indexOf(input) + 10)), { id, text: '' });
});

test('service chats resolve the real folder with or without a registered project', async (t) => {
  const f = fixture(t);
  const { data: service } = await f.request('/services', 'POST', {
    name: 'Worker',
    machineId: f.machineId,
    directory: '/srv/worker/',
  });
  const start = () =>
    f.request('/sessions', 'POST', {
      provider: f.provider,
      serviceId: service.id,
      serviceCwd: '/srv/worker/',
    });
  const { data: loose, status } = await start();
  assert.equal(status, 201);
  assert.equal(loose.cwd, '/srv/worker/');
  assert.equal(loose.projectId, null);
  assert.equal(loose.serviceId, service.id);
  const { data: project } = await f.request('/projects', 'POST', {
    name: 'Worker project',
    machineId: f.machineId,
    path: '/srv/worker',
  });
  assert.equal(
    (
      await f.request('/sessions', 'POST', {
        provider: f.provider,
        serviceId: service.id,
        serviceCwd: '/srv/outdated',
      })
    ).status,
    409,
  );
  const { data: linked } = await start();
  assert.equal(linked.cwd, '/srv/worker');
  assert.equal(linked.projectId, project.id);
  assert.equal(
    serviceHasChat(
      service,
      { ...loose, serviceId: undefined },
      [project],
      'linux',
    ),
    true,
  );
  assert.equal(
    serviceHasChat(
      service,
      { ...loose, cwd: '/srv/worker/other', serviceId: undefined },
      [project],
      'linux',
    ),
    false,
  );
  assert.equal(
    serviceHasChat(
      service,
      { ...loose, machineId: 'elsewhere' },
      [project],
      'linux',
    ),
    false,
  );
  assert.equal(
    serviceHasChat(
      { ...service, directory: 'D:\\Apps\\Worker\\' },
      { ...loose, cwd: 'd:/apps/worker/.', serviceId: undefined },
      [],
      'win32',
    ),
    true,
  );
});

test('service fields link to HTTP(S) destinations, including saved Markdown values', () => {
  const url = 'https://example.test/admin';
  const link = {
    type: 'link',
    label: 'Ссылка на панель',
    value: 'Открыть',
    url,
  };
  assert.deepEqual(serviceFieldLink(link), { label: 'Открыть', url });
  assert.deepEqual(
    serviceFieldLink({ label: link.label, value: '[Открыть](' + url + ')' }),
    { label: 'Открыть', url },
  );
  assert.equal(
    serviceFieldLink({ value: '[Открыть](javascript:alert(1))' }),
    null,
  );
  assert.equal(
    serviceFieldLink({ ...link, url: 'https://example:secret@example.test/' }),
    null,
  );
  assert.equal(serviceFieldLink({ ...link, type: 'code', value: url }), null);
});

test('a proposal from another machine customizes the selected service and measures its sources after approval', async (t) => {
  const f = fixture(t, 'codex');
  const { data: service } = await f.request('/services', 'POST', {
    name: 'Worker',
    machineId: f.machineId,
    directory: '/srv/worker',
    source: web,
  });
  const { data: session, status } = await f.request('/sessions', 'POST', {
    machineId: f.dev,
    projectId: f.projectId,
    provider: f.provider,
  });
  assert.equal(status, 201);
  assert.equal(session.machineId, f.dev);
  assert.equal(serviceHasChat(service, session, [], 'linux'), false);
  const path = '/sessions/' + session.id;
  const servicePath = '/services/' + service.id;
  const target = { customizeServiceId: service.id };
  const fields = [{ label: 'Обработка', value: 'Фоновая' }];
  const metrics = [
    { label: 'Ожидают', path: 'queue.waiting', unit: 'зад.' },
    { label: 'Воркеры', path: 'queue.workers' },
    { label: 'Среднее время', path: 'latency.avg', unit: 'мс' },
  ];
  const metricsUrl = 'http://127.0.0.1:8080/metrics.json';
  const alternate = {
    label: 'Другая очередь',
    path: 'queue.waiting',
    unit: 'зад.',
    url: 'http://127.0.0.1:9090/other.json',
    warningAt: 3,
    criticalAt: 6,
    alertWhen: 'above',
  };
  const runtime = {
    label: 'Процессор',
    path: 'cpuCores',
    unit: 'vCPU',
    source: 'runtime',
  };
  const link = {
    type: 'link',
    label: 'Управление',
    value: 'Открыть',
    url: 'https://example.test/admin',
  };
  const sections = [
    {
      title: 'Управление и нагрузка',
      layout: 'grid',
      description: 'Воркеры по очередям',
      fields: [link],
      metrics: [alternate, runtime],
    },
  ];
  const message = 'Покажи очередь и режим обработки';
  const detail = await turn(
    f,
    path,
    message,
    formatCustomization({
      fields,
      metrics,
      metricsUrl,
      sections,
      name: 'Это не имя сервиса',
      serviceId: randomUUID(),
    }),
    target,
  );
  const input = f.messages.find((entry) => entry.method === 'turn/start').params
    .input[0].text;
  assert.equal(unwrapServiceCustomizationInput(input), message);
  assert.match(input, /"machine":"Test VPS","onServiceMachine":false/);
  const draft = detail.serviceCustomizations[0];
  assert.deepEqual(draft.configuration.fields, fields);
  assert.equal(draft.configuration.metricsUrl, metricsUrl);
  assert.equal((await f.request(servicePath)).data.customization, undefined);
  assert.ok(!f.calls.some(([file]) => file === 'curl'));

  const apply = (id) =>
    f.request(path + '/service-customizations/' + id + '/apply', 'POST');
  const saved = await apply(draft.id);
  assert.equal(saved.status, 200);
  assert.deepEqual((await apply(draft.id)).data, saved.data);
  await f.request('/services/refresh', 'POST', {
    machineId: f.machineId,
    wait: true,
  });
  const card = (await f.request(servicePath)).data;
  assert.equal(card.name, 'Worker');
  assert.deepEqual(card.customization.fields, fields);
  assert.deepEqual(card.customization.sections, sections);
  assert.deepEqual(card.customMetricValues, {
    'queue.waiting': 0,
    'queue.workers': 3,
    [serviceMetricKey(alternate)]: 7,
    [serviceMetricKey(runtime)]: 0.05,
  });
  assert.ok(
    f.calls.some(
      ([file, ...args]) => file === 'curl' && args.at(-1) === metricsUrl,
    ),
  );

  const next = await turn(
    f,
    path,
    'Убери основное поле',
    formatCustomization({ fields: [] }),
    target,
  );
  const pending = next.serviceCustomizations.at(-1);
  assert.deepEqual(pending.removedFields, ['Обработка']);
  assert.deepEqual(pending.configuration.sections, sections);
  assert.deepEqual(pending.configuration.metrics, card.customization.metrics);
  await f.request(servicePath, 'PATCH', {
    customization: { fields: [{ label: 'Вручную', value: 'Сохранено' }] },
  });
  assert.equal((await apply(pending.id)).status, 409);
  const invalid = await turn(
    f,
    path,
    'Предложи другой источник',
    formatCustomization({
      fields,
      metrics,
      metricsUrl: 'http://example.test/metrics',
    }),
    target,
  );
  assert.ok(invalid.serviceCustomizations.at(-1).warning);
  assert.equal(invalid.serviceCustomizations.at(-1).configuration, undefined);
  assert.deepEqual((await f.request(servicePath)).data.customization.fields, [
    { label: 'Вручную', value: 'Сохранено' },
  ]);
});

test('OpenCode chat asks for a repository, then drafts two services and follows each component after saving', async (t) => {
  const f = fixture(t);
  const path = await chat(f);
  const badge = {
    label: 'Среда',
    value: 'Внутренняя',
    type: 'badge',
    tone: 'good',
  };
  await turn(
    f,
    path,
    'Посмотри, что работает.',
    'Найдены сайт, API и тасктрекер.',
  );
  assert.equal(
    (await f.request(path + '/service-drafts', 'PATCH', { active: true }))
      .status,
    200,
  );
  const question = await turn(
    f,
    path,
    'Оформи как два сервиса.',
    'Пришлите ссылку на репозиторий мессенджера.',
  );
  assert.equal(question.serviceDrafting, true);
  assert.deepEqual(question.serviceBatches, []);
  const ready = await turn(
    f,
    path,
    'Репозиторий находится здесь ' + repo,
    format([
      {
        name: 'Мессенджер',
        repo,
        directory: '/srv/intranet',
        sources: [web, api],
        notes: 'Сайт и API',
        healthUrl: 'http://127.0.0.1:50',
        customization: { sections: [{ title: 'Доступ', fields: [badge] }] },
      },
      { name: 'Тасктрекер', sources: [tracker] },
    ]),
  );
  assert.equal((await f.request()).data.services.length, 0);
  const [batch] = ready.serviceBatches;
  assert.equal(batch.cards.length, 2);
  assert.equal(batch.cards[0].fields.machineId, f.machineId);
  assert.equal(batch.cards[0].fields.healthUrl, 'http://127.0.0.1:50/');
  assert.equal(batch.cards[0].fields.projectId, f.projectId);
  assert.deepEqual(batch.cards[0].fields.additionalSources, [api]);
  const wire = f.messages.filter(
    (message) => message.method === 'session/prompt',
  );
  assert.equal(wire[0].params.prompt[0].text, 'Посмотри, что работает.');
  assert.match(wire[1].params.prompt[0].text, /MAYPLANE_SERVICE_CHAT/);
  assert(wire[2].params.prompt[0].text.endsWith(repo));
  assert(wire.every((call) => call.params.sessionId === 'native-chat'));
  assert(
    ready.messages.every(
      (message) => !message.content.includes('```mayplane-services'),
    ),
  );

  const save = path + '/service-drafts/' + batch.id + '/save';
  const ids = batch.cards.map((card) => card.id);
  assert.equal(
    (await f.request(save, 'POST', { ids: ['invalid'] })).status,
    404,
  );
  const first = await f.request(save, 'POST', { ids: [ids[0]] });
  assert.equal(first.status, 200, first.data.error);
  assert.equal((await f.request(path)).data.serviceDrafting, true);
  const again = await f.request(save, 'POST', { ids: [ids[0]] });
  assert.deepEqual(first, again);
  const second = await f.request(save, 'POST', { ids: [ids[1]] });
  assert.equal(second.status, 200);
  assert.equal((await f.request(path)).data.serviceDrafting, false);
  const servicePath = '/services/' + first.data.results[0].serviceId;
  const service = await waitFor(
    () => f.request(servicePath),
    (data) => data.status === 'running',
  );
  assert.deepEqual(
    service.components.map((entry) => entry.source),
    [web, api],
  );
  assert.equal(service.cpuCores, 0.1);
  assert.deepEqual(service.customization.sections[0].fields, [badge]);
  assert.equal(
    (await f.request(servicePath + '/logs/0')).data.lines[0].text,
    'intranet-web',
  );
  assert.equal(
    (await f.request(servicePath + '/logs/1')).data.lines[0].text,
    'intranet-api',
  );
  assert.equal((await f.request(servicePath + '/logs/2')).status, 409);
  assert.equal((await f.request()).data.services.length, 2);
  await turn(f, path, 'Спасибо', 'Пожалуйста!');
  assert.equal(
    f.messages.filter((message) => message.method === 'session/prompt').at(-1)
      .params.prompt[0].text,
    'Спасибо',
  );
});

test('Codex slash command persists across follow-ups and prevents saving a superseded proposal', async (t) => {
  const f = fixture(t, 'codex');
  const path = await chat(f);
  const first = await turn(
    f,
    path,
    '/services Оформи приложение',
    format([{ name: 'Первое название' }]),
  );
  const latest = await turn(
    f,
    path,
    'Назови «Интранет».',
    format([{ name: 'Интранет' }]),
  );
  assert.equal(
    first.messages.find((message) => message.role === 'user').content,
    'Оформи приложение',
  );
  assert.equal(
    first.messages.find((message) => message.role === 'user').command,
    serviceChatCommand,
  );
  assert.equal(latest.serviceBatches[0].replaced, true);
  const save = (batch) =>
    f.request(path + '/service-drafts/' + batch.id + '/save', 'POST', {
      ids: batch.cards.map((card) => card.id),
    });
  assert.equal((await save(latest.serviceBatches[0])).status, 409);
  assert.equal((await save(latest.serviceBatches[1])).status, 200);
  assert.equal((await f.request()).data.services[0].name, 'Интранет');
});

test('service context supports application configuration before saving and in a selected-card chat', async (t) => {
  const f = fixture(t, 'codex');
  const path = await chat(f, { mode: 'workspace-write' });
  const first = await turn(
    f,
    path,
    '/services',
    format([{ name: 'Local AI' }]),
  );
  const [batch] = first.serviceBatches;
  const request = 'Настрой внешний HTTPS Base URL для Local AI.';
  const response = 'Настроил адрес приложения.';
  const next = await turn(f, path, request, response);
  const lastInput = () =>
    f.messages.filter((entry) => entry.method === 'turn/start').at(-1).params
      .input[0].text;
  assert.match(
    lastInput(),
    /выполни это в этом же чате с его штатными инструментами/,
  );
  assert.match(
    lastInput(),
    /Для одного лишь оформления карточки используй чтение/,
  );
  assert.equal(visibleServiceChatInput(lastInput()).content, request);
  assert.equal(
    f.messages.find((entry) => entry.method === 'thread/start').params.sandbox,
    'workspace-write',
  );
  assert.equal(next.messages.at(-1).content, response);
  assert.deepEqual(next.serviceBatches, [batch]);

  const {
    data: { results },
  } = await f.request(path + '/service-drafts/' + batch.id + '/save', 'POST', {
    ids: [batch.cards[0].id],
  });
  const selected = await turn(f, path, request, response, {
    customizeServiceId: results[0].serviceId,
  });
  assert.match(
    lastInput(),
    /выполни это в этом же чате с его штатными инструментами/,
  );
  assert.equal(unwrapServiceCustomizationInput(lastInput()), request);
  assert.equal(selected.messages.at(-1).content, response);
  assert.deepEqual(selected.serviceCustomizations, []);
});

test('custom HTML and CSS are saved per card and can be revised or removed by the agent', async (t) => {
  const f = fixture(t, 'codex');
  const path = await chat(f);
  const fields = [
    { label: 'Base URL', value: 'http://127.0.0.1:17890/v1', type: 'code' },
  ];
  const design = {
    html: '<section><h2 data-mayplane-service="name"></h2><meter max="16" data-mayplane-metric="queue.waiting"></meter><svg viewBox="0 0 2 2"><circle cx="1" cy="1" r="1"/></svg></section>',
    css: 'section { display: grid; column-gap: 16px; }',
  };
  const first = await turn(
    f,
    path,
    '/services Оформи Local AI',
    format([
      {
        name: 'Local AI',
        customization: {
          fields,
          metrics: [{ label: 'Очередь', path: 'queue.waiting' }],
          metricsUrl: 'http://127.0.0.1:17890/metrics.json',
          design,
        },
      },
    ]),
  );
  const [batch] = first.serviceBatches;
  assert.deepEqual(batch.cards[0].fields.customization.design, design);
  assert.equal((await f.request()).data.services.length, 0);
  const {
    data: { results },
  } = await f.request(path + '/service-drafts/' + batch.id + '/save', 'POST', {
    ids: [batch.cards[0].id],
  });
  const serviceId = results[0].serviceId;
  const servicePath = '/services/' + serviceId;
  const readService = async () => (await f.request(servicePath)).data;
  const apply = (id) =>
    f.request(path + '/service-customizations/' + id + '/apply', 'POST');
  const changedDesign = {
    ...design,
    css: 'section { background: midnightblue; }',
  };
  const target = { customizeServiceId: serviceId };
  const patch = {
    card: { name: 'MayPlane Local AI', notes: 'Локальные модели' },
    design: changedDesign,
  };
  const changed = await turn(
    f,
    path,
    'Переименуй карточку и измени цвет',
    formatCustomization(patch),
    target,
  );
  const proposal = changed.serviceCustomizations.at(-1);
  const input = f.messages
    .filter((entry) => entry.method === 'turn/start')
    .at(-1).params.input[0].text;
  assert.ok(
    input.includes(design.css),
    'The agent receives the current design for revisions',
  );
  assert.deepEqual(proposal.card, patch.card);
  assert.deepEqual(proposal.configuration.design, changedDesign);
  assert.deepEqual((await readService()).customization.design, design);

  await f.request(servicePath, 'PATCH', { notes: 'Ручная правка' });
  assert.equal((await apply(proposal.id)).status, 409);
  const revised = await turn(
    f,
    path,
    'Примени мои изменения к новой версии',
    formatCustomization(patch),
    target,
  );
  const draft = revised.serviceCustomizations.at(-1);
  assert.equal((await apply(draft.id)).status, 200);
  await f.request('/services/refresh', 'POST', {
    machineId: f.machineId,
    wait: true,
  });
  const applied = await readService();
  assert.equal(applied.name, patch.card.name);
  assert.equal(applied.notes, patch.card.notes);
  assert.deepEqual(applied.customization.design, changedDesign);
  assert.deepEqual(applied.customization.fields, fields);
  assert.equal(applied.customMetricValues['queue.waiting'], 0);

  const invalid = await turn(
    f,
    path,
    'Обнови оформление',
    formatCustomization({ design: { html: '' } }),
    target,
  );
  assert.equal(invalid.serviceCustomizations.at(-1).configuration, undefined);
  assert.match(invalid.serviceCustomizations.at(-1).warning, /HTML оформления/);
  const reverted = await turn(
    f,
    path,
    'Верни стандартный вид',
    formatCustomization({ design: null }),
    target,
  );
  const revert = reverted.serviceCustomizations.at(-1);
  assert.equal(revert.removedDesign, true);
  assert.equal((await apply(revert.id)).status, 200);
  const final = await readService();
  assert.equal(final.customization.design, undefined);
  assert.deepEqual(final.customization.fields, fields);
  assert.equal(final.customMetricValues['queue.waiting'], 0);
});

test('slash completion distinguishes a partial prefix, an attached command and ordinary text', () => {
  assert.deepEqual(chatCommandQuery('/', 1), { prefix: '/', end: 1 });
  assert.deepEqual(chatCommandQuery('  /SERV', 7), { prefix: '/serv', end: 7 });
  const draft = '/serv Оформи сайт и API';
  const query = chatCommandQuery(draft, 5);
  assert.deepEqual(query, { prefix: '/serv', end: 6 });
  assert(serviceChatCommand.startsWith(query.prefix));
  assert.equal(draft.slice(query.end), 'Оформи сайт и API');
  assert.equal(chatCommandQuery(draft, draft.length), null);
  assert.equal(chatCommandQuery('/services', 0), null);
  assert.equal(chatCommandQuery('текст /services', 15), null);
  assert.equal(chatCommandQuery('/services/other', 9), null);
  assert.deepEqual(chatCommandQuery('/review-kit:check'), { prefix: '/review-kit:check', end: 17 });
  assert.equal(splitServiceChatCommand('/services').separated, false);
  assert.deepEqual(splitServiceChatCommand('/services '), {
    content: '',
    separated: true,
  });
  assert.deepEqual(splitServiceChatCommand('  /SERVICES\nСайт и API'), {
    content: 'Сайт и API',
    separated: true,
  });
  assert.equal(serviceChatRequest('/services Оформи сайт и API'), 'Оформи сайт и API');
  assert.equal(serviceChatRequest('/services '), serviceChatDefaultRequest);
  assert.equal(serviceChatRequest('/services/other'), null);
  assert.deepEqual(
    visibleServiceChatInput(
      serviceChatInput('Инструкция', 'Просьба', serviceChatCommand),
    ),
    {
      content: 'Просьба',
      command: serviceChatCommand,
    },
  );
  assert.deepEqual(
    visibleServiceChatInput(serviceChatInput('Инструкция', 'Уточнение')),
    { content: 'Уточнение' },
  );
});

test('OpenCode receives a bare command in its own chat and reports an empty answer before accepting plain JSON', async (t) => {
  const f = fixture(t);
  const path = await chat(f);
  assert.equal((await f.request()).data.capabilities.serviceChat, true);
  const pending = await turn(f, path, '/services ', '');
  const [message, notice] = pending.messages;
  assert.equal(message.command, serviceChatCommand);
  assert.equal(message.content, serviceChatDefaultRequest);
  assert.equal(notice.role, 'system');
  assert.match(notice.content, /без ответа/);
  assert(pending.serviceDrafting);
  const ready = await turn(
    f,
    path,
    'Объедини сайт и API',
    '```json\n' +
      JSON.stringify({
        services: [{ name: 'Интранет', sources: [web, api] }],
      }) +
      '\n```',
  );
  assert.equal(ready.serviceBatches[0].cards[0].fields.name, 'Интранет');
  assert.match(ready.messages.at(-1).content, /Подготовлены черновики/);
  const sent = f.messages.filter((entry) => entry.method === 'session/prompt');
  assert(sent.every((entry) => entry.params.sessionId === 'native-chat'));
  assert.deepEqual(visibleServiceChatInput(sent[0].params.prompt[0].text), {
    content: serviceChatDefaultRequest,
    command: serviceChatCommand,
  });
});

test('conflicting batch cannot create partial records, and ordinary assistant code blocks have no effect', async (t) => {
  const f = fixture(t);
  const path = await chat(f);
  const ordinary = await turn(
    f,
    path,
    'Покажи пример данных',
    format([{ name: 'Пример' }]),
  );
  assert.deepEqual(ordinary.serviceBatches, []);
  const existing = await f.request('/services', 'POST', {
    name: 'Существующий сайт',
    machineId: f.machineId,
    source: web,
  });
  assert.equal(existing.status, 201);
  const ready = await turn(
    f,
    path,
    '/services Оформи оба приложения',
    format([
      { name: 'Тасктрекер', sources: [tracker] },
      { name: 'Интранет', sources: [web, api] },
    ]),
  );
  const [batch] = ready.serviceBatches;
  const refused = await f.request(
    path + '/service-drafts/' + batch.id + '/save',
    'POST',
    { ids: batch.cards.map((card) => card.id) },
  );
  assert.equal(refused.status, 409);
  assert.match(refused.data.error, /Существующий сайт/);
  const { data } = await f.request();
  assert.deepEqual(
    data.services.map((service) => service.id),
    [existing.data.id],
  );
  assert(
    (await f.request(path)).data.serviceBatches[0].cards.every(
      (card) => !card.result,
    ),
  );
});

test('stopping a service turn discards late proposals and keeps the next reply in context', async (t) => {
  const f = fixture(t);
  const path = await chat(f);
  let complete;
  f.replies.push(
    new Promise((resolve) => {
      complete = resolve;
    }),
  );
  assert.equal(
    (
      await f.request(path + '/message', 'POST', {
        message: '/services Оформи',
      })
    ).status,
    202,
  );
  await waitFor(
    () => f.request(path),
    (detail) => detail.status === 'running',
  );
  assert.equal((await f.request(path + '/stop', 'POST')).status, 200);
  complete(format([{ name: 'Запоздавший черновик' }]));
  const ready = await turn(
    f,
    path,
    'Продолжи',
    format([{ name: 'Рабочий сервис' }]),
  );
  assert.equal(ready.serviceBatches.length, 1);
  assert.equal(ready.serviceBatches[0].cards[0].fields.name, 'Рабочий сервис');
});
