import assert from 'node:assert/strict';
import { createECDH, randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import webPush from 'web-push';
import { unwrapHarnessInput } from '../lib/chat-harness.mjs';
import { visibleServiceChatInput } from '../lib/service-chat.mjs';
import { createHub } from '../runner/hub.mjs';
import { openStore } from '../runner/store.mjs';

function agent(operation, modeProvider, acp = {}) {
  const input = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const events = new EventEmitter();
  const calls = [];
  const emit = (packet) => stdout.write(JSON.stringify(packet) + '\n');
  const reply = (id, result) => emit({ id, result });
  const nativeModes = [
    { id: 'default', name: 'Default' }, { id: 'plan', name: 'Plan' },
    ...(modeProvider === 'claude' ? [
      { id: 'auto', name: 'Auto' }, { id: 'bypassPermissions', name: 'Bypass permissions' },
    ] : []),
  ];
  const configuration = (currentValue, model = 'native-model') => [{
    id: 'native-mode', category: 'mode', type: 'select', currentValue,
    options: nativeModes.map(({ id, name }) => ({ value: id, name })),
  }, {
    id: 'native-model', category: 'model', type: 'select', currentValue: model,
    options: [{ value: 'native-model' }, { value: 'other-model' }],
  }];
  const acpSetup = modeProvider === 'claude' ? { configOptions: configuration(acp.initialMode || 'default') }
    : modeProvider === 'opencode' ? { modes: { currentModeId: 'default', availableModes: nativeModes } }
    : {};
  const responses = {
    initialize: {
      protocolVersion: 1,
      agentCapabilities: { loadSession: true },
    },
    'account/read': { account: { type: 'chatgpt' } },
    'thread/start': { thread: { id: 'native-chat' }, model: 'native-model' },
    'thread/resume': { thread: { id: 'native-chat' }, model: 'native-model' },
    'session/new': { sessionId: 'native-chat', ...acpSetup },
    'session/load': acpSetup,
    'session/set_mode': {},
    'collaborationMode/list': { data: nativeModes.map(({ id, name }) => ({
      mode: id, name, ...(id === 'plan' ? { reasoning_effort: 'medium' } : {}),
    })) },
    'turn/start': { turn: { id: 'native-turn' } },
    'turn/interrupt': {},
  };
  input.on('data', (bytes) => {
    const request = JSON.parse(bytes.toString());
    calls.push(request);
    if (request.method === 'session/set_config_option' && request.params.configId === 'native-mode')
      reply(request.id, { configOptions: configuration(request.params.value, acp.modelAfterMode) });
    else if (Object.hasOwn(responses, request.method))
      reply(request.id, responses[request.method]);
    events.emit('call', request);
  });
  if (operation !== 'agent') {
    setImmediate(() => {
      stdout.write(operation === 'auth-status' ? '{"loggedIn":true}' : '1.0.0');
      events.emit('close', 0);
    });
  }
  return { input, stdout, stderr, events, calls, emit, reply, close() {} };
}

async function fixture(t, provider, notificationOptions, { nativeModes, transport = 'local', acp } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mayplane-chat-execution-'));
  const store = openStore(dir, randomBytes(32));
  const machineId = randomUUID(),
    server = createServer();
  const processes = [];
  store.save(
    'servers',
    { id: machineId, transport, platform: process.platform },
    {},
  );
  const hub = createHub(server, store, {
    notificationOptions,
    resolveHome: async () => dir,
    openProcess: async (_, { operation }) => {
      const p = agent(operation, nativeModes ? provider : undefined, acp);
      if (operation === 'agent') processes.push(p);
      return p;
    },
  });
  t.after(() => {
    hub.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  async function request(path, method = 'GET', body = {}, owner) {
    let response;
    await hub.handle(
      '/api/hub' + path,
      method,
      body,
      (data, status = 200) => {
        response = { data, status };
      },
      owner,
    );
    return response;
  }
  const { data: session } = await request('/sessions', 'POST', {
    provider,
    machineId,
  });
  return { request, session, processes, store, mcp: hub.mcp };
}

function permission(id, codex, allow = true) {
  const params = codex
    ? {
        threadId: 'native-chat',
        turnId: 'native-turn',
        availableDecisions: [allow ? 'accept' : 'decline', 'acceptForSession'],
      }
    : {
        sessionId: 'native-chat',
        options: [
          { kind: 'allow_always', optionId: 'always' },
          { kind: 'reject_once', optionId: 'no' },
          ...(allow ? [{ kind: 'allow_once', optionId: 'once' }] : []),
        ],
      };
  return {
    id,
    params,
    method: codex
      ? 'item/commandExecution/requestApproval'
      : 'session/request_permission',
  };
}

test('Codex activity checks skip transcript reads and one text burst saves once', async (t) => {
  const { request, session, processes, store } = await fixture(t, 'codex', undefined, {
    transport: 'connector',
  });
  const url = `/sessions/${session.id}`;
  await request(url + '/message', 'POST', { message: 'Test streaming' });
  const until = AbortSignal.timeout(5000);
  while (!processes[0]?.calls.some(({ method }) => method === 'turn/start')) {
    until.throwIfAborted();
    await new Promise(setImmediate);
  }
  const reads = t.mock.method(store, 'get');
  const writes = t.mock.method(store, 'save');
  const params = { threadId: 'native-chat', turnId: 'native-turn', itemId: 'answer' };
  processes[0].emit({ method: 'item/reasoning/textDelta', params: { ...params, delta: 'activity' } });
  assert.equal(reads.mock.callCount(), 0);
  assert.equal(writes.mock.callCount(), 0);
  const parts = ['One ', 'complete ', 'message'];
  processes[0].stdout.write(parts.map((delta) =>
    JSON.stringify({ method: 'item/agentMessage/delta', params: { ...params, delta } }) + '\n',
  ).join(''));
  const sessionReads = reads.mock.calls.filter(({ arguments: [table, id] }) =>
    table === 'settings' && id === session.id);
  assert.equal(sessionReads.length, 1);
  assert.equal(writes.mock.callCount(), 1);
  reads.mock.restore();
  writes.mock.restore();
  assert.equal((await request(url)).data.messages.at(-1).content, parts.join(''));
});

test('active Codex and ACP turns outlast 30 minutes and expire after 30 minutes without progress', async (t) => {
  for (const provider of ['codex', 'opencode'])
    await t.test(provider, async (t) => {
      const { request, session, processes } = await fixture(t, provider);
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const url = `/sessions/${session.id}`;
      const read = async () => (await request(url)).data;
      const codex = provider === 'codex';
      const prompt = codex ? 'turn/start' : 'session/prompt';
      const until = AbortSignal.timeout(5000);
      const minute = 60 * 1000;
      function progress(chat = 'native-chat') {
        processes[0].emit(codex ? {
          method: 'item/commandExecution/outputDelta',
          params: { threadId: chat, turnId: 'native-turn', itemId: 'cmd', delta: 'working\n' },
        } : {
          method: 'session/update',
          params: {
            sessionId: chat,
            update: { sessionUpdate: 'tool_call_update', toolCallId: 'cmd', status: 'in_progress' },
          },
        });
      }

      assert.equal((await request(url + '/message', 'POST', { message: 'Long task' })).status, 202);
      while (!processes[0]?.calls.some(({ method }) => method === prompt)) {
        until.throwIfAborted();
        await new Promise(setImmediate);
      }
      for (let step = 0; step < 3; step++) {
        t.mock.timers.tick(20 * minute);
        assert.equal((await read()).status, 'running');
        progress();
      }

      t.mock.timers.tick(29 * minute);
      assert.equal((await read()).status, 'running');
      progress('other-chat');
      t.mock.timers.tick(minute);
      let detail = await read();
      while (detail.status === 'running') {
        until.throwIfAborted();
        await new Promise(setImmediate);
        detail = await read();
      }
      assert.equal(detail.status, 'interrupted');
      assert.equal(detail.messages.filter(({ content }) => content.includes('30 минут')).length, 1);
    });
});

test('chat modes work with Codex, OpenCode and Claude and toggle auto approval during a turn', async (t) => {
  for (const provider of ['codex', 'opencode', 'claude'])
    await t.test(provider, async (t) => {
      const notifications = [];
      let ownerActive = true;
      const { request, session, processes, store } = await fixture(
        t,
        provider,
        {
          ownerActive: (id) => id === 'owner' && ownerActive,
          sendNotification: async (subscription, payload, options) => {
            const encrypted = webPush.generateRequestDetails(
              subscription,
              payload,
              options,
            );
            notifications.push({ notice: JSON.parse(payload), encrypted });
          },
        },
      );
      const route = '/notifications/push';
      const receiver = createECDH('prime256v1');
      const subscription = {
        endpoint: 'https://fcm.googleapis.com/fcm/send/fake',
        keys: {
          p256dh: receiver.generateKeys().toString('base64url'),
          auth: randomBytes(16).toString('base64url'),
        },
      };
      await assert.rejects(request(route), { status: 401 });
      await assert.rejects(
        request(
          route,
          'POST',
          {
            subscription: {
              ...subscription,
              endpoint: 'https://fcm.googleapis.com.localhost/test',
            },
          },
          'owner',
        ),
        { status: 400 },
      );
      const {
        data: { publicKey },
      } = await request(route, 'GET', {}, 'owner');
      assert.equal(Buffer.from(publicKey, 'base64url').length, 65);
      await request(route, 'POST', { subscription }, 'owner');
      await request(
        route,
        'POST',
        {
          subscription: {
            ...subscription,
            endpoint: subscription.endpoint + '-private',
          },
          previews: false,
          sound: false,
        },
        'owner',
      );
      const url = `/sessions/${session.id}`;
      const patch = (value) => request(url + '/execution', 'PATCH', value);
      const read = async () => (await request(url)).data;
      const codex = provider === 'codex';
      const promptMethod = codex ? 'turn/start' : 'session/prompt';
      const promptText = (m) =>
        (codex ? m.params.input : m.params.prompt)[0].text;
      const firstTask = 'Проверь привязку компонентов';
      const lesson = 'Сначала проверяй имена компонентов в Compose';
      const toolOutput = 'Compose components verified: web, worker';
      const pending = async (process, index = 0) => {
        const signal = AbortSignal.timeout(1500);
        for (;;) {
          const call = process.calls.filter((m) => m.method === promptMethod)[
            index
          ];
          if (call) return call;
          await once(process.events, 'call', { signal });
        }
      };
      function deliver(process, text, itemId) {
        process.emit(
          codex
            ? {
                method: 'item/agentMessage/delta',
                params: {
                  itemId,
                  threadId: 'native-chat',
                  turnId: 'native-turn',
                  delta: text,
                },
              }
            : {
                method: 'session/update',
                params: {
                  sessionId: 'native-chat',
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text },
                  },
                },
              },
        );
      }
      async function finish(process, call) {
        if (codex)
          process.emit({
            method: 'turn/completed',
            params: {
              threadId: 'native-chat',
              turn: { id: 'native-turn', status: 'completed' },
            },
          });
        else process.reply(call.id, { stopReason: 'end_turn' });
        const until = AbortSignal.timeout(7500);
        let result = await read();
        while (
          ['running', 'approval'].includes(result.status) &&
          !until.aborted
        ) {
          await delay(10);
          result = await read();
        }
        assert.equal(result.status, 'idle');
        return result;
      }
      function report(observation) {
        return (
          '\n\n```mayplane-harness\n' +
          JSON.stringify({ lesson: observation, evidence: toolOutput }) +
          '\n```'
        );
      }

      assert.notEqual((await read()).autoApprove, true);
      await assert.rejects(patch({ harnessEnabled: 'true' }), { status: 400 });
      assert.equal(
        (await patch({ harnessEnabled: true })).data.harnessEnabled,
        true,
      );
      assert.equal(
        (await request(url + '/message', 'POST', { message: firstTask }))
          .status,
        202,
      );
      let process = processes.at(-1);
      const first = await pending(process);
      assert.equal(unwrapHarnessInput(promptText(first)), firstTask);
      assert.match(promptText(first), /Propose[\s\S]*Probe[\s\S]*Compose/);
      assert.equal((await read()).status, 'running');
      await assert.rejects(patch({ autoApprove: true }), { status: 400 });
      await assert.rejects(
        patch({ harnessEnabled: false, autoApprove: true, confirmAutoApprove: true }),
        { status: 409 },
      );
      assert.notEqual((await read()).autoApprove, true);
      const enabled = await patch({ autoApprove: true, confirmAutoApprove: true });
      assert.equal(enabled.data.autoApprove, true);
      assert.equal(enabled.data.status, 'running');

      process.emit({ id: 'unknown', method: 'unknown/request' });
      assert.equal(
        process.calls.find((m) => m.id === 'unknown').error.code,
        -32601,
      );
      process.emit(permission('auto', codex));
      assert.deepEqual(
        process.calls.find((m) => m.id === 'auto').result,
        codex
          ? { decision: 'accept' }
          : { outcome: { outcome: 'selected', optionId: 'once' } },
      );
      assert.deepEqual((await read()).approvals, []);
      assert.equal(
        (await request('')).data.sessions[0].pendingRequest,
        undefined,
      );
      assert.equal(notifications.length, 0);
      process.emit(permission('no-once', codex, false));
      const summary = async () => (await request('')).data.sessions[0];
      const previews = async () =>
        (await request(url + '/notice-preview')).data;
      const firstRequest = (await summary()).pendingRequest;
      assert.equal(firstRequest.version, 1);
      assert.equal(firstRequest.kind, 'approval');
      assert.equal(firstRequest.preview, undefined);
      const approvalPreview = (await previews()).request.preview;
      assert.match(approvalPreview, /Агент просит разрешить/);
      assert.equal(notifications[0].notice.preview, approvalPreview);
      assert.equal(notifications[1].notice.preview, undefined);
      assert.equal(notifications[1].notice.sound, false);
      process.emit(permission('no-once', codex, false));
      assert.equal((await read()).approvals.length, 1);
      assert.equal(notifications.length, 2);
      if (codex)
        process.emit({
          id: 'question',
          method: 'item/tool/requestUserInput',
          params: {
            questions: [{ id: 'choice', question: 'Какой компонент?' }],
          },
        });
      assert.equal((await read()).approvals.length, codex ? 2 : 1);
      if (codex)
        assert.deepEqual((await previews()).request, {
          version: 2,
          kind: 'input',
          preview: 'Какой компонент?',
        });
      assert.ok(
        !process.calls.some((m) => ['no-once', 'question'].includes(m.id)),
      );
      if (codex) {
        process.emit({
          method: 'serverRequest/resolved',
          params: { requestId: 'question' },
        });
        assert.deepEqual((await summary()).pendingRequest, firstRequest);
      }
      await assert.rejects(patch({ harnessEnabled: false }), { status: 409 });
      assert.equal(
        (await patch({ autoApprove: false })).data.autoApprove,
        false,
      );
      process.emit(permission('manual', codex));
      assert.ok((await read()).approvals.some((a) => a.id === 'manual'));
      assert.ok(!process.calls.some((m) => m.id === 'manual'));
      const enabledWhileWaiting = await patch({
        autoApprove: true,
        confirmAutoApprove: true,
      });
      assert.equal(enabledWhileWaiting.data.autoApprove, true);
      assert.equal(enabledWhileWaiting.data.status, 'approval');
      assert.deepEqual((await read()).approvals.map((a) => a.id), [
        'no-once',
        'manual',
      ]);
      assert.ok(!process.calls.some((m) => m.id === 'manual'));
      process.emit(permission('auto-again', codex));
      assert.deepEqual(
        process.calls.find((m) => m.id === 'auto-again').result,
        codex
          ? { decision: 'accept' }
          : { outcome: { outcome: 'selected', optionId: 'once' } },
      );
      await patch({ autoApprove: false });

      process.emit(
        codex
          ? {
              method: 'item/completed',
              params: {
                threadId: 'native-chat',
                turnId: 'native-turn',
                item: {
                  type: 'commandExecution',
                  id: 'tool',
                  exitCode: 0,
                  aggregatedOutput: toolOutput,
                },
              },
            }
          : {
              method: 'session/update',
              params: {
                sessionId: 'native-chat',
                update: {
                  sessionUpdate: 'tool_call_update',
                  toolCallId: 'tool',
                  status: 'completed',
                  rawOutput: toolOutput,
                },
              },
            },
      );
      deliver(process, 'Готово.' + report(lesson), 'first-assistant');
      assert.equal((await read()).replyVersion, undefined);
      assert.ok(notifications.every(({ notice }) => notice.kind !== 'reply'));
      const firstResult = await finish(process, first);
      assert.equal(firstResult.replyVersion, 1);
      assert.equal((await request('')).data.sessions[0].replyVersion, 1);
      assert.equal((await summary()).replyPreview, undefined);
      assert.deepEqual((await previews()).reply, {
        version: 1,
        preview: 'Готово.',
      });
      assert.equal(notifications.at(-2).notice.preview, 'Готово.');
      assert.equal(
        notifications.at(-2).encrypted.headers['Content-Encoding'],
        'aes128gcm',
      );
      assert.equal(
        notifications.at(-2).encrypted.body.includes(Buffer.from('Готово.')),
        false,
      );
      assert.equal(
        store.list('settings').find((item) => item.id === session.id)
          .replyPreview,
        undefined,
      );
      assert.equal(
        (await request('')).data.sessions[0].pendingRequest,
        undefined,
      );
      assert.deepEqual(
        firstResult.messages
          .filter((m) => m.role === 'user')
          .map((m) => m.content),
        [firstTask],
      );
      assert.equal(
        firstResult.messages.find((m) => m.role === 'assistant').content,
        'Готово.',
      );
      assert.ok(
        firstResult.messages.some(
          (m) => m.content === 'Автоматически одобрено действий · 2',
        ),
      );
      assert.deepEqual(
        store.get('settings', session.id).secret.harnessMemory.lessons,
        [lesson],
      );

      process.events.emit('close', 0);
      await request(url + '/message', 'POST', { message: 'Проверь снова' });
      process = processes.at(-1);
      const second = await pending(process);
      assert.ok(promptText(second).includes(lesson));
      assert.ok(
        process.calls.some(
          (m) => m.method === (codex ? 'thread/resume' : 'session/load'),
        ),
      );
      deliver(
        process,
        'Проверил.' + report('Наблюдение без свежего подтверждения'),
        'second-assistant',
      );
      const notificationCount = notifications.length;
      ownerActive = false;
      assert.equal((await finish(process, second)).replyVersion, 2);
      assert.equal(notifications.length, notificationCount);
      assert.deepEqual(
        store.get('settings', session.id).secret.harnessMemory.lessons,
        [lesson],
      );

      assert.equal(
        (await patch({ harnessEnabled: false })).data.harnessEnabled,
        false,
      );
      await request(url + '/message', 'POST', { message: 'Обычная задача' });
      const ordinary = await pending(process, 1);
      assert.equal(promptText(ordinary), 'Обычная задача');
      assert.equal((await finish(process, ordinary)).replyVersion, 2);

      if (codex) {
        await patch({ harnessEnabled: true });
        await request(url + '/message', 'POST', {
          message: '/services Оформи демо',
        });
        const drafting = await pending(process, 2);
        assert.deepEqual(
          visibleServiceChatInput(unwrapHarnessInput(promptText(drafting))),
          {
            command: '/services',
            content: 'Оформи демо',
          },
        );
        deliver(
          process,
          'Черновик.' +
            report('Наблюдение без вывода') +
            '\n\n```mayplane-services\n{"services":[{"name":"Demo","sources":[]}]}\n```',
          'service-assistant',
        );
        assert.equal(
          (await finish(process, drafting)).serviceBatches[0].cards[0].fields
            .name,
          'Demo',
        );
      }
    });
});

test('manual approvals use advertised choices and keep permission grants turn-scoped', async (t) => {
  for (const provider of ['codex', 'claude', 'opencode'])
    await t.test(provider, async (t) => {
      const { request, session, processes } = await fixture(t, provider);
      const url = '/sessions/' + session.id;
      const codex = provider === 'codex';
      const prompt = codex ? 'turn/start' : 'session/prompt';
      await request(url + '/message', 'POST', { message: 'Check the project' });
      const timeout = AbortSignal.timeout(5000);
      while (!processes[0]?.calls.some(({ method }) => method === prompt)) {
        timeout.throwIfAborted();
        await new Promise(setImmediate);
      }
      const process = processes[0];
      process.emit(permission('manual', codex));
      const [pending] = (await request(url)).data.approvals;
      const allowed = codex ? 'acceptForSession' : 'always';
      assert.ok(pending.choices.some(({ value }) => value === allowed));
      await assert.rejects(request(url + '/approval', 'POST', {
        id: pending.id, version: pending.version + 1, decision: allowed,
      }), { status: 409 });
      await assert.rejects(request(url + '/approval', 'POST', {
        id: pending.id, version: pending.version, decision: 'not-offered',
      }), { status: 400 });
      if (!codex)
        await assert.rejects(request(url + '/approval', 'POST', {
          id: pending.id, version: pending.version, decision: allowed,
        }), { status: 400 });
      await request(url + '/approval', 'POST', {
        id: pending.id, version: pending.version, decision: allowed,
        ...(!codex ? { confirmPersistent: true } : {}),
      });
      assert.deepEqual(process.calls.find(({ id }) => id === 'manual').result,
        codex ? { decision: allowed } : { outcome: { outcome: 'selected', optionId: allowed } });
      if (codex) {
        const permissions = { network: { enabled: true } };
        process.emit({ id: 'grant', method: 'item/permissions/requestApproval',
          params: { threadId: 'native-chat', turnId: 'native-turn', permissions } });
        const [grant] = (await request(url)).data.approvals;
        assert.deepEqual(grant.choices.map(({ value }) => value), ['decline', 'accept']);
        await request(url + '/approval', 'POST', { id: grant.id, decision: 'accept' });
        assert.deepEqual(process.calls.find(({ id }) => id === 'grant').result, { permissions, scope: 'turn' });
      }
      assert.deepEqual((await request(url)).data.approvals, []);
      await request(url + '/stop', 'POST');
    });
});

test('editing starts a new native chat with text before the selected message', async (t) => {
  for (const provider of ['codex', 'claude', 'opencode'])
    await t.test(provider, async (t) => {
      const { request, session, store, processes } = await fixture(t, provider);
      const original = store.get('settings', session.id);
      original.nativeId = 'original-native-session';
      original.autoApprove = true;
      original.secret.messages = [
        { id: 'first', role: 'user', content: 'Earlier question' },
        { id: 'result', role: 'tool', content: 'Raw tool output' },
        { id: 'reply', role: 'assistant', content: 'Earlier answer' },
        { id: 'edited', role: 'user', content: 'Original request' },
        { id: 'later', role: 'assistant', content: 'Later answer' },
      ].map((message) => ({ ...message, createdAt: session.createdAt }));
      store.save('settings', original);
      await assert.rejects(request('/sessions/' + session.id + '/fork', 'POST', { messageId: 'reply' }), { status: 404 });
      const { data: fork, status } = await request('/sessions/' + session.id + '/fork', 'POST', { messageId: 'edited' });
      const url = '/sessions/' + fork.id;
      assert.equal(status, 201);
      assert.equal(fork.provider, provider);
      assert.notEqual(fork.autoApprove, true);
      assert.deepEqual((await request(url)).data.messages.map(({ content }) => content), ['Earlier question', 'Earlier answer']);
      assert.deepEqual((await request('/sessions/' + session.id)).data.messages, original.secret.messages);
      await request(url + '/message', 'POST', { message: 'Revised request' });
      const codex = provider === 'codex';
      const promptMethod = codex ? 'turn/start' : 'session/prompt';
      const timeout = AbortSignal.timeout(5000);
      let prompt;
      while (!(prompt = processes[0]?.calls.find(({ method }) => method === promptMethod))) {
        timeout.throwIfAborted();
        await new Promise(setImmediate);
      }
      assert.ok(processes[0].calls.some(({ method }) => method === (codex ? 'thread/start' : 'session/new')));
      const input = (prompt.params.input || prompt.params.prompt)[0].text;
      assert.match(input, /Earlier question.*Earlier answer/s);
      assert.match(input, /Current request:\s+Revised request/);
      assert.doesNotMatch(input, /Raw tool output|Original request|Later answer/);
      assert.equal((await request(url)).data.messages.at(-1).content, 'Revised request');
      await request(url + '/stop', 'POST');
    });
});

test('MCP auto-approval selects only one-time ACP actions on the approved turn', async (t) => {
  for (const provider of ['claude', 'opencode'])
    await t.test(provider, async (t) => {
      const { session, mcp, processes, request, store } = await fixture(t, provider, undefined, {
        nativeModes: true, transport: 'connector',
      });
      const connection = { id: randomUUID(), name: 'External agent', check() {} };
      const chat = await mcp.dispatch('sessions', 'POST', {
        machineId: session.machineId, provider, accountId: null,
        agentMode: provider === 'claude' ? 'default' : 'plan',
      }, connection);
      const url = '/sessions/' + chat.id;
      const read = () => store.get('settings', chat.id);
      const until = async (condition) => {
        const timeout = AbortSignal.timeout(5000);
        while (!condition()) {
          timeout.throwIfAborted();
          await new Promise(setImmediate);
        }
      };
      await mcp.dispatch('sessions/' + chat.id + '/message', 'POST', { message: 'Inspect the change' }, {
        ...connection, turn: { connectionId: connection.id, autoApprove: true, checkActive() {} },
      });
      const prompts = () => processes.at(-1)?.calls.filter((m) => m.method === 'session/prompt');
      await until(() => prompts()?.length === 1);
      const agent = processes.at(-1);
      agent.emit(permission('eligible', false));
      assert.deepEqual(agent.calls.filter((m) => m.id === 'eligible').map((m) => m.result), [
        { outcome: { outcome: 'selected', optionId: 'once' } },
      ]);
      assert.deepEqual(read().secret.approvals, []);

      const tagged = permission('tagged', false);
      tagged.params.toolCall = { _meta: provider === 'claude'
        ? { claudeCode: { toolName: 'AskUserQuestion' } }
        : { 'opencode/child-session': { id: 'child', title: 'Helper' } } };
      agent.emit(tagged);
      // Reusing the same pending RPC id with an eligible action must not
      // answer the original prompt automatically.
      agent.emit(permission('tagged', false));
      agent.emit(permission('persistent-only', false, false));
      const missing = permission('unidentified', false);
      delete missing.params.sessionId;
      agent.emit(missing);
      const pending = read().secret.approvals;
      assert.deepEqual(pending.map((a) => a.id), ['tagged', 'persistent-only', 'unidentified']);
      for (const { id, version } of pending) {
        assert.ok(!agent.calls.some((m) => m.id === id));
        await request(url + '/approval', 'POST', { id, version, decision: 'no' });
      }
      agent.reply(prompts()[0].id, { stopReason: 'end_turn' });
      await until(() => read().status === 'idle');
      assert.equal(read().mcpAutoApprove, undefined);
      assert.equal(read().mcpTurnId, undefined);
      assert.notEqual(read().autoApprove, true);

      await request(url + '/message', 'POST', { message: 'Owner follow-up' });
      await until(() => prompts()?.length === 2);
      agent.emit(permission('manual', false));
      assert.deepEqual(read().secret.approvals.map((a) => a.id), ['manual']);
      assert.ok(!agent.calls.some((m) => m.id === 'manual'));
      await request(url + '/stop', 'POST');
    });
});

test('MCP validates live ACP modes and model before prompting and interrupts permission bypass', async (t) => {
  const acp = {};
  const { session, mcp, processes, store } = await fixture(t, 'claude', undefined, {
    nativeModes: true, transport: 'connector', acp,
  });
  const { machineId, provider } = session;
  const connection = { id: randomUUID(), name: 'External agent', check() {} };
  const invoke = (path, body = {}) => mcp.dispatch(path, 'POST', body, connection);
  const create = (agentMode) => invoke('sessions', {
    machineId, provider, agentMode, accountId: null, model: 'native-model',
  });
  const send = (s) => invoke(`sessions/${s.id}/message`, { message: 'Inspect the change' });
  const prompts = () => processes.flatMap((p) => p.calls.filter(({ method }) => method === 'session/prompt'));
  const until = async (condition) => {
    const timeout = AbortSignal.timeout(5000);
    while (!condition()) {
      timeout.throwIfAborted();
      await new Promise(setImmediate);
    }
  };
  const catalog = await invoke(`machines/${machineId}/agents/${provider}/models`);
  assert.deepEqual(catalog.agentModes, ['default', 'plan']);
  for (const mode of ['auto', 'bypassPermissions', 'acceptEdits', 'custom'])
    await assert.rejects(create(mode), { status: 403 });

  acp.initialMode = 'bypassPermissions';
  await assert.rejects(send(await create()), { status: 403 });
  acp.initialMode = 'default';
  acp.modelAfterMode = 'other-model';
  await assert.rejects(send(await create('plan')), { status: 409 });
  assert.equal(prompts().length, 0);

  delete acp.modelAfterMode;
  const chat = await create('plan');
  assert.equal(chat.agentMode, 'plan');
  await send(chat);
  await until(() => prompts().length === 1);
  const runtime = processes.at(-1);
  const selection = runtime.calls.find(({ method }) => method === 'session/set_config_option');
  assert.deepEqual(selection.params, { sessionId: 'native-chat', configId: 'native-mode', value: 'plan' });
  assert.equal(prompts()[0].params.prompt[0].text, 'Inspect the change');
  runtime.reply(prompts()[0].id, { stopReason: 'end_turn' });
  const status = () => store.get('settings', chat.id).status;
  await until(() => status() === 'idle');
  await send(chat);
  await until(() => prompts().length === 2);
  runtime.emit({ method: 'session/update', params: {
    sessionId: 'native-chat',
    update: { sessionUpdate: 'current_mode_update', currentModeId: 'auto' },
  } });
  await until(() => status() === 'interrupted');
  assert.equal(store.get('settings', chat.id).agentMode, 'plan');

  const second = await create('plan');
  await send(second);
  await until(() => prompts().length === 3);
  processes.at(-1).emit({ method: 'session/update', params: {
    sessionId: 'native-chat',
    update: { sessionUpdate: 'config_option_update', configOptions: [
      { id: 'native-mode', category: 'mode', type: 'select', currentValue: 'plan' },
      { id: 'native-model', category: 'model', type: 'select', currentValue: 'other-model' },
    ] },
  } });
  await until(() => store.get('settings', second.id).status === 'interrupted');
});

test('native mode selection uses ACP settings or Codex collaboration mode without sending a slash prompt', async (t) => {
  for (const provider of ['codex', 'claude', 'opencode'])
    await t.test(provider, async (t) => {
      const { request, session, processes } = await fixture(t, provider, undefined, { nativeModes: true });
      const url = '/sessions/' + session.id;
      const discovery = await request(url + '/modes', 'POST');
      assert.equal(discovery.data.current, 'default');
      assert.ok(discovery.data.options.some(({ id }) => id === 'plan'));
      await assert.rejects(request(url + '/modes', 'POST', { modeId: 'made-up' }), { status: 409 });
      if (provider === 'claude') {
        assert.ok(discovery.data.options.some(({ id }) => id === 'auto'));
        assert.equal(discovery.data.options.find(({ id }) => id === 'bypassPermissions').dangerous, true);
        await assert.rejects(request(url + '/modes', 'POST', { modeId: 'bypassPermissions' }), { status: 400 });
      }
      const selected = await request(url + '/modes', 'POST', { modeId: 'plan' });
      assert.equal(selected.data.current, 'plan');
      const detail = (await request(url)).data;
      assert.equal(detail.agentMode, 'plan');
      assert.equal(detail.autoApprove, undefined);
      assert.deepEqual(detail.messages, []);
      await request(url + '/message', 'POST', { message: 'Plan the change' });
      const codex = provider === 'codex';
      const method = codex ? 'turn/start' : 'session/prompt';
      const timeout = AbortSignal.timeout(5000);
      let prompt;
      while (!(prompt = processes.at(-1)?.calls.find((call) => call.method === method))) {
        timeout.throwIfAborted();
        await new Promise(setImmediate);
      }
      if (codex) {
        assert.deepEqual(prompt.params.collaborationMode, {
          mode: 'plan',
          settings: { model: 'native-model', reasoning_effort: 'medium', developer_instructions: null },
        });
        assert.equal(prompt.params.input[0].text, 'Plan the change');
        const last = processes.at(-1);
        last.emit({ id: 'plan-question', method: 'tool/requestUserInput', params: {
          threadId: 'native-chat', turnId: 'native-turn',
          questions: [{ id: 'scope', question: 'Which files should the plan cover?' }],
        } });
        const [question] = (await request(url)).data.approvals;
        assert.equal(question.kind, 'input');
        await request(url + '/approval', 'POST', { id: question.id, answers: { scope: 'Docs only' } });
        assert.deepEqual(last.calls.find(({ id }) => id === 'plan-question').result, {
          answers: { scope: { answers: ['Docs only'] } },
        });
      } else {
        const last = processes.at(-1);
        const change = last.calls.find(({ method }) => method === (
          provider === 'claude' ? 'session/set_config_option' : 'session/set_mode'));
        assert.deepEqual(change.params, {
          sessionId: 'native-chat',
          ...(provider === 'claude' ? { configId: 'native-mode', value: 'plan' } : { modeId: 'plan' }),
        });
        assert.equal(prompt.params.prompt[0].text, 'Plan the change');
        last.emit({ method: 'session/update', params: {
          sessionId: 'native-chat',
          update: provider === 'claude' ? {
            sessionUpdate: 'config_option_update',
            configOptions: [{ id: 'native-mode', type: 'select', category: 'mode',
              currentValue: 'default', options: [{ value: 'default', name: 'Manual' }] }],
          } : { sessionUpdate: 'current_mode_update', currentModeId: 'default' },
        } });
        assert.equal((await request(url)).data.agentMode, 'default');
      }
      await assert.rejects(request(url + '/modes', 'POST', { modeId: 'default' }), { status: 409 });
      await request(url + '/stop', 'POST');
    });
});
