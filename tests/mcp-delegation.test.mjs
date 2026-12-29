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
import { openStore } from '../runner/store.mjs';

// Exercise the real session lifecycle and AgentRpc framing without a model,
// paid account, local CLI, network listener or commands on a target machine.
function codex(calls) {
  const events = new EventEmitter();
  const input = new PassThrough();
  const stdout = new PassThrough();
  const emit = (packet) => stdout.write(JSON.stringify(packet) + '\n');
  const threadId = 'fake-native-thread';
  let turn = 0;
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
      case 'thread/start':
      case 'thread/resume':
        return reply({ thread: { id: threadId } });
      case 'turn/start': {
        const turnId = 'turn-' + ++turn;
        reply({ turn: { id: turnId } });
        return setImmediate(() =>
          emit({
            id: 'request-' + turn,
            method: 'item/commandExecution/requestApproval',
            params: { threadId, turnId, command: 'git status --short' },
          }),
        );
      }
      case 'turn/interrupt':
        return reply({});
      default:
        if (!packet.method && packet.result?.decision === 'accept') {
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
                delta: 'Ready. Bearer fake-client-key fixture-machine-key',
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

async function fixture(t) {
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
    openProcess: async (machine, options) => {
      assert.equal(machine.id, machineId);
      assert.equal(options.operation, 'agent');
      assert.equal(options.provider, 'codex');
      return codex(calls);
    },
  });
  const access = createMcpAccess({
    store,
    hub: hub.mcp,
    ownerVersion: () => 1,
    panelUrl: () => 'https://panel.example',
  });
  t.after(() => {
    access.close();
    hub.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const owner = async (path, body) => {
    let response;
    const ok = await hub.handle(
      '/api/hub' + path,
      body ? 'POST' : 'GET',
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
  const connection = (name) =>
    access.create({ name, mode: 'ask', machineIds: [machineId] }).connection;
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
  assert.ok(
    calls.some(
      (x) => x.method === 'turn/interrupt' && x.params.turnId === 'turn-2',
    ),
  );
  assert.equal(access.snapshot().nativeApprovals.length, 0);
});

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
