import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { createHub } from '../runner/hub.mjs';
import { createMcpAccess } from '../runner/mcp-access.mjs';
import { connectionRules, visibleTools } from '../runner/mcp-catalog.mjs';
import { openStore } from '../runner/store.mjs';

// Exercise the real session lifecycle and AgentRpc framing without a model,
// paid account, local CLI, network listener or commands on a target machine.
function codex(calls, { secondCommand, unboundFirst, response } = {}) {
  const events = new EventEmitter();
  const input = new PassThrough();
  const stdout = new PassThrough();
  const emit = (packet) => stdout.write(JSON.stringify(packet) + '\n');
  const threadId = 'fake-native-thread';
  let turn = 0;
  const request = (id) =>
    setImmediate(() =>
      emit({
        id,
        method: 'item/commandExecution/requestApproval',
        params: {
          threadId,
          turnId:
            unboundFirst && id === 'request-' + turn
              ? undefined
              : 'turn-' + turn,
          command: 'git status --short',
        },
      }),
    );
  input.on('data', (bytes) => {
    const packet = JSON.parse(bytes.toString());
    calls.push(packet);
    const reply = (result) =>
      setImmediate(() => emit({ id: packet.id, result }));
    switch (packet.method) {
      case 'initialize':
        return reply({});
      case 'account/read':
        return reply({ requiresOpenaiAuth: false });
      case 'account/login/start':
        return reply({ type: 'apiKey' });
      case 'model/list':
        return reply({
          data: [
            { id: 'private-default', isDefault: true },
            {
              id: 'selected',
              description: 'private CLI metadata',
              supportedReasoningEfforts: [
                { reasoningEffort: 'high' },
                { reasoningEffort: 'low' },
              ],
              defaultReasoningEffort: 'low',
            },
            { id: 'fixture-machine-key' },
          ],
        });
      case 'collaborationMode/list':
        return reply({
          data: [
            { mode: 'default' },
            { mode: 'plan' },
            { mode: 'bypassPermissions' },
          ],
        });
      case 'thread/start':
      case 'thread/resume':
        return reply({ thread: { id: threadId } });
      case 'turn/start': {
        const turnId = 'turn-' + ++turn;
        reply({ turn: { id: turnId } });
        return request('request-' + turn);
      }
      case 'turn/interrupt':
        return reply({});
      default:
        if (!packet.method && packet.result?.decision === 'accept') {
          if (secondCommand && packet.id === 'request-' + turn)
            return request('next-' + turn);
          const turnId = 'turn-' + turn;
          setImmediate(() => {
            emit({
              method: 'item/completed',
              params: {
                threadId,
                turnId,
                item: {
                  type: 'commandExecution',
                  id: 'cmd-' + turn,
                  command: 'git status --short',
                  aggregatedOutput: 'private-tool-output',
                  status: 'completed',
                  exitCode: 0,
                },
              },
            });
            emit({
              method: 'item/agentMessage/delta',
              params: {
                threadId,
                turnId,
                itemId: 'reply-' + turn,
                delta:
                  response?.(turn) ??
                  'Ready. Bearer fake-client-key fixture-machine-key',
              },
            });
            emit({
              method: 'turn/completed',
              params: { threadId, turn: { id: turnId, status: 'completed' } },
            });
          });
        }
    }
  });
  return {
    input,
    stdout,
    stderr: new PassThrough(),
    events,
    close() {
      events.emit('close', 0);
    },
  };
}

async function fixture(t, { grantActive, agent, ...options } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mayplane-mcp-delegate-'));
  const store = openStore(dir, randomBytes(32));
  const machineId = randomUUID();
  store.save(
    'servers',
    {
      id: machineId,
      name: 'Dev',
      platform: 'linux',
      transport: 'connector',
      status: 'offline',
    },
    { connectorToken: 'fixture-machine-key' },
  );
  const calls = [];
  const hub = createHub(new EventEmitter(), store, {
    ...options,
    openProcess: async (machine, options) => {
      assert.equal(machine.id, machineId);
      if (options.operation === 'profile-clear') {
        const proc = codex(calls);
        setImmediate(() => proc.close());
        return proc;
      }
      assert.equal(options.operation, 'agent');
      assert.equal(options.provider, 'codex');
      return codex(calls, agent);
    },
  });
  const access = createMcpAccess({
    store,
    hub: hub.mcp,
    grantActive,
    ownerVersion: () => 1,
    panelUrl: () => 'https://panel.example',
  });
  t.after(() => {
    access.close();
    hub.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const owner = async (path, body, method = body ? 'POST' : 'GET') => {
    let response;
    const ok = await hub.handle(
      '/api/hub' + path,
      method,
      body || {},
      (value) => {
        response = value;
      },
    );
    assert.equal(ok, true);
    return response;
  };
  const { id: projectId } = await owner('/projects', {
    machineId,
    name: 'Checkout',
    path: '/srv/checkout',
  });
  const connection = (name, agentPolicies) =>
    access.create({ name, mode: 'ask', machineIds: [machineId], agentPolicies })
      .connection;
  const external = connection('External planner');
  const call = (tool, args) => access.call(external, tool, args);
  const poll = ({ operationId }) => call('get_operation', { operationId });
  const approve = async (pending) => {
    assert.equal(pending.status, 'pending');
    const result = await access.decide(pending.operationId, {
      decision: 'accept',
    });
    assert.equal(result.status, 'completed', JSON.stringify(result));
    return poll(pending);
  };
  const task = {
    projectId,
    provider: 'codex',
    message: 'Check the repo and report progress',
    mode: 'read-only',
  };
  return {
    calls,
    store,
    machineId,
    access,
    task,
    owner,
    call,
    poll,
    approve,
    connection,
    external,
  };
}

async function oauthFixture(t, options) {
  const grants = new Map();
  const fixtureData = await fixture(t, {
    ...options,
    grantActive: (id, connectionId) => grants.get(id) === connectionId,
  });
  const { access, external } = fixtureData;
  const addSession = () => {
    const grantId = randomUUID();
    grants.set(grantId, external.id);
    return {
      grantId,
      call: (tool, args = {}) =>
        access.call({ ...external, grantId }, tool, args),
      poll: ({ operationId }) =>
        access.call({ ...external, grantId }, 'get_operation', { operationId }),
    };
  };
  return { ...fixtureData, first: addSession(), second: addSession(), grants };
}

test('OAuth sessions sharing a connection do not share requests, results or temporary decisions', async (t) => {
  const { access, first, second, call, poll } = await oauthFixture(t);
  const a = await first.call('list_chats');
  const b = await second.call('list_chats');
  const direct = await call('list_chats', {});
  assert.equal(new Set([a, b, direct].map((x) => x.operationId)).size, 3);
  assert.equal((await first.call('list_chats')).operationId, a.operationId);
  assert.equal(access.pendingCount(), 3);
  await assert.rejects(second.poll(a), { status: 404 });
  await assert.rejects(first.poll(direct), { status: 404 });
  await assert.rejects(poll(b), { status: 404 });
  await access.decide(a.operationId, { decision: 'accept', minutes: 30 });
  assert.equal((await first.poll(a)).status, 'completed');
  await assert.rejects(second.poll(a), { status: 404 });
  await assert.rejects(poll(a), { status: 404 });
  await access.decide(b.operationId, { decision: 'decline' });
  await access.decide(direct.operationId, { decision: 'decline' });
  assert.equal((await first.call('list_chats')).status, 'completed');
  assert.equal((await second.call('list_chats')).status, 'pending');
  assert.equal((await call('list_chats', {})).status, 'pending');
});

test('OAuth grant owns delegated chats across access token refresh and cannot adopt legacy tasks', async (t) => {
  const {
    access,
    first,
    second,
    external,
    call,
    approve,
    task,
    store,
    grants,
  } = await oauthFixture(t);
  const pending = await first.call('create_task', task);
  const other = await second.call('create_task', task);
  await access.decide(pending.operationId, {
    decision: 'accept',
    grantId: second.grantId,
  });
  const response = await first.poll(pending);
  const { chatId } = response;
  assert.ok(chatId);
  assert.equal(store.get('settings', chatId).mcpGrantId, first.grantId);
  assert.ok(!JSON.stringify(response).includes(first.grantId));
  const renewed = { ...access.connection(external.id), grantId: first.grantId };
  await until(
    () => access.call(renewed, 'get_task_status', { chatId }),
    (s) => s.awaitingOwner,
  );
  assert.equal((await first.call('list_agents')).tasks.items[0].chatId, chatId);
  assert.equal((await second.call('list_agents')).tasks.total, 0);
  assert.equal((await call('list_agents', {})).tasks.total, 0);
  for (const [tool, args] of [
    ['get_task_status', { chatId }],
    ['get_task_result', { chatId }],
    ['send_message', { chatId, message: 'Continue' }],
    ['cancel_task', { chatId }],
  ]) {
    await assert.rejects(second.call(tool, args), { status: 403 });
    await assert.rejects(call(tool, args), { status: 403 });
  }
  const legacy = await approve(await call('create_task', task));
  await assert.rejects(
    first.call('get_task_status', { chatId: legacy.chatId }),
    { status: 403 },
  );
  // Reading another chat still uses the separate, owner-controlled chats rule.
  const read = await second.call('get_chat_messages', { chatId });
  assert.equal(read.status, 'pending');
  const stop = await first.call('cancel_task', { chatId });
  grants.delete(first.grantId);
  access.cancelGrant(first.grantId);
  await assert.rejects(
    access.decide(stop.operationId, { decision: 'accept' }),
    { status: 409 },
  );
  await assert.rejects(first.poll(pending), { status: 403 });
  assert.equal((await second.poll(other)).status, 'pending');
  assert.equal((await second.poll(read)).status, 'pending');
  assert.equal(
    (await call('get_task_status', { chatId: legacy.chatId })).chatId,
    legacy.chatId,
  );
  assert.equal(
    (await access.decide(other.operationId, { decision: 'accept' })).status,
    'completed',
  );
});

test('a grant expiring before approval or being revoked during work blocks only that grant', async (t) => {
  const started = Promise.withResolvers(),
    home = Promise.withResolvers();
  const {
    access,
    first,
    second,
    grants,
    machineId: serverId,
    calls,
  } = await oauthFixture(t, {
    resolveHome() {
      started.resolve();
      return home.promise;
    },
  });
  const scope = { serverId, provider: 'codex' };
  const expired = await first.call('list_models', scope);
  const pending = await second.call('list_models', scope);
  grants.delete(first.grantId);
  await assert.rejects(
    access.decide(expired.operationId, { decision: 'accept' }),
    { status: 409 },
  );
  assert.equal(access.pendingCount(), 1);
  const decision = access.decide(pending.operationId, { decision: 'accept' });
  await started.promise;
  access.cancelGrant(second.grantId);
  home.resolve('/srv/user');
  assert.equal((await decision).status, 'failed');
  assert.equal(calls.length, 0);
});

async function until(read, check) {
  const end = Date.now() + 5000;
  let value;
  do {
    value = await read();
    if (check(value)) return value;
    await sleep(10);
  } while (Date.now() < end);
  assert.fail('Unexpected final state ' + JSON.stringify(value));
}

test('delegated tasks are real project chats with distinct owner, native and result approvals', async (t) => {
  const {
    calls,
    access,
    task,
    owner,
    call,
    poll,
    approve,
    external,
    connection,
  } = await fixture(t);
  const pending = await call('create_task', task);
  assert.equal((await poll(pending)).status, 'pending');
  assert.equal(calls.length, 0);
  assert.equal((await owner('')).sessions.length, 0);
  const request = access.snapshot().approvals[0];
  assert.equal(request.connectionId, external.id);
  assert.equal(request.allowTemporary, false);
  assert.match(request.details, /\/srv\/checkout/);
  assert.match(request.details, /Check the repo/);
  assert.doesNotMatch(JSON.stringify(request), /fixture-machine-key/);
  assert.equal(
    (await call('create_task', task)).operationId,
    pending.operationId,
  );
  const created = await approve(pending);
  assert.equal(created.status, 'completed');
  const { chatId } = created;
  assert.ok(chatId);
  assert.equal(created.result.chatId, chatId);
  assert.equal(created.result.projectId, task.projectId);
  assert.equal(created.panelUrl, 'https://panel.example/#chat=' + chatId);

  const status = () => call('get_task_status', { chatId });
  const waiting = await until(status, (x) => x.awaitingOwner);
  assert.equal(waiting.status, 'approval');
  assert.doesNotMatch(
    JSON.stringify(waiting),
    /git status|request-1|fixture-machine-key/,
  );
  const path = '/sessions/' + chatId;
  const snapshot = await owner('');
  assert.equal(snapshot.sessions.length, 1);
  const chat = snapshot.sessions[0];
  assert.equal(chat.id, chatId);
  assert.equal(chat.projectId, task.projectId);
  assert.equal(chat.mcpConnectionName, external.name);
  assert.equal(chat.status, 'approval');
  assert.equal((await owner(path)).messages[0].content, task.message);
  assert.equal(
    calls.find((x) => x.method === 'thread/start').params.sandbox,
    'read-only',
  );
  assert.equal(
    calls.find((x) => x.method === 'turn/start').params.input[0].text,
    task.message,
  );
  assert.equal((await call('list_agents', {})).tasks.items[0].chatId, chatId);
  const native = access.snapshot().nativeApprovals;
  assert.equal(native.length, 1);
  assert.equal(native[0].sessionId, chatId);
  const approval = native[0].approvals[0];
  assert.equal(approval.params.command, 'git status --short');
  await assert.rejects(call('approve_action', { chatId, decision: 'accept' }));
  const other = connection('Other client');
  for (const name of [
    'get_task_status',
    'get_task_result',
    'cancel_task',
    'send_message',
  ]) {
    await assert.rejects(
      access.call(other, name, {
        chatId,
        ...(name === 'send_message' ? { message: 'Continue' } : {}),
      }),
    );
  }
  assert.ok(!calls.some((x) => x.id === approval.id));
  await owner(path + '/approval', {
    id: approval.id,
    version: approval.version,
    decision: 'accept',
  });
  await until(status, (x) => x.status === 'idle');
  assert.equal(access.snapshot().nativeApprovals.length, 0);
  const detail = await owner(path);
  assert.ok(
    detail.messages.some(
      (x) => x.role === 'tool' && x.content.includes('private-tool-output'),
    ),
  );
  assert.ok(
    detail.messages.some(
      (x) => x.role === 'assistant' && x.content.includes('Ready.'),
    ),
  );

  const read = await call('get_task_result', { chatId });
  assert.equal(read.status, 'pending');
  assert.equal(read.result, undefined);
  const completed = await approve(read);
  assert.equal(completed.result.messages.length, 1);
  assert.match(completed.result.messages[0].content, /Ready\./);
  assert.doesNotMatch(
    JSON.stringify(completed),
    /private-tool-output|fixture-machine-key|fake-client-key|git status|Check the repo/,
  );

  await assert.rejects(call('send_message', { chatId, message: '/compact' }));
  const next = await call('send_message', { chatId, message: 'Check again' });
  assert.equal(calls.filter((x) => x.method === 'turn/start').length, 1);
  assert.equal((await approve(next)).chatId, chatId);
  await until(status, (x) => x.awaitingOwner);
  assert.equal((await owner('')).sessions.length, 1);
  assert.equal(
    (await owner(path)).messages.filter((x) => x.role === 'user').at(-1)
      .content,
    'Check again',
  );
  const stop = await call('cancel_task', { chatId });
  assert.equal((await status()).status, 'approval');
  await approve(stop);
  assert.equal((await status()).status, 'interrupted');
  assert.equal((await owner(path)).mcpTurnId, undefined);
  assert.ok(
    calls.some(
      (x) => x.method === 'turn/interrupt' && x.params.turnId === 'turn-2',
    ),
  );
  assert.equal(access.snapshot().nativeApprovals.length, 0);
});

test('with delegation set to ask, only the owner can grant turn auto-approval', async (t) => {
  const { task, access, call, calls } = await fixture(t);
  for (const field of ['autoApprove', 'autoApproveTurn', 'mcpAutoApprove'])
    await assert.rejects(call('create_task', { ...task, [field]: true }));
  const pending = await call('create_task', task);
  for (const decision of [
    { decision: 'decline', autoApproveTurn: true },
    { decision: 'accept', autoApproveTurn: 'true' },
    { decision: 'accept', autoApproveTurn: true, minutes: 30 },
  ])
    await assert.rejects(access.decide(pending.operationId, decision));
  const models = await call('list_models', {
    projectId: task.projectId,
    provider: task.provider,
  });
  const request = access
    .snapshot()
    .approvals.find((x) => x.id === models.operationId);
  assert.notEqual(request.allowAutoApproveTurn, true);
  await assert.rejects(
    access.decide(models.operationId, {
      decision: 'accept',
      autoApproveTurn: true,
    }),
  );
  assert.equal(access.pendingCount(), 2);
  assert.equal(calls.length, 0);
});

function waitForChat(owner, path, ...statuses) {
  return until(
    () => owner(path),
    (x) => statuses.includes(x.status),
  );
}

function automaticConnection({ access, machineId }, options = {}) {
  return access.create({
    name: 'Trusted planner',
    machineIds: [machineId],
    mode: 'custom',
    rules: { ...connectionRules('ask'), delegate: 'auto' },
    ...options,
  }).connection;
}

test('automatic delegation starts, continues and cancels scoped tasks without granting native approvals', async (t) => {
  const f = await fixture(t);
  const { task, access, owner, calls, machineId } = f;
  const c = automaticConnection(f, {
    agentPolicies: [
      {
        serverId: machineId,
        provider: 'codex',
        accountId: 'native',
        models: ['selected'],
      },
    ],
  });
  const call = (tool, args) => access.call(c, tool, args);
  const args = { ...task, model: 'selected' };
  await assert.rejects(call('create_task', task));
  await assert.rejects(call('create_task', { ...args, autoApproveTurn: true }));
  assert.equal(calls.length, 0);
  const catalog = await call('list_models', {
    projectId: task.projectId,
    provider: task.provider,
  });
  assert.equal(catalog.status, 'completed');
  assert.deepEqual(
    catalog.result.items.map((m) => m.id),
    ['selected'],
  );
  const started = await call('create_task', args);
  assert.equal(started.status, 'completed');
  assert.equal(started.approvalUrl, undefined);
  const { chatId } = started;
  const path = '/sessions/' + chatId;
  const waiting = await waitForChat(owner, path, 'approval', 'idle');
  assert.equal(waiting.status, 'approval');
  assert.equal(waiting.approvals[0].id, 'request-1');
  assert.notEqual(waiting.mcpAutoApprove, true);
  assert.equal(access.pendingCount(), 0);
  assert.equal(access.snapshot().nativeApprovals.length, 1);
  const { id, version } = waiting.approvals[0];
  await owner(path + '/approval', { id, version, decision: 'accept' });
  await waitForChat(owner, path, 'idle');
  const followup = { chatId, message: 'Continue' };
  await assert.rejects(
    call('send_message', { ...followup, autoApproveTurn: true }),
  );
  assert.equal((await call('send_message', followup)).status, 'completed');
  await waitForChat(owner, path, 'approval');
  assert.equal((await call('cancel_task', { chatId })).status, 'completed');
  await waitForChat(owner, path, 'interrupted');
  assert.ok(calls.some((x) => x.method === 'turn/interrupt'));
  assert.equal(access.pendingCount(), 0);
  assert.equal((await call('get_chat_messages', { chatId })).status, 'pending');
});

test('only opted-in connections advertise or accept per-turn auto-approval on task tools', async (t) => {
  const f = await fixture(t);
  const { task, access, calls, external } = f;
  const enabled = automaticConnection(f, { allowAgentAutoApprove: true });
  const disabled = automaticConnection(f, { allowAgentAutoApprove: false });
  // Listing a privileged connection must not mutate the catalog for others.
  for (const connection of [enabled, disabled, external, enabled]) {
    const tools = visibleTools(connection);
    for (const { name, inputSchema } of tools) {
      const property = inputSchema.properties.autoApproveTurn;
      if (
        connection === enabled &&
        ['create_task', 'send_message'].includes(name)
      ) {
        assert.equal(property?.type, 'boolean');
        assert.ok(!inputSchema.required.includes('autoApproveTurn'));
      } else assert.equal(property, undefined);
    }
  }
  for (const autoApproveTurn of ['true', 1, null, {}, []])
    await assert.rejects(
      access.call(enabled, 'create_task', { ...task, autoApproveTurn }),
    );
  for (const field of [
    'autoApprove',
    'allowAgentAutoApprove',
    'mcpAutoApprove',
    'automaticDelegation',
  ])
    await assert.rejects(
      access.call(enabled, 'create_task', { ...task, [field]: true }),
    );
  await assert.rejects(
    access.call(enabled, 'list_models', {
      projectId: task.projectId,
      provider: task.provider,
      autoApproveTurn: true,
    }),
  );
  await assert.rejects(
    access.call(disabled, 'create_task', { ...task, autoApproveTurn: true }),
  );
  assert.equal(calls.length, 0);
  assert.equal(access.pendingCount(), 0);
});

test('the external client can opt in for a single turn, with an owner-visible audit and no sticky permission', async (t) => {
  const f = await fixture(t);
  const { task, owner, access, calls } = f;
  const c = automaticConnection(f, { allowAgentAutoApprove: true });
  const call = (tool, args) => access.call(c, tool, args);
  const start = await call('create_task', { ...task, autoApproveTurn: true });
  const { chatId } = start;
  const path = '/sessions/' + chatId;
  async function checkTurn(operation, requestId) {
    assert.equal(operation.status, 'completed');
    assert.equal(operation.chatId, chatId);
    const detail = await waitForChat(owner, path, 'idle', 'approval');
    assert.equal(detail.status, 'idle');
    assert.equal(detail.mcpTurnId, undefined);
    assert.notEqual(detail.mcpAutoApprove, true);
    assert.notEqual(detail.autoApprove, true);
    assert.deepEqual(calls.find((x) => x.id === requestId)?.result, {
      decision: 'accept',
    });
    const item = access
      .snapshot()
      .history.find((x) => x.id === operation.operationId);
    assert.equal(item.automaticDelegation, true);
    assert.equal(item.autoApproveTurn, true);
    assert.equal(access.pendingCount(), 0);
  }
  await checkTurn(start, 'request-1');
  const followup = { chatId, message: 'Inspect the next change' };
  const manual = await call('send_message', followup);
  assert.equal(manual.status, 'completed');
  const waiting = await waitForChat(owner, path, 'approval', 'idle');
  assert.equal(waiting.status, 'approval');
  assert.notEqual(waiting.mcpAutoApprove, true);
  const record = access
    .snapshot()
    .history.find((x) => x.id === manual.operationId);
  assert.equal(record.automaticDelegation, true);
  assert.notEqual(record.autoApproveTurn, true);
  const { id, version } = waiting.approvals[0];
  await owner(path + '/approval', { id, version, decision: 'accept' });
  await waitForChat(owner, path, 'idle');
  await checkTurn(
    await call('send_message', { ...followup, autoApproveTurn: true }),
    'request-3',
  );
  await call('send_message', { ...followup, autoApproveTurn: false });
  const explicitOff = await waitForChat(owner, path, 'approval', 'idle');
  assert.equal(explicitOff.approvals[0]?.id, 'request-4');
  assert.equal(
    calls.some((x) => x.id === 'request-4'),
    false,
  );
});

test('disabling client auto-approval on an existing connection immediately removes it from active OAuth turns', async (t) => {
  const { task, access, first, second, external, owner, calls } =
    await oauthFixture(t, {
      agent: { secondCommand: true, unboundFirst: true },
    });
  const configure = (expectedRevision, allowAgentAutoApprove) =>
    access.updateDelegation(external.id, {
      delegate: 'auto',
      allowAgentAutoApprove,
      expectedRevision,
    });
  const pending = await first.call('create_task', task);
  assert.equal(pending.status, 'pending');
  await configure(external.delegationRevision ?? 0, true);
  const current = (session) => ({
    ...access.connection(external.id),
    grantId: session.grantId,
  });
  const previous = current(first);
  assert.equal(previous.delegationRevision, 1);
  assert.equal(access.pendingCount(), 0);
  assert.equal(
    (
      await access.call(previous, 'get_operation', {
        operationId: pending.operationId,
      })
    ).status,
    'expired',
  );
  await assert.rejects(
    access.decide(pending.operationId, { decision: 'accept' }),
    { status: 409 },
  );
  assert.equal(calls.length, 0);
  const { chatId } = await access.call(previous, 'create_task', {
    ...task,
    autoApproveTurn: true,
  });
  const path = '/sessions/' + chatId;
  const waiting = await waitForChat(owner, path, 'approval', 'idle');
  assert.equal(waiting.mcpAutoApprove, true);
  const status = () =>
    access.call(current(first), 'get_task_status', { chatId });
  assert.equal((await status()).autoApproveTurn, true);
  const followup = { chatId, message: 'Continue', autoApproveTurn: true };
  await assert.rejects(access.call(current(second), 'send_message', followup), {
    status: 403,
  });
  await assert.rejects(
    access.call(current(second), 'cancel_task', { chatId }),
    { status: 403 },
  );
  await configure(previous.delegationRevision, false);
  assert.equal(current(first).delegationRevision, 2);
  assert.notEqual((await owner(path)).mcpAutoApprove, true);
  assert.equal((await status()).autoApproveTurn, false);
  const { id, version } = waiting.approvals[0];
  await owner(path + '/approval', { id, version, decision: 'accept' });
  const next = await waitForChat(owner, path, 'approval', 'idle');
  assert.equal(next.approvals[0]?.id, 'next-1');
  assert.equal(
    calls.some((x) => x.id === 'next-1'),
    false,
  );
  await assert.rejects(access.call(current(first), 'send_message', followup));
  await assert.rejects(
    access.call(previous, 'create_task', { ...task, autoApproveTurn: true }),
    { status: 409 },
  );
  assert.equal(
    (await access.call(current(first), 'cancel_task', { chatId })).status,
    'completed',
  );
  await waitForChat(owner, path, 'interrupted');
  await access.updateDelegation(external.id, {
    delegate: 'ask',
    allowAgentAutoApprove: false,
    expectedRevision: 2,
  });
  assert.equal(
    (await access.call(current(first), 'create_task', task)).status,
    'pending',
  );
});

test('MCP auto-approval covers just the approved turn and leaves a record for the owner', async (t) => {
  const { task, access, call, calls, owner, approve } = await fixture(t);
  const start = await call('create_task', task);
  assert.equal(access.snapshot().approvals[0].allowAutoApproveTurn, true);
  const acceptTurn = async ({ operationId }) => {
    const result = await access.decide(operationId, {
      decision: 'accept',
      autoApproveTurn: true,
    });
    assert.equal(result.status, 'completed');
    assert.equal(
      access.snapshot().history.find((x) => x.id === operationId)
        .autoApproveTurn,
      true,
    );
    const detail = await waitForChat(
      owner,
      '/sessions/' + result.chatId,
      'idle',
      'approval',
    );
    assert.equal(detail.status, 'idle');
    assert.equal(detail.mcpTurnId, undefined);
    assert.notEqual(detail.mcpAutoApprove, true);
    assert.notEqual(detail.autoApprove, true);
    assert.ok(
      detail.messages.some(
        (x) => x.role === 'system' && x.id.endsWith(':auto-approval'),
      ),
    );
    return result.chatId;
  };
  const chatId = await acceptTurn(start);
  assert.deepEqual(calls.find((x) => x.id === 'request-1').result, {
    decision: 'accept',
  });
  const followup = { chatId, message: 'Continue' };
  await assert.rejects(
    call('send_message', { ...followup, autoApproveTurn: true }),
  );
  const next = await call('send_message', followup);
  assert.equal(next.status, 'pending');
  assert.equal(access.snapshot().approvals[0].allowAutoApproveTurn, true);
  await approve(next);
  const path = '/sessions/' + chatId;
  const manual = await waitForChat(owner, path, 'approval');
  assert.notEqual(manual.mcpAutoApprove, true);
  assert.ok(!calls.some((x) => x.id === 'request-2'));
  const { id, version } = manual.approvals[0];
  await owner(path + '/approval', { id, version, decision: 'accept' });
  await waitForChat(owner, path, 'idle');
  assert.equal(await acceptTurn(await call('send_message', followup)), chatId);
  await owner(path + '/message', { message: 'A new owner turn' });
  const personal = await waitForChat(owner, path, 'approval');
  assert.equal(personal.mcpTurnId, undefined);
  assert.ok(!calls.some((x) => x.id === 'request-4'));
});

test('an owner can change auto-approval only for the current MCP turn, never for a pending prompt', async (t) => {
  const { task, call, calls, approve, owner } = await fixture(t, {
    agent: { secondCommand: true },
  });
  const { chatId } = await approve(await call('create_task', task));
  const path = '/sessions/' + chatId;
  const patch = (body) => owner(path + '/execution', body, 'PATCH');
  const waiting = await waitForChat(owner, path, 'approval');
  const { mcpTurnId } = waiting;
  assert.ok(mcpTurnId);
  assert.equal(
    (await call('get_task_status', { chatId })).mcpTurnId,
    undefined,
  );
  const enable = { autoApprove: true, confirmAutoApprove: true };
  await assert.rejects(patch(enable));
  await assert.rejects(patch({ ...enable, mcpTurnId: randomUUID() }));
  await assert.rejects(patch({ autoApprove: true, mcpTurnId }));
  assert.equal((await patch({ ...enable, mcpTurnId })).mcpAutoApprove, true);
  assert.notEqual(
    (await patch({ autoApprove: false, mcpTurnId })).mcpAutoApprove,
    true,
  );
  await patch({ ...enable, mcpTurnId });
  assert.ok(!calls.some((x) => x.id === 'request-1'));
  const { id, version } = waiting.approvals[0];
  await owner(path + '/approval', { id, version, decision: 'accept' });
  await waitForChat(owner, path, 'idle');
  assert.deepEqual(calls.find((x) => x.id === 'next-1').result, {
    decision: 'accept',
  });
  await assert.rejects(patch({ ...enable, mcpTurnId }));
  await approve(
    await call('send_message', { chatId, message: 'Another turn' }),
  );
  const next = await waitForChat(owner, path, 'approval');
  assert.notEqual(next.mcpTurnId, mcpTurnId);
  await assert.rejects(patch({ ...enable, mcpTurnId }));
});

for (const reason of ['revoked', 'expired']) {
  test(`automatic decisions require a native turn ID and stop when OAuth is ${reason}`, async (t) => {
    const { task, access, first, grants, calls, owner } = await oauthFixture(
      t,
      {
        agent: { secondCommand: true, unboundFirst: true },
      },
    );
    const pending = await first.call('create_task', task);
    const { chatId } = await access.decide(pending.operationId, {
      decision: 'accept',
      autoApproveTurn: true,
    });
    const path = '/sessions/' + chatId;
    // The first native prompt lacks a turn ID and must remain manual.
    const waiting = await waitForChat(owner, path, 'approval', 'idle');
    assert.equal(waiting.approvals[0]?.id, 'request-1');
    assert.equal(waiting.mcpAutoApprove, true);
    assert.ok(!calls.some((x) => x.id === 'request-1'));
    grants.delete(first.grantId);
    if (reason === 'revoked') access.cancelGrant(first.grantId);
    const { id, version } = waiting.approvals[0];
    await owner(path + '/approval', { id, version, decision: 'accept' });
    // The second prompt has the correct identity but its grant is no longer live.
    const after = await waitForChat(owner, path, 'approval', 'idle');
    assert.equal(after.approvals[0]?.id, 'next-1');
    assert.notEqual(after.mcpAutoApprove, true);
    assert.ok(!calls.some((x) => x.id === 'next-1'));
  });
}

test('rejecting a delegated task or revoking a pending connection never opens a native process', async (t) => {
  const { access, task, call, calls, owner, poll, external } = await fixture(t);
  const first = await call('create_task', task);
  await access.decide(first.operationId, { decision: 'decline' });
  assert.equal((await poll(first)).status, 'denied');
  const second = await call('create_task', task);
  assert.notEqual(second.operationId, first.operationId);
  access.revoke(external.id);
  await assert.rejects(
    access.decide(second.operationId, { decision: 'accept' }),
  );
  assert.equal(calls.length, 0);
  assert.equal((await owner('')).sessions.length, 0);
});

test('an owner follow-up cannot be resumed or read as the prior delegated turn', async (t) => {
  const { call, approve, task, owner, access, poll, calls } = await fixture(t);
  const { chatId } = await approve(await call('create_task', task));
  const path = '/sessions/' + chatId;
  async function finishTurn() {
    const detail = await until(
      () => owner(path),
      (x) => x.status === 'approval',
    );
    const { id, version } = detail.approvals[0];
    await owner(path + '/approval', { id, version, decision: 'accept' });
    await until(
      () => owner(path),
      (x) => x.status === 'idle',
    );
  }
  await finishTurn();
  const result = await call('get_task_result', { chatId });
  await approve(result);
  const followup = await call('send_message', {
    chatId,
    message: 'Additional checks',
  });
  await owner(path + '/message', { message: 'A private note from the owner' });
  await finishTurn();
  await assert.rejects(call('send_message', { chatId, message: 'Try again' }));
  await assert.rejects(call('get_task_result', { chatId }));
  await assert.rejects(poll(result));
  const decision = await access.decide(followup.operationId, {
    decision: 'accept',
  });
  assert.equal(decision.status, 'failed');
  assert.equal(calls.filter((x) => x.method === 'turn/start').length, 2);
});

test('automatic delegation cannot resume an imported native conversation or read it as its own result', async (t) => {
  const f = await fixture(t);
  const { task, store, access, owner } = f;
  const c = automaticConnection(f, { allowAgentAutoApprove: true });
  const call = (tool, args) => access.call(c, tool, args);
  const { chatId } = await call('create_task', {
    ...task,
    autoApproveTurn: true,
  });
  await waitForChat(owner, '/sessions/' + chatId, 'idle');
  // A chat imported by an older runner can still have mcpTurn set.
  const chat = store.get('settings', chatId);
  assert.equal(chat.mcpTurn, true);
  store.save('settings', { ...chat, nativeSource: true }, chat.secret);
  for (const [tool, args] of [
    ['send_message', { chatId, message: 'Continue', autoApproveTurn: true }],
    ['get_task_result', { chatId }],
    ['get_task_status', { chatId }],
  ])
    await assert.rejects(call(tool, args), { status: 403 });
  assert.equal((await call('get_chat_messages', { chatId })).status, 'pending');
});

test('MCP catalog and exact approved settings reach the real Codex turn and visible chat', async (t) => {
  const {
    calls,
    machineId: serverId,
    task,
    owner,
    access,
    connection,
  } = await fixture(t);
  const c = connection('Limited', [
    { serverId, provider: 'codex', accountId: 'native', models: ['selected'] },
  ]);
  const call = (key, args) => access.call(c, key, args);
  const accept = async (item) => {
    assert.equal(item.status, 'pending');
    const result = await access.decide(item.operationId, {
      decision: 'accept',
    });
    assert.equal(result.status, 'completed', JSON.stringify(result));
    return call('get_operation', { operationId: item.operationId });
  };
  const query = { projectId: task.projectId, provider: 'codex' };
  const pending = await call('list_models', query);
  assert.equal(calls.length, 0);
  assert.equal(access.snapshot().approvals[0].parameters.accountId, 'native');
  const { result: catalog } = await accept(pending);
  assert.deepEqual(catalog.items, [
    { id: 'selected', reasoning: ['high', 'low'], defaultReasoning: 'low' },
  ]);
  assert.equal(catalog.requiresModel, true);
  assert.deepEqual(catalog.agentModes, ['default', 'plan']);
  assert.doesNotMatch(
    JSON.stringify(catalog),
    /private|fixture-machine-key|bypassPermissions/,
  );
  assert.ok(!calls.some((x) => x.method === 'turn/start'));
  for (const selection of [
    {},
    { model: 'private-default' },
    { model: 'selected', agentMode: 'build' },
    { model: 'selected', agentMode: 'bypassPermissions' },
    { reasoning: 'low' },
    { model: 'selected', accountId: randomUUID() },
  ])
    await assert.rejects(call('create_task', { ...task, ...selection }));
  await assert.rejects(
    call('list_models', { ...query, model: 'private-default' }),
  );
  await assert.rejects(call('list_models', { ...query, provider: 'claude' }));
  const invalid = await call('create_task', {
    ...task,
    model: 'selected',
    reasoning: 'ultra',
  });
  assert.equal(
    (await access.decide(invalid.operationId, { decision: 'accept' })).status,
    'failed',
  );
  assert.equal((await owner('')).sessions.length, 0);
  const settings = {
    model: 'selected',
    reasoning: 'high',
    agentMode: 'plan',
    accountId: 'native',
  };
  const create = await call('create_task', { ...task, ...settings });
  assert.equal(access.snapshot().approvals[0].parameters.agentMode, 'plan');
  const { chatId, result } = await accept(create);
  const status = await until(
    () => call('get_task_status', { chatId }),
    (x) => x.awaitingOwner,
  );
  for (const [k, v] of Object.entries(settings)) {
    assert.equal(status[k], v);
    assert.equal(result[k], v);
  }
  const chat = (await owner('')).sessions[0];
  assert.equal(chat.agentMode, 'plan');
  assert.equal(chat.model, 'selected');
  assert.equal(chat.reasoning, 'high');
  assert.equal(chat.accountId, null);
  const turn = calls.find((x) => x.method === 'turn/start').params;
  assert.equal(turn.model, 'selected');
  assert.equal(turn.effort, 'high');
  assert.equal(turn.collaborationMode.mode, 'plan');
  assert.equal(turn.collaborationMode.settings.model, 'selected');
  assert.equal(turn.collaborationMode.settings.reasoning_effort, 'high');
});

test('account discovery is scoped, omits identity and credentials, and fails closed on re-login', async (t) => {
  const {
    external,
    call,
    access,
    store,
    machineId: serverId,
    connection,
    calls,
    task,
  } = await fixture(t);
  const query = { serverId, provider: 'codex' };
  const accountId = randomUUID();
  const account = {
    id: accountId,
    provider: 'codex',
    recordType: 'agent_account',
    status: 'connected',
    name: 'private alias',
    email: 'private@example.test',
    authGeneration: 3,
  };
  store.save('settings', account, { credentials: 'private key' });
  const read = access.create({
    name: 'Read',
    mode: 'read',
    machineIds: [serverId],
  }).connection;
  for (const key of ['list_accounts', 'list_models']) {
    assert.ok(!visibleTools(read).some((t) => t.name === key));
    await assert.rejects(access.call(read, key, query));
  }
  assert.ok(
    visibleTools(external).find((t) => t.name === 'list_accounts').annotations
      .readOnlyHint,
  );
  const native = await call('list_accounts', query);
  assert.deepEqual(native.items, [
    {
      accountId: 'native',
      provider: 'codex',
      isDefault: true,
      requiresModel: false,
    },
  ]);
  await assert.rejects(call('create_task', { ...task, accountId }));
  await assert.rejects(
    call('list_accounts', { ...query, serverId: randomUUID() }),
  );
  const rule = { ...query, accountId, models: [] };
  for (const invalid of [
    [rule, rule],
    [{ ...rule, provider: 'claude' }],
    [{ ...rule, serverId: randomUUID() }],
    [{ ...rule, models: [''] }],
    [{ ...rule, models: null }],
    [{ ...rule, accountId: randomUUID() }],
    [null],
    null,
  ])
    assert.throws(() => connection('Invalid', invalid));
  const c = connection('Dedicated', [rule]);
  const allowed = await access.call(c, 'list_accounts', query);
  assert.deepEqual(allowed.items, [
    { accountId, provider: 'codex', isDefault: false, requiresModel: false },
  ]);
  assert.equal(
    (await access.call(c, 'list_accounts', { ...query, provider: 'claude' }))
      .total,
    0,
  );
  await assert.rejects(access.call(c, 'create_task', task));
  await assert.rejects(
    access.call(c, 'create_task', { ...task, accountId: 'native' }),
  );
  const pending = await access.call(c, 'create_task', { ...task, accountId });
  assert.doesNotMatch(
    JSON.stringify([c, allowed, access.snapshot(), pending]),
    /private/,
  );
  store.save(
    'settings',
    { ...account, authGeneration: 4 },
    { credentials: 'replacement' },
  );
  assert.equal(
    (await access.decide(pending.operationId, { decision: 'accept' })).status,
    'failed',
  );
  assert.equal((await access.call(c, 'list_accounts', query)).total, 0);
  await assert.rejects(access.call(c, 'list_models', { ...query, accountId }));
  assert.equal(calls.length, 0);
});

test('an owner change before approval invalidates continuation of a delegated task', async (t) => {
  const { task, store, call, access, approve } = await fixture(t);
  const { chatId } = await approve(
    await call('create_task', {
      ...task,
      model: 'selected',
      reasoning: 'high',
    }),
  );
  await until(
    () => call('get_task_status', { chatId }),
    (x) => x.awaitingOwner,
  );
  const pending = await call('send_message', {
    chatId,
    message: 'second turn',
  });
  const args = access.snapshot().approvals[0].parameters;
  assert.equal(args.model, 'selected');
  assert.equal(args.reasoning, 'high');
  assert.equal(args.accountId, 'native');
  const { secret, ...s } = store.get('settings', chatId);
  store.save('settings', { ...s, reasoning: 'low' }, secret);
  assert.equal((await call('get_task_status', { chatId })).reasoning, 'high');
  assert.equal(
    (await access.decide(pending.operationId, { decision: 'accept' })).status,
    'failed',
  );
});

test('approved saved account authenticates the probe and chat without disclosing credentials to MCP', async (t) => {
  const {
    task,
    calls,
    store,
    access,
    machineId: serverId,
    connection,
  } = await fixture(t);
  const accountId = randomUUID();
  store.save(
    'settings',
    {
      id: accountId,
      provider: 'codex',
      recordType: 'agent_account',
      status: 'connected',
      name: 'private alias',
      authGeneration: 1,
    },
    { credentials: { OPENAI_API_KEY: 'private fixture key' } },
  );
  const c = connection('Limited', [
    { serverId, provider: 'codex', accountId, models: ['selected'] },
  ]);
  const pending = await access.call(c, 'create_task', {
    ...task,
    accountId,
    model: 'selected',
  });
  const accepted = await access.decide(pending.operationId, {
    decision: 'accept',
  });
  assert.equal(accepted.status, 'completed');
  const result = await access.call(c, 'get_operation', {
    operationId: pending.operationId,
  });
  assert.equal(result.result.accountId, accountId);
  assert.equal(store.get('settings', result.chatId).accountId, accountId);
  assert.deepEqual(
    calls
      .filter((p) => p.method === 'account/login/start')
      .map((p) => p.params.apiKey),
    ['private fixture key', 'private fixture key'],
  );
  assert.doesNotMatch(
    JSON.stringify([pending, accepted, result, access.snapshot()]),
    /private/,
  );
});

test('revocation while resolving the working directory prevents opening a model probe', async (t) => {
  const started = Promise.withResolvers(),
    home = Promise.withResolvers();
  const {
    calls,
    machineId: serverId,
    access,
    call,
    external,
  } = await fixture(t, {
    resolveHome() {
      started.resolve();
      return home.promise;
    },
  });
  const pending = await call('list_models', { serverId, provider: 'codex' });
  const approval = access.decide(pending.operationId, { decision: 'accept' });
  await started.promise;
  access.revoke(external.id);
  home.resolve('/srv/user');
  await assert.rejects(approval);
  assert.equal(calls.length, 0);
});

function proposal(services) {
  return (
    'Review the cards.\n\n```mayplane-services\n' +
    JSON.stringify({ services }) +
    '\n```'
  );
}

async function startApprovedTurn(f, request) {
  const operation = await f.access.decide(request.operationId, {
    decision: 'accept',
    autoApproveTurn: true,
  });
  assert.equal(operation.status, 'completed', JSON.stringify(operation));
  const result = await waitForChat(
    f.owner,
    '/sessions/' + operation.chatId,
    'idle',
    'error',
  );
  assert.equal(result.status, 'idle', result.errorMessage);
  return result;
}

test('MCP /services is a visible chat with real mentions, follow-up, review and selective save', async (t) => {
  const f = await fixture(t, {
    agent: {
      response: (n) =>
        n === 1
          ? 'Which environment?'
          : proposal([
              { serviceId, environment: 'staging' },
              { name: 'Worker', notes: 'private draft notes', sources: [] },
            ]),
    },
  });
  const { task, machineId, owner, call, calls, access, approve } = f;
  const serviceId = (
    await owner('/services', {
      machineId,
      name: 'Shop API',
      projectId: task.projectId,
      notes: 'private existing notes',
    })
  ).id;
  const mentions = [
    { kind: 'service', id: serviceId },
    { kind: 'server', id: machineId },
    { kind: 'project', id: task.projectId },
  ];
  const pending = await call('create_task', {
    ...task,
    message: '  /services  🚀 Check @Dev',
    mentions,
  });
  const review = access.snapshot().approvals[0];
  assert.deepEqual(review.labels, [
    '@Dev',
    '@"Shop API" · Dev',
    '@Checkout · Dev',
  ]);
  assert.doesNotMatch(
    JSON.stringify(review),
    /fixture-machine-key|private existing/,
  );
  const chat = await startApprovedTurn(f, pending);
  const chatId = chat.id;
  const message = chat.messages.find((x) => x.role === 'user');
  assert.equal(message.command, '/services');
  assert.equal(message.content, '🚀 Check @Dev @"Shop API" @Checkout');
  assert.deepEqual(
    message.mentions.map((m) => m.kind),
    ['machine', 'service', 'project'],
  );
  for (const m of message.mentions)
    assert.equal(message.content.slice(m.start, m.end), m.text);
  const prompt = calls.find((x) => x.method === 'turn/start').params.input[0]
    .text;
  assert.match(prompt, /\[\[MAYPLANE_CHAT_TARGETS\]\]/);
  assert.match(prompt, /\[\[\/services\]\]/);
  assert.ok(prompt.includes('"selectedServiceId":"' + serviceId + '"'));
  assert.doesNotMatch(prompt, /fixture-machine-key|private existing/);
  const history = (await approve(await call('get_chat_messages', { chatId })))
    .result;
  assert.deepEqual(history.messages[0].mentions, [
    mentions[1],
    mentions[0],
    mentions[2],
  ]);
  assert.equal(history.messages[0].command, '/services');
  const next = await call('send_message', { chatId, message: 'staging' });
  assert.deepEqual(access.snapshot().approvals[0].labels, review.labels);
  const followup = await startApprovedTurn(f, next);
  assert.equal(followup.serviceBatches.length, 1);
  assert.equal(followup.serviceBatches[0].cards.length, 2);
  assert.equal(followup.serviceBatches[0].warnings.length, 0);
  assert.equal(
    followup.messages.filter((m) => m.role === 'user').at(-1).mentions.length,
    3,
  );
  const result = (await approve(await call('get_task_result', { chatId })))
    .result;
  assert.equal(result.messages[0].content, 'Review the cards.');
  const read = async () =>
    (await approve(await call('get_service_drafts', { chatId }))).result;
  const view = await read();
  assert.doesNotMatch(
    JSON.stringify(view),
    /private draft|private existing|fixture-machine-key|revision|mayplane-services/,
  );
  const [{ batchId, cards }] = view.batches;
  assert.deepEqual(
    cards.map((card) => card.action),
    ['update', 'create'],
  );
  assert.equal(cards[0].serviceId, serviceId);
  assert.equal(cards[1].projectId, task.projectId);
  const save = (card) =>
    call('save_service_drafts', { chatId, batchId, cardIds: [card.cardId] });
  const create = await save(cards[1]);
  assert.equal((await call('list_services', {})).total, 1);
  const saved = (await approve(create)).result.results[0];
  assert.equal(saved.existing, false);
  assert.equal(
    (await call('get_service', { serviceId: saved.serviceId })).name,
    'Worker',
  );
  assert.equal((await owner('/services/' + serviceId)).environment, '');
  assert.deepEqual(
    (await read()).batches[0].cards.map((x) => x.saved),
    [false, true],
  );
  const edited = (await approve(await save(cards[0]))).result.results[0];
  assert.equal(edited.updated, true);
  assert.equal(edited.serviceId, serviceId);
  assert.equal((await owner('/services/' + serviceId)).environment, 'staging');
  assert.equal((await owner('/sessions/' + chatId)).serviceDrafting, false);
  assert.equal(
    (await approve(await save(cards[1]))).result.results[0].serviceId,
    saved.serviceId,
  );
  assert.equal((await call('list_services', {})).total, 2);
});

test('MCP mentions cannot widen the selected scope through names, proposals, other grants or stale approvals', async (t) => {
  const hidden = randomUUID();
  const f = await oauthFixture(t, {
    agent: {
      response: () =>
        proposal([
          { name: 'Allowed', machineId: own },
          {
            name: 'Wrong',
            machineId: hidden,
            sources: [{ type: 'docker', container: 'not-allowed' }],
          },
          { name: 'Bad project', projectId: foreignProject },
          { serviceId: foreignService, name: 'Bad edit', machineId: own },
        ]),
    },
    serviceOptions: {
      withMachine: async () => assert.fail('Out-of-scope discovery'),
    },
  });
  const { store, task, owner, access, first, second, calls } = f;
  const own = f.machineId;
  store.save(
    'servers',
    { id: hidden, name: 'Private', platform: 'linux', transport: 'connector' },
    {},
  );
  const foreignProject = (
    await owner('/projects', {
      machineId: hidden,
      name: 'Outside',
      path: '/private',
    })
  ).id;
  const foreignService = (
    await owner('/services', { machineId: hidden, name: 'HiddenService' })
  ).id;
  for (const [kind, id] of [
    ['server', hidden],
    ['project', foreignProject],
    ['service', foreignService],
  ])
    await assert.rejects(
      first.call('create_task', { ...task, mentions: [{ kind, id }] }),
      { status: 403 },
    );
  assert.equal(access.pendingCount(), 0);
  const chat = await startApprovedTurn(
    f,
    await first.call('create_task', {
      ...task,
      message: '/services Check @Private and @HiddenService',
    }),
  );
  const prompt = calls.find((x) => x.method === 'turn/start').params.input[0]
    .text;
  for (const value of [hidden, foreignProject, foreignService, '/private'])
    assert.ok(!prompt.includes(value));
  assert.equal(chat.messages[0].mentions, undefined);
  const [batch] = chat.serviceBatches;
  assert.equal(batch.cards.length, 1);
  assert.equal(batch.warnings.length, 3);
  const chatId = chat.id;
  const args = { chatId, batchId: batch.id, cardIds: [batch.cards[0].id] };
  await assert.rejects(second.call('get_service_drafts', { chatId }), {
    status: 403,
  });
  await assert.rejects(second.call('save_service_drafts', args), {
    status: 403,
  });
  const stale = await first.call('save_service_drafts', args);
  await startApprovedTurn(
    f,
    await first.call('send_message', { chatId, message: 'Again' }),
  );
  assert.equal(
    (await access.decide(stale.operationId, { decision: 'accept' })).status,
    'failed',
  );
  await assert.rejects(first.call('save_service_drafts', args), {
    status: 403,
  });
  assert.equal((await first.call('list_services')).total, 0);
  assert.equal(
    (await owner('/services/' + foreignService)).name,
    'HiddenService',
  );
});

test('cross-machine service selection stays pinned, can be reset, and scopes the whole chat', async (t) => {
  const remote = randomUUID();
  const f = await fixture(t, {
    agent: {
      response: () =>
        proposal([{ name: 'Selected' }, { name: 'Other', machineId: remote }]),
    },
  });
  const { task, store, access, owner, machineId } = f;
  const props = {
    id: remote,
    name: 'Test VPS',
    platform: 'linux',
    transport: 'connector',
  };
  store.save('servers', props, { connectorToken: 'remote-token' });
  const project = await owner('/projects', {
    machineId: remote,
    name: 'Remote',
    path: '/opt/app',
  });
  const connection = access.create({
    name: 'Multi',
    mode: 'ask',
    machineIds: [machineId, remote],
  }).connection;
  const call = (tool, args) => access.call(connection, tool, args);
  const mentions = [{ kind: 'project', id: project.id }];
  const args = { ...task, message: '/services', mentions };
  const stale = await call('create_task', args);
  store.save('servers', props, { connectorToken: 'another-token' });
  assert.equal(
    (await access.decide(stale.operationId, { decision: 'accept' })).status,
    'failed',
  );
  assert.equal((await owner('')).sessions.length, 0);
  const started = await startApprovedTurn(f, await call('create_task', args));
  const chatId = started.id;
  const first = started.serviceBatches[0].cards[0];
  assert.equal(first.fields.machineId, remote);
  assert.equal(first.fields.projectId, project.id);
  await assert.rejects(f.call('get_chat_messages', { chatId }), {
    status: 403,
  });
  assert.equal(
    (await f.approve(await f.call('list_chats', {}))).result.total,
    0,
  );
  const followup = await call('send_message', { chatId, message: 'Keep both' });
  const review = access
    .snapshot()
    .approvals.find((x) => x.id === followup.operationId);
  assert.ok(review.details.includes(project.id));
  const continued = await startApprovedTurn(f, followup);
  assert.equal(
    continued.serviceBatches.at(-1).cards[0].fields.machineId,
    remote,
  );
  const reset = await startApprovedTurn(
    f,
    await call('send_message', {
      chatId,
      message: 'Use only the current machine',
      mentions: [],
    }),
  );
  const batch = reset.serviceBatches.at(-1);
  assert.equal(batch.cards.length, 1);
  assert.equal(batch.cards[0].fields.machineId, machineId);
  assert.equal(batch.warnings.length, 1);
  await assert.rejects(f.call('get_chat_messages', { chatId }), {
    status: 403,
  });
});
