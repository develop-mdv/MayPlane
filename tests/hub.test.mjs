import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { PassThrough, Writable } from 'node:stream';
import { EventEmitter } from 'node:events';
import { openStore } from '../runner/store.mjs';
import { createAccounts } from '../runner/accounts.mjs';
import { createApp } from '../runner/server.mjs';
import { projectPath, processSpec } from '../runner/machine-process.mjs';
import { AgentRpc } from '../runner/agent-rpc.mjs';
import { separateServices } from '../runner/workspace-model.mjs';
import { fakeProfile, fakeAccountBrokers } from './helpers/account-fakes.mjs';
import {
  acpOptions,
  setAcpSelection,
  codexModels,
  createModelCatalog,
} from '../runner/model-catalog.mjs';

function fakeAgent(provider, calls, onClose = () => {}, extensions = false) {
  const stdout = new PassThrough(),
    stderr = new PassThrough(),
    events = new EventEmitter();
  const emit = (message) => stdout.write(JSON.stringify(message) + '\n');
  const announce = (sessionId, name) => emit({
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'available_commands_update',
        availableCommands: [{ name, description: 'Project command' }],
      },
    },
  });
  const announceExtensions = () => {
    if (!extensions) return;
    announce('child-acp', 'private-child-command');
    announce('native-acp', provider === 'claude' ? 'review-kit:check' : 'services');
  };
  let closed = false;
  let acpModel = 'provider/reasoner',
    acpEffort = 'default';
  const acpState = () => ({
    configOptions: [
      {
        id: 'agent-model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: acpModel,
        options: [
          { value: 'provider/reasoner', name: 'Reasoner' },
          { value: 'provider/plain', name: 'Plain model' },
        ],
      },
      ...(acpModel === 'provider/reasoner'
        ? [
            {
              id: 'thinking',
              name: 'Effort',
              category: 'thought_level',
              type: 'select',
              currentValue: acpEffort,
              options: [
                { value: 'default', name: 'Default' },
                { value: 'deep', name: 'Deep reasoning' },
              ],
            },
          ]
        : []),
    ],
  });
  const input = new Writable({
    write(bytes, _encoding, callback) {
      for (const line of bytes.toString().trim().split('\n')) {
        const m = JSON.parse(line);
        calls.push(m);
        if (!m.method) {
          if (m.id === 'permission-1') {
            if (provider === 'codex') {
              emit({
                method: 'item/agentMessage/delta',
                params: { itemId: 'reply', delta: 'Секретный ответ агента' },
              });
              emit({
                method: 'turn/completed',
                params: { turn: { status: 'completed' } },
              });
            } else {
              emit({
                method: 'session/update',
                params: {
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: 'Ответ OpenCode' },
                  },
                },
              });
              emit({
                id: input._pendingPrompt,
                result: { stopReason: 'end_turn' },
              });
            }
          }
          continue;
        }
        const respond = (result) =>
          setImmediate(() => emit({ id: m.id, result }));
        if (m.method === 'initialize')
          respond({
            protocolVersion: 1,
            agentCapabilities: { loadSession: true },
          });
        else if (m.method === 'thread/start' || m.method === 'thread/resume')
          respond({ thread: { id: 'native-thread' } });
        else if (m.method === 'session/new') {
          announceExtensions();
          respond({ sessionId: 'native-acp', ...acpState() });
        }
        else if (m.method === 'session/load') {
          announceExtensions();
          emit({
            method: 'session/update',
            params: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: {
                  type: 'text',
                  text: 'Replay must not be duplicated',
                },
              },
            },
          });
          respond(acpState());
        } else if (m.method === 'session/set_config_option') {
          if (m.params.configId === 'agent-model') {
            acpModel = m.params.value;
            acpEffort = 'default';
          }
          if (m.params.configId === 'thinking') acpEffort = m.params.value;
          respond(acpState());
        } else if (extensions && m.method === 'skills/list') {
          respond({ data: [{ cwd: m.params.cwds[0], skills: [
            { name: 'codex-check', path: '/private/skills/codex-check/SKILL.md',
              description: 'Check the project', pluginId: 'codex-kit' },
            { name: 'disabled-skill', path: '/private/disabled', enabled: false },
          ] }] });
        } else if (extensions && m.method === 'mcpServerStatus/list') {
          respond({ data: [{ name: 'docs', authStatus: 'supported', tools: { search: {} }, httpOrigin: 'secret-origin' }] });
        } else if (extensions && m.method === 'hooks/list') {
          respond({ data: [{ hooks: [{ eventName: 'sessionStart', enabled: true, sourcePath: '/private/hook' }] }] });
        } else if (extensions && m.method === 'config/read') {
          respond({ config: { agents: { reviewer: { description: 'Reviews changes' }, max_threads: 3 } } });
        } else if (extensions && m.method === 'thread/compact/start') {
          respond({});
          setImmediate(() => emit({
            method: 'turn/completed',
            params: { threadId: 'native-thread', turn: { status: 'completed' } },
          }));
        } else if (m.method === 'turn/start') {
          respond({ turn: { id: 'turn-1' } });
          setImmediate(() =>
            emit({
              id: 'permission-1',
              method: 'item/commandExecution/requestApproval',
              params: {
                command: 'git status',
                threadId: 'native-thread',
                turnId: 'turn-1',
              },
            }),
          );
        } else if (m.method === 'session/prompt') {
          // Delay the prompt response until the permission decision.
          input._pendingPrompt = m.id;
          setImmediate(() =>
            emit({
              id: 'permission-1',
              method: 'session/request_permission',
              params: {
                toolCall: { title: 'git status' },
                options: [
                  { optionId: 'once', kind: 'allow_once', name: 'Разрешить' },
                  { optionId: 'always', kind: 'allow_always', name: 'Всегда' },
                  { optionId: 'no', kind: 'reject_once', name: 'Отклонить' },
                ],
              },
            }),
          );
        } else if (m.method === 'session/cancel') {
          emit({
            id: input._pendingPrompt,
            result: { stopReason: 'cancelled' },
          });
        } else if (m.method === 'turn/interrupt') {
          respond({});
          emit({
            method: 'turn/completed',
            params: { turn: { status: 'interrupted' } },
          });
        } else if (m.method === 'account/read')
          respond({
            account: {
              type: 'chatgpt',
              email: 'owner@example.test',
              planType: 'plus',
              accessToken: 'must-not-leak',
            },
          });
        else if (m.method === 'account/rateLimits/read')
          respond({
            rateLimits: {
              limitId: 'codex',
              primary: {
                usedPercent: 25,
                windowDurationMins: 300,
                resetsAt: Math.floor(Date.now() / 1000) + 3600,
              },
              secondary: null,
              accessToken: 'must-not-leak',
            },
          });
        else if (m.method === 'model/list')
          respond({
            data: m.params.cursor
              ? [
                  {
                    id: 'second-model',
                    model: 'plain-model',
                    displayName: 'Plain model',
                    supportedReasoningEfforts: [],
                  },
                ]
              : [
                  {
                    id: 'model-from-agent',
                    model: 'model-from-agent',
                    displayName: 'Available model',
                    isDefault: true,
                    defaultReasoningEffort: 'low',
                    supportedReasoningEfforts: [
                      { reasoningEffort: 'low', description: 'Quick' },
                      { reasoningEffort: 'high', description: 'Deep' },
                    ],
                    token: 'catalog-must-not-leak',
                  },
                  { id: 'internal-hidden-model', hidden: true },
                ],
            nextCursor: m.params.cursor ? null : 'page-2',
          });
        else if (m.method === 'account/login/start')
          respond({
            type: 'chatgptDeviceCode',
            verificationUrl: 'https://auth.openai.com/codex/device',
            userCode: 'TEST-CODE',
          });
        else if (m.id !== undefined) respond({});
      }
      callback();
    },
  });
  return {
    input,
    stdout,
    stderr,
    events,
    emit,
    close() {
      if (closed) return;
      closed = true;
      onClose();
      events.emit('close', 0);
    },
  };
}

function fakeVersion(provider, code = 0, errors = '', version = '1.0.0') {
  const stdout = new PassThrough(),
    stderr = new PassThrough(),
    events = new EventEmitter();
  setImmediate(() => {
    if (code === 0) stdout.write(provider + ' ' + version + '\n');
    if (errors) stderr.write(errors);
    events.emit('close', code);
  });
  return { stdout, stderr, events, input: new PassThrough(), close() {} };
}

async function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mayplane-hub-')),
    key = randomBytes(32),
    store = openStore(dir, key),
    token = randomBytes(32).toString('hex'),
    calls = [],
    processes = [],
    profiles = new Map(),
    opened = [];
  const machineId = randomUUID();
  store.save(
    'servers',
    {
      id: machineId,
      name: 'Home',
      transport: 'local',
      platform: process.platform,
      host: '127.0.0.1',
      port: 0,
      username: 'developer',
      status: 'online',
      cpu: 0,
      memory: 10,
      disk: 20,
      specs: 'test',
    },
    { password: 'hidden-ssh-password' },
  );
  const app = createApp({
    store,
    token,
    origins: ['http://localhost:3000'],
    engine: {},
    legacyApi: options.legacyApi ?? false,
    hubOptions: {
      openProcess: async (m, opts) => {
        if (!options.allowAnyMachine) assert.equal(m.id, machineId);
        opened.push({ machineId: m.id, ...opts });
        const p = opts.operation.startsWith('profile-')
          ? fakeProfile({ machineId: m.id, ...opts }, profiles)
          : opts.operation === 'version'
            ? fakeVersion(
                opts.provider,
                0,
                '',
                options.nativeVersion || '1.0.0',
              )
            : fakeAgent(opts.provider, calls, undefined, options.extensions);
        processes.push(p);
        return p;
      },
      ...options,
    },
  });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const request = (path, method = 'GET', body, auth = token) =>
    fetch(base + '/api/hub' + path, {
      method,
      headers: {
        Authorization: `Bearer ${auth}`,
        'Content-Type': 'application/json',
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  t.after(async () => {
    app.hub.close();
    await new Promise((r) => app.server.close(r));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    store,
    dir,
    request,
    calls,
    processes,
    machineId,
    app,
    base,
    token,
    profiles,
    opened,
  };
}
async function waitFor(read, predicate) {
  for (let i = 0; i < 100; i++) {
    const value = await read();
    if (predicate(value)) return value;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('Timed out');
}

test('agent extension catalogs use the selected runtime, and slash commands keep their native meaning', async (t) => {
  const f = await fixture(t, { extensions: true });
  const makeChat = async (provider, extra = {}) => {
    const response = await f.request('/sessions', 'POST', {
      machineId: f.machineId, provider, mode: provider === 'codex' ? 'read-only' : 'workspace-write',
      harnessEnabled: true, ...extra,
    });
    assert.equal(response.status, 201);
    const session = await response.json();
    return '/sessions/' + session.id;
  };
  const codex = await makeChat('codex');
  const openCode = await makeChat('opencode');
  const account = await (await f.request('/accounts', 'POST', {
    provider: 'claude', method: 'api', name: 'Claude', apiKey: 'fixture-key',
  })).json();
  const claude = await makeChat('claude', { accountId: account.id });
  const discover = async (path) => {
    const response = await f.request(path + '/extensions', 'POST', {});
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.equal((await f.request(codex + '/extensions', 'POST', {}, 'incorrect')).status, 401);
  const codexCatalog = await discover(codex);
  const openCodeCatalog = await discover(openCode);
  const claudeCatalog = await discover(claude);
  assert.deepEqual(codexCatalog.commands.map(({ name }) => name), ['/compact', '/codex-check']);
  assert.deepEqual(codexCatalog.plugins, ['codex-kit']);
  assert.deepEqual(codexCatalog.mcp[0].tools, ['search']);
  assert.deepEqual(codexCatalog.agents, ['reviewer']);
  assert.equal(codexCatalog.hooks[0].event, 'sessionStart');
  assert.doesNotMatch(JSON.stringify(codexCatalog), /\/private\/|secret-origin/);
  assert.deepEqual(openCodeCatalog.commands.map(({ name }) => name), ['/agent:services']);
  assert.deepEqual(claudeCatalog.commands.map(({ name }) => name), ['/review-kit:check']);
  assert.deepEqual(claudeCatalog.plugins, ['review-kit']);
  assert.equal(f.calls.filter((call) => ['turn/start', 'session/prompt'].includes(call.method)).length, 0);

  const send = async (path, message) => {
    assert.equal((await f.request(path + '/message', 'POST', { message })).status, 202);
  };
  const detail = async (path) => (await f.request(path)).json();
  await send(codex, '/compact');
  await waitFor(() => detail(codex), (session) => session.status === 'idle');
  assert.ok(f.calls.some((call) => call.method === 'thread/compact/start'));
  assert.equal(f.calls.filter((call) => call.method === 'turn/start').length, 0);
  await send(codex, '/codex-check run checks');
  await waitFor(() => detail(codex), (session) => session.status === 'approval');
  const input = f.calls.find((call) => call.method === 'turn/start').params.input;
  assert.match(input[0].text, /\$codex-check run checks/);
  assert.deepEqual(input[1], { type: 'skill', name: 'codex-check', path: '/private/skills/codex-check/SKILL.md' });
  await f.request(codex + '/stop', 'POST', {});

  await send(openCode, '/agent:services actual arguments');
  await waitFor(() => detail(openCode), (session) => session.status === 'approval');
  assert.deepEqual(f.calls.find((call) => call.method === 'session/prompt').params.prompt,
    [{ type: 'text', text: '/services actual arguments' }]);
  const agent = f.processes.at(-1);
  agent.emit({ method: 'session/update', params: { sessionId: 'native-acp', update: {
    sessionUpdate: 'subagent_update', sessionId: 'child-acp', title: 'Reviewer',
  } } });
  agent.emit({ method: 'session/update', params: { sessionId: 'child-acp', update: {
    sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Child result' },
  } } });
  const afterChild = await detail(openCode);
  assert.ok(afterChild.messages.some((message) => message.role === 'tool' && message.content === 'Reviewer\nChild result'));
  assert.deepEqual(afterChild.agentExtensions.commands.map(({ name }) => name), ['/agent:services']);
  const authorize = (id, url) => agent.emit({
    id, method: 'elicitation/create',
    params: { sessionId: 'native-acp', mode: 'url', message: 'Link MCP', url },
  });
  authorize('unsafe-url', 'javascript:alert(1)');
  authorize('mcp-url', 'https://mcp.example.test/authorize');
  const pending = (await detail(openCode)).approvals.find(({ kind }) => kind === 'authorization');
  assert.equal(pending.params.authorization.host, 'mcp.example.test');
  assert.equal((await f.request(openCode + '/approval', 'POST', { id: pending.id, decision: 'accept' })).status, 200);
  assert.deepEqual(f.calls.find((call) => call.id === 'unsafe-url').result, { action: 'decline' });
  assert.deepEqual(f.calls.find((call) => call.id === 'mcp-url').result, { action: 'accept' });
  await f.request(openCode + '/stop', 'POST', {});

  await send(claude, '/review-kit:check test');
  await waitFor(() => detail(claude), (session) => session.status === 'approval');
  assert.equal(f.calls.filter((call) => call.method === 'session/prompt').at(-1).params.prompt[0].text,
    '/review-kit:check test');
});

test('quota API authenticates the owner, resolves the chat account before machine defaults and keeps live updates isolated', async (t) => {
  const f = await fixture(t, {
    accountOptions: fakeAccountBrokers(),
    allowAnyMachine: true,
  });
  const account = async (name) =>
    (
      await f.request('/accounts', 'POST', {
        provider: 'codex',
        name,
        method: 'api',
        apiKey: 'private-key-' + name,
      })
    ).json();
  const personal = await account('Personal'),
    work = await account('Work');
  await f.request(`/machines/${f.machineId}/agents/codex/account`, 'POST', {
    accountId: work.id,
  });
  const chat = await (
    await f.request('/sessions', 'POST', {
      machineId: f.machineId,
      provider: 'codex',
      accountId: personal.id,
      mode: 'read-only',
    })
  ).json();
  const path = `/machines/${f.machineId}/agents/codex/limits`;
  assert.equal((await f.request(path, 'POST', {}, 'wrong')).status, 401);
  const first = await (
    await f.request(path, 'POST', { sessionId: chat.id })
  ).json();
  assert.equal(first.accountId, personal.id);
  assert.equal(first.status, 'available');
  assert.ok(!JSON.stringify(first).includes('must-not-leak'));
  assert.equal(
    (await (await f.request(path, 'POST', {})).json()).accountId,
    work.id,
  );
  assert.ok(
    !f.calls.some((c) =>
      ['thread/start', 'turn/start', 'session/new', 'session/prompt'].includes(
        c.method,
      ),
    ),
  );
  assert.equal(
    (
      await f.request(
        `/machines/${f.machineId}/agents/opencode/limits`,
        'POST',
        { sessionId: chat.id },
      )
    ).status,
    400,
  );
  const secondMachine = randomUUID();
  f.store.save(
    'servers',
    { ...f.store.list('servers')[0], id: secondMachine },
    {},
  );
  assert.equal(
    (
      await f.request(
        `/machines/${secondMachine}/agents/codex/limits`,
        'POST',
        { sessionId: chat.id },
      )
    ).status,
    400,
  );
  await f.request(`/sessions/${chat.id}/message`, 'POST', {
    message: 'Read-only test prompt',
  });
  await waitFor(
    async () => (await f.request(`/sessions/${chat.id}`)).json(),
    (s) => s.status === 'approval',
  );
  f.processes.at(-1).emit({
    method: 'account/rateLimits/updated',
    params: {
      rateLimits: {
        limitId: 'codex',
        primary: {
          usedPercent: 60,
          windowDurationMins: 300,
          resetsAt: Math.floor(Date.now() / 1000) + 3600,
        },
      },
    },
  });
  assert.equal(
    (await (await f.request(path, 'POST', { sessionId: chat.id })).json())
      .buckets[0].primary.usedPercent,
    60,
  );
  assert.equal(
    (await (await f.request(path, 'POST', {})).json()).buckets[0].primary
      .usedPercent,
    25,
  );
});

test('OpenCode context and cost updates persist privately and never masquerade as subscription quota', async (t) => {
  const f = await fixture(t);
  const chat = await (
    await f.request('/sessions', 'POST', {
      machineId: f.machineId,
      provider: 'opencode',
      mode: 'workspace-write',
    })
  ).json();
  await f.request(`/sessions/${chat.id}/message`, 'POST', {
    message: 'Inspect test folder',
  });
  await waitFor(
    async () => (await f.request(`/sessions/${chat.id}`)).json(),
    (s) => s.status === 'approval',
  );
  const agent = f.processes.at(-1);
  agent.emit({
    method: 'session/update',
    params: {
      sessionId: 'native-acp',
      update: {
        sessionUpdate: 'usage_update',
        used: 1540,
        size: 200000,
        cost: { amount: 0.012, currency: 'USD' },
        token: 'must-not-leak',
      },
    },
  });
  const detail = await (await f.request(`/sessions/${chat.id}`)).json();
  assert.equal(detail.usage.used, 1540);
  assert.equal(detail.usage.size, 200000);
  assert.equal(detail.usage.cost.amount, 0.012);
  const stored = f.store.db
    .prepare('SELECT data FROM settings WHERE id=?')
    .get(chat.id);
  assert.ok(!stored.data.includes('0.012'));
  agent.emit({
    method: 'session/update',
    params: {
      update: {
        sessionUpdate: 'usage_update',
        used: 99,
        size: 100,
        _meta: { 'opencode/child-session': { id: 'child' } },
      },
    },
  });
  assert.equal(
    (await (await f.request(`/sessions/${chat.id}`)).json()).usage.used,
    1540,
  );
  const quota = await (
    await f.request(`/machines/${f.machineId}/agents/opencode/limits`, 'POST', {
      sessionId: chat.id,
    })
  ).json();
  assert.equal(quota.status, 'unsupported');
  assert.deepEqual(quota.buckets, []);
});

test('hub authenticates, pins session context and encrypts conversations; Codex approvals unblock exactly one action', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.request('', 'GET', null, 'wrong')).status, 401);
  const path =
    process.platform === 'win32'
      ? 'D:\\Projects\\hello'
      : '/home/developer/hello';
  const project = await (
    await f.request('/projects', 'POST', {
      name: 'My app',
      machineId: f.machineId,
      path,
    })
  ).json();
  assert.ok(project.id);
  assert.equal(
    (
      await f.request('/projects', 'POST', {
        name: 'Again',
        machineId: f.machineId,
        path,
      })
    ).status,
    409,
  );
  assert.equal(
    (
      await f.request('/projects', 'POST', {
        name: 'Bad',
        machineId: f.machineId,
        path: '../../etc',
      })
    ).status,
    400,
  );
  const s = await (
    await f.request('/sessions', 'POST', {
      projectId: project.id,
      provider: 'codex',
      mode: 'read-only',
    })
  ).json();
  assert.equal(
    (
      await f.request(`/sessions/${s.id}/message`, 'POST', {
        message: 'Private task text',
      })
    ).status,
    202,
  );
  const read = async () => await (await f.request(`/sessions/${s.id}`)).json();
  const waiting = await waitFor(read, (s) => s.status === 'approval');
  assert.equal(waiting.approvals[0].params.command, 'git status');
  assert.equal(
    f.calls.find((c) => c.method === 'thread/start').params.cwd,
    path,
  );
  assert.equal(
    f.calls.find((c) => c.method === 'thread/start').params.sandbox,
    'read-only',
  );
  assert.equal(
    f.calls.find((c) => c.method === 'thread/start').params.approvalPolicy,
    'on-request',
  );
  assert.equal(
    (
      await f.request(`/sessions/${s.id}/message`, 'POST', {
        message: 'overlap',
      })
    ).status,
    409,
  );
  assert.equal(
    (
      await f.request(`/sessions/${s.id}/approval`, 'POST', {
        id: 'permission-1',
        decision: 'acceptForSession',
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await f.request(`/sessions/${s.id}/approval`, 'POST', {
        id: 'permission-1',
        decision: 'accept',
      })
    ).status,
    200,
  );
  const finished = await waitFor(read, (s) => s.status === 'idle');
  assert.equal(finished.messages.at(-1).content, 'Секретный ответ агента');
  assert.equal(finished.approvals.length, 0);
  const snap = await (await f.request('')).json();
  assert.equal(snap.sessions[0].nativeId, 'native-thread');
  assert.ok(!JSON.stringify(snap).includes('Секретный ответ агента'));
  assert.ok(!Object.hasOwn(snap.sessions[0], 'messages'));
  assert.ok(!JSON.stringify(snap).includes('hidden-ssh-password'));
  const raw = f.store.db
    .prepare('SELECT data,secret FROM settings WHERE id=?')
    .get(s.id);
  assert.ok(!raw.data.includes('Private task text'));
  assert.ok(!raw.secret.includes('Private task text'));
  assert.equal(
    (
      await f.request(`/sessions/${s.id}/approval`, 'POST', {
        id: 'permission-1',
        decision: 'accept',
      })
    ).status,
    409,
  );
  assert.equal(
    (await f.request(`/sessions/${s.id}`, 'PATCH', { archived: true })).status,
    200,
  );
  assert.equal(
    (
      await f.request(`/sessions/${s.id}/message`, 'POST', {
        message: 'archived',
      })
    ).status,
    409,
  );
});

test('Codex account API supports device login without exposing agent tokens; installation needs explicit action', async (t) => {
  const f = await fixture(t);
  const status = await (
    await f.request(`/machines/${f.machineId}/agents/codex`)
  ).json();
  assert.equal(status.account.email, 'owner@example.test');
  assert.ok(!JSON.stringify(status).includes('must-not-leak'));
  assert.equal(status.models[0].id, 'model-from-agent');
  const login = await (
    await f.request(`/machines/${f.machineId}/agents/codex/login`, 'POST', {})
  ).json();
  assert.equal(login.userCode, 'TEST-CODE');
  assert.equal(
    f.calls.find((c) => c.method === 'account/login/start').params.type,
    'chatgptDeviceCode',
  );
  assert.equal(
    (
      await f.request(
        `/machines/${f.machineId}/agents/codex/install`,
        'POST',
        {},
      )
    ).status,
    400,
  );
  const password = await (
    await f.request(`/machines/${f.machineId}/credentials`, 'POST', {
      reveal: true,
    })
  ).json();
  assert.equal(password.password, 'hidden-ssh-password');
  assert.equal(
    (await f.request(`/machines/${f.machineId}/credentials`, 'POST', {}))
      .status,
    400,
  );
});

test('Claude accounts encrypt multiple API keys, pin chat identity and remove temporary credentials after each turn', async (t) => {
  const f = await fixture(t);
  const auth = await (await f.request('/accounts/providers/claude')).json();
  assert.deepEqual(
    auth.providers[0].methods.map((m) => m.id),
    ['subscription', 'api'],
  );
  const makeAccount = async (name, apiKey) => {
    const r = await f.request('/accounts', 'POST', {
      provider: 'claude',
      name,
      apiKey,
      method: 'api',
    });
    assert.equal(r.status, 201);
    return r.json();
  };
  const personal = await makeAccount(
      'Personal Claude',
      'private-claude-personal',
    ),
    work = await makeAccount('Work Claude', 'private-claude-work');
  assert.equal(personal.status, 'connected');
  const row = f.store.db
    .prepare('SELECT data,secret FROM settings WHERE id=?')
    .get(personal.id);
  assert.ok(!JSON.stringify(row).includes('private-claude-personal'));
  const base = `/machines/${f.machineId}/agents/claude`;
  assert.equal(
    (await f.request(base + '/account', 'POST', { accountId: personal.id }))
      .status,
    200,
  );
  const project = await (
    await f.request('/projects', 'POST', {
      name: 'Claude project',
      machineId: f.machineId,
      path: join(f.dir, 'workspace'),
    })
  ).json();
  const s = await (
    await f.request('/sessions', 'POST', {
      provider: 'claude',
      projectId: project.id,
    })
  ).json();
  assert.equal(s.accountId, personal.id);
  await f.request(base + '/account', 'POST', { accountId: work.id });
  const read = async () => (await f.request(`/sessions/${s.id}`)).json();
  assert.equal((await read()).accountId, personal.id);
  const catalog = await (
    await f.request(base + '/models', 'POST', {
      projectId: project.id,
      accountId: personal.id,
    })
  ).json();
  assert.equal(catalog.models.length, 2);
  assert.deepEqual(
    catalog.models[0].reasoning.map((e) => e.id),
    ['default', 'deep'],
  );
  assert.equal(f.profiles.size, 0, 'model probes must retire their API key');
  assert.equal(
    (
      await f.request(`/sessions/${s.id}/message`, 'POST', {
        message: 'Inspect this project',
      })
    ).status,
    202,
  );
  const waiting = await waitFor(read, (s) => s.status === 'approval');
  assert.equal(waiting.nativeId, 'native-acp');
  assert.equal(
    f.profiles.get(f.machineId + ':' + s.id).env.ANTHROPIC_API_KEY,
    'private-claude-personal',
  );
  assert.equal(
    (
      await f.request(`/sessions/${s.id}/approval`, 'POST', {
        id: 'permission-1',
        decision: 'always',
      })
    ).status,
    400,
  );
  assert.equal(
    (await f.request(`/sessions/${s.id}`, 'PATCH', { accountId: work.id }))
      .status,
    409,
  );
  await f.request(`/sessions/${s.id}/approval`, 'POST', {
    id: 'permission-1',
    decision: 'once',
  });
  await waitFor(read, (s) => s.status === 'idle');
  await waitFor(
    async () => f.profiles.size,
    (size) => size === 0,
  );
  const switched = await (
    await f.request(`/sessions/${s.id}`, 'PATCH', { accountId: work.id })
  ).json();
  assert.equal(switched.accountId, work.id);
  assert.equal(switched.nativeId, 'native-acp');
  await f.request(`/sessions/${s.id}/message`, 'POST', {
    message: 'Continue with work account',
  });
  await waitFor(read, (s) => s.status === 'approval');
  assert.ok(f.calls.some((c) => c.method === 'session/load'));
  assert.equal(
    f.profiles.get(f.machineId + ':' + s.id).env.ANTHROPIC_API_KEY,
    'private-claude-work',
  );
  await f.request(`/sessions/${s.id}/stop`, 'POST');
  await waitFor(
    async () => f.profiles.size,
    (size) => size === 0,
  );
  assert.ok(f.calls.some((c) => c.method === 'session/cancel'));
  assert.ok(
    !JSON.stringify(await (await f.request('')).json()).includes(
      'private-claude-',
    ),
  );
  assert.ok(
    !JSON.stringify(f.calls).includes('private-claude-'),
    'keys must never appear in ACP JSON',
  );
  assert.equal(
    (await f.request('/accounts/' + personal.id, 'DELETE')).status,
    200,
  );
});

test('Claude subscription sign-in uses the machine profile, never confuses API keys with a subscription and preserves pinned API chats', async (t) => {
  let loggedIn = false,
    authMethod = 'claude.ai';
  const calls = [],
    opened = [];
  const textProcess = (text, code = 0) => {
    const stdout = new PassThrough(),
      stderr = new PassThrough(),
      events = new EventEmitter();
    setImmediate(() => {
      stdout.write(text);
      events.emit('close', code);
    });
    return { input: new PassThrough(), stdout, stderr, events, close() {} };
  };
  const f = await fixture(t, {
    openProcess: async (_m, opts) => {
      opened.push(opts);
      if (opts.operation === 'auth-status')
        return textProcess(
          JSON.stringify({
            loggedIn,
            authMethod,
            email: 'subscriber@example.test',
            subscriptionType: 'max',
            accessToken: 'never-transfer-subscription-token',
          }),
          loggedIn ? 0 : 1,
        );
      if (['version', 'adapter-version'].includes(opts.operation))
        return textProcess('Claude fixture');
      assert.equal(opts.operation, 'agent');
      return fakeAgent('claude', calls);
    },
  });
  const base = `/machines/${f.machineId}/agents/claude`;
  assert.equal(
    (await f.request(base + '/subscription', 'GET', null, 'wrong-owner'))
      .status,
    401,
  );
  const account = await (
    await f.request('/accounts', 'POST', {
      provider: 'claude',
      name: 'Existing API account',
      method: 'api',
      apiKey: 'private-existing-api-key',
    })
  ).json();
  await f.request(base + '/account', 'POST', { accountId: account.id });
  const apiChat = await (
    await f.request('/sessions', 'POST', {
      machineId: f.machineId,
      provider: 'claude',
    })
  ).json();
  assert.equal(apiChat.accountId, account.id);
  assert.equal(
    (
      await f.request('/accounts', 'POST', {
        provider: 'claude',
        method: 'subscription',
        name: 'No token vault copy',
      })
    ).status,
    400,
  );
  const unsigned = await (await f.request(base + '/subscription')).json();
  assert.equal(
    unsigned.ready,
    false,
    'a configured API account must not satisfy subscription status',
  );
  assert.equal(
    (await f.request(base + '/subscription', 'POST', { confirm: true })).status,
    403,
  );
  loggedIn = true;
  authMethod = 'api_key';
  assert.equal(
    (await f.request(base + '/subscription', 'POST', { confirm: true })).status,
    403,
  );
  assert.equal(
    f.store.get('servers', f.machineId).agentAccounts.claude,
    account.id,
  );
  authMethod = 'claude.ai';
  assert.equal((await f.request(base + '/subscription', 'POST')).status, 400);
  const connected = await f.request(base + '/subscription', 'POST', {
    confirm: true,
  });
  assert.equal(connected.status, 200);
  const publicStatus = await connected.json();
  assert.equal(publicStatus.account.email, 'subscriber@example.test');
  assert.equal(publicStatus.account.planType, 'max');
  assert.ok(
    !JSON.stringify(publicStatus).includes('never-transfer-subscription-token'),
  );
  assert.equal(f.store.get('servers', f.machineId).agentAccounts.claude, null);
  assert.equal(
    (await (await f.request('/sessions/' + apiChat.id)).json()).accountId,
    account.id,
  );
  const s = await (
    await f.request('/sessions', 'POST', {
      machineId: f.machineId,
      provider: 'claude',
    })
  ).json();
  assert.equal(s.accountId, null);
  assert.ok(
    !s.profileId,
    'the native subscription profile is never replaced by an empty per-chat API profile',
  );
  const read = async () => (await f.request(`/sessions/${s.id}`)).json();
  loggedIn = false;
  assert.equal(
    (
      await f.request(`/sessions/${s.id}/message`, 'POST', {
        message: 'Keep this draft until sign-in',
      })
    ).status,
    403,
  );
  assert.equal(
    (await read()).messages.filter((m) => m.role === 'user').length,
    0,
  );
  assert.ok(!calls.some((c) => c.method === 'session/prompt'));
  loggedIn = true;
  assert.equal(
    (
      await f.request(`/sessions/${s.id}/message`, 'POST', {
        message: 'Use my own subscription',
      })
    ).status,
    202,
  );
  await waitFor(read, (s) => s.status === 'approval');
  assert.ok(
    opened.filter((o) => o.operation === 'agent').every((o) => !o.profileId),
  );
  assert.ok(!opened.some((o) => o.operation.startsWith('profile-')));
  await f.request(`/sessions/${s.id}/approval`, 'POST', {
    id: 'permission-1',
    decision: 'once',
  });
  await waitFor(read, (s) => s.status === 'idle');
  assert.ok(
    !JSON.stringify(await (await f.request('')).json()).includes(
      'never-transfer-subscription-token',
    ),
  );
});

test('Claude native login preserves a recoverable task, filters terminal output and redacts submitted codes', async (t) => {
  const operations = [];
  const input = new PassThrough(),
    stdout = new PassThrough(),
    stderr = new PassThrough(),
    events = new EventEmitter();
  let received = '';
  input.on('data', (data) => {
    received += data;
    stdout.write(data);
  });
  const p = { input, stdout, stderr, events, close() {} };
  const f = await fixture(t, {
    openProcess: async (_m, opts) => {
      operations.push(opts);
      return p;
    },
  });
  const base = `/machines/${f.machineId}/agents/claude`;
  assert.equal((await f.request(base + '/login', 'POST')).status, 400);
  const started = await f.request(base + '/login', 'POST', { confirm: true });
  assert.equal(started.status, 202);
  const { id } = await started.json();
  const url =
    'https://claude.com/cai/oauth/authorize?client_id=fixture&code_challenge=challenge&state=state';
  stdout.write(`\x1b[32mOpen ${url.slice(0, 45)}`);
  assert.ok(!(await (await f.request('/tasks/' + id)).json()).loginUrl);
  stdout.write(`${url.slice(45)}\x1b[0m\r\n`);
  assert.equal((await (await f.request('/tasks/' + id)).json()).loginUrl, url);
  const snapshot = await (await f.request('')).json();
  assert.deepEqual(snapshot.tasks, [
    {
      id,
      machineId: f.machineId,
      provider: 'claude',
      operation: 'login',
      status: 'running',
    },
  ]);
  assert.ok(!JSON.stringify(snapshot.tasks).includes(url));
  assert.equal(
    (await f.request(base + '/install', 'POST', { confirm: true })).status,
    409,
  );
  await f.request(`/tasks/${id}/input`, 'POST', {
    input: 'private-code-fixture',
  });
  assert.equal(received, 'private-code-fixture\r');
  const task = await (await f.request('/tasks/' + id)).json();
  assert.ok(!task.output.includes('private-code-fixture'));
  assert.ok(!task.output.includes('\x1b'));
  assert.ok(!('process' in task || 'secrets' in task));
  events.emit('close', 0);
  assert.equal(
    (await (await f.request('/tasks/' + id)).json()).status,
    'success',
  );
  assert.deepEqual((await (await f.request('')).json()).tasks, []);
  assert.equal((await f.request(base + '/logout', 'POST')).status, 400);
  assert.equal(
    (await f.request(base + '/logout', 'POST', { confirm: true })).status,
    202,
  );
  assert.deepEqual(
    operations.map((o) => o.operation),
    ['login', 'logout'],
  );
});

test('OpenCode ACP requires per-action permission, rejects permanent grants and can be stopped', async (t) => {
  const f = await fixture(t);
  const project = await (
    await f.request('/projects', 'POST', {
      name: 'ACP',
      machineId: f.machineId,
      path: process.platform === 'win32' ? 'D:\\test' : '/test',
    })
  ).json();
  const s = await (
    await f.request('/sessions', 'POST', {
      projectId: project.id,
      provider: 'opencode',
    })
  ).json();
  assert.equal(
    (await f.request(`/sessions/${s.id}/message`, 'POST', { message: 'test' }))
      .status,
    202,
  );
  const read = async () => await (await f.request(`/sessions/${s.id}`)).json();
  const waiting = await waitFor(read, (s) => s.status === 'approval');
  assert.equal(waiting.nativeId, 'native-acp');
  const second = await (
    await f.request('/sessions', 'POST', {
      projectId: project.id,
      provider: 'opencode',
    })
  ).json();
  assert.equal(
    (
      await f.request(`/sessions/${second.id}/message`, 'POST', {
        message: 'parallel turn',
      })
    ).status,
    202,
  );
  const readSecond = async () =>
    await (await f.request(`/sessions/${second.id}`)).json();
  await waitFor(readSecond, (s) => s.status === 'approval');
  assert.equal(
    (
      await f.request(`/sessions/${s.id}/approval`, 'POST', {
        id: 'permission-1',
        decision: 'always',
      })
    ).status,
    400,
  );
  assert.equal(
    (await f.request(`/sessions/${s.id}/stop`, 'POST', {})).status,
    200,
  );
  const stopped = await read();
  assert.equal(stopped.status, 'interrupted');
  assert.deepEqual(stopped.approvals, []);
  assert.ok(f.calls.some((c) => c.method === 'session/cancel'));
  assert.equal((await readSecond()).status, 'approval');
  assert.equal(
    (
      await f.request(`/sessions/${second.id}/approval`, 'POST', {
        id: 'permission-1',
        decision: 'once',
      })
    ).status,
    200,
  );
  const complete = await waitFor(readSecond, (s) => s.status === 'idle');
  assert.equal(complete.messages.at(-1).content, 'Ответ OpenCode');
});

test('workspace mode disables legacy root deployment and LLM endpoints', async (t) => {
  const f = await fixture(t, { legacyApi: false });
  for (const path of [
    '/projects',
    '/llm/settings',
    '/servers/00000000-0000-0000-0000-000000000000/provision',
  ]) {
    const response = await fetch(f.base + '/api' + path, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${f.token}`,
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    assert.equal(response.status, 410);
  }
  assert.equal((await f.request('')).status, 200);
});

test('standalone chats run in the machine home, move to a project on the same machine and survive removing the folder', async (t) => {
  const home =
    process.platform === 'win32' ? 'D:\\Users\\owner' : '/home/owner';
  const folder =
    process.platform === 'win32'
      ? 'D:\\Projects\\workspace'
      : '/home/owner/workspace';
  const f = await fixture(t, { resolveHome: async () => home });
  assert.equal(
    (await f.request('/sessions', 'POST', { provider: 'codex' })).status,
    404,
  );
  const chat = await (
    await f.request('/sessions', 'POST', {
      provider: 'codex',
      machineId: f.machineId,
    })
  ).json();
  assert.equal(chat.projectId, null);
  assert.equal(chat.cwd, home);
  assert.equal(chat.mode, 'read-only');
  await f.request(`/sessions/${chat.id}/message`, 'POST', {
    message: 'Standalone message',
  });
  const read = async () =>
    await (await f.request(`/sessions/${chat.id}`)).json();
  await waitFor(read, (s) => s.status === 'approval');
  assert.equal(
    f.calls.find((c) => c.method === 'thread/start').params.cwd,
    home,
  );
  assert.equal(
    (await f.request(`/sessions/${chat.id}`, 'PATCH', { projectId: null }))
      .status,
    409,
  );
  await f.request(`/sessions/${chat.id}/approval`, 'POST', {
    id: 'permission-1',
    decision: 'accept',
  });
  await waitFor(read, (s) => s.status === 'idle');
  const project = await (
    await f.request('/projects', 'POST', {
      name: 'Workspace',
      machineId: f.machineId,
      path: folder,
    })
  ).json();
  assert.equal(
    (
      await f.request(`/projects/${project.id}`, 'PATCH', {
        name: 'Renamed workspace',
      })
    ).status,
    200,
  );
  const moved = await (
    await f.request(`/sessions/${chat.id}`, 'PATCH', { projectId: project.id })
  ).json();
  assert.equal(moved.projectId, project.id);
  assert.equal(moved.cwd, folder);
  assert.equal(moved.nativeId, 'native-thread');
  assert.equal((await read()).messages[0].content, 'Standalone message');
  await f.request(`/sessions/${chat.id}/message`, 'POST', {
    message: 'Continue in project',
  });
  await waitFor(read, (s) => s.status === 'approval');
  assert.equal(
    f.calls.find((c) => c.method === 'thread/resume').params.cwd,
    folder,
  );
  assert.equal(
    (await f.request(`/projects/${project.id}`, 'DELETE', {})).status,
    409,
  );
  await f.request(`/sessions/${chat.id}/approval`, 'POST', {
    id: 'permission-1',
    decision: 'accept',
  });
  await waitFor(read, (s) => s.status === 'idle');
  const otherMachine = randomUUID();
  f.store.save(
    'servers',
    {
      id: otherMachine,
      name: 'Other',
      platform: process.platform,
      transport: 'local',
    },
    {},
  );
  const other = await (
    await f.request('/projects', 'POST', {
      name: 'Other folder',
      machineId: otherMachine,
      path: folder,
    })
  ).json();
  assert.equal(
    (await f.request(`/sessions/${chat.id}`, 'PATCH', { projectId: other.id }))
      .status,
    409,
  );
  assert.equal((await read()).projectId, project.id);
  assert.equal(
    (await f.request(`/projects/${project.id}`, 'DELETE', {})).status,
    200,
  );
  const detached = await read();
  assert.equal(detached.projectId, null);
  assert.equal(detached.cwd, folder);
  assert.equal(detached.nativeId, 'native-thread');
  assert.ok(detached.messages.some((m) => m.content === 'Continue in project'));
});

test('services remain separate from real working folders; migration retains native chats, encrypted history and deployment data', async (t) => {
  const f = await fixture(t),
    serviceId = randomUUID(),
    importedId = randomUUID(),
    chatId = randomUUID(),
    realFolderId = randomUUID();
  const path =
    process.platform === 'win32' ? 'D:\\Projects\\service' : '/srv/service';
  f.store.save(
    'projects',
    {
      id: serviceId,
      name: 'Production service',
      serverId: f.machineId,
      repo: 'https://github.com/example/service',
      kind: 'web',
      status: 'running',
    },
    { env: 'PRIVATE_SERVICE_KEY=keep' },
  );
  f.store.save(
    'settings',
    {
      id: importedId,
      recordType: 'workspace',
      legacyProjectId: serviceId,
      name: 'Production service',
      machineId: f.machineId,
      path,
    },
    {},
  );
  f.store.save(
    'settings',
    {
      id: realFolderId,
      recordType: 'workspace',
      name: 'Real folder',
      machineId: f.machineId,
      path: path + '-source',
    },
    {},
  );
  f.store.save(
    'settings',
    {
      id: chatId,
      recordType: 'session',
      projectId: importedId,
      machineId: f.machineId,
      provider: 'opencode',
      nativeId: 'existing-acp-native',
      mode: 'workspace-write',
      status: 'idle',
      updatedAt: new Date().toISOString(),
    },
    {
      title: 'Private conversation title',
      messages: [
        { id: 'old-msg', role: 'user', content: 'Private existing message' },
      ],
      approvals: [],
    },
  );
  separateServices(f.store);
  separateServices(f.store);
  const snapshot = await (await f.request('')).json();
  assert.deepEqual(
    snapshot.projects.map((p) => p.id),
    [realFolderId],
  );
  assert.equal(snapshot.services[0].name, 'Production service');
  assert.equal(snapshot.sessions[0].projectId, null);
  assert.equal(snapshot.sessions[0].cwd, path);
  assert.equal(snapshot.sessions[0].nativeId, 'existing-acp-native');
  const chat = await (await f.request(`/sessions/${chatId}`)).json();
  assert.equal(chat.messages[0].content, 'Private existing message');
  assert.equal(chat.title, 'Private conversation title');
  assert.equal(
    f.store.get('projects', serviceId).secret.env,
    'PRIVATE_SERVICE_KEY=keep',
  );
  assert.equal(
    f.store.get('settings', importedId).recordType,
    'service_context',
  );
  assert.ok(!JSON.stringify(snapshot).includes('PRIVATE_SERVICE_KEY'));
  const row = f.store.db
    .prepare('SELECT data,secret FROM settings WHERE id=?')
    .get(chatId);
  assert.ok(!row.data.includes('Private conversation'));
  assert.ok(!row.secret.includes('Private existing'));
});

test('OpenCode standalone sessions receive a real absolute cwd without requiring a project', async (t) => {
  const home =
    process.platform === 'win32' ? 'D:\\Users\\owner' : '/home/owner';
  const f = await fixture(t, { resolveHome: async () => home });
  const s = await (
    await f.request('/sessions', 'POST', {
      machineId: f.machineId,
      provider: 'opencode',
    })
  ).json();
  assert.equal(s.projectId, null);
  assert.equal(s.cwd, home);
  await f.request(`/sessions/${s.id}/message`, 'POST', {
    message: 'Hello without project',
  });
  const read = async () => await (await f.request(`/sessions/${s.id}`)).json();
  await waitFor(read, (s) => s.status === 'approval');
  assert.equal(
    f.calls.find((c) => c.method === 'session/new').params.cwd,
    home,
  );
  await f.request(`/sessions/${s.id}/stop`, 'POST', {});
});

test('a manually named empty chat keeps its name after the first prompt', async (t) => {
  const f = await fixture(t, {
    resolveHome: async () =>
      process.platform === 'win32' ? 'D:\\Users\\owner' : '/home/owner',
  });
  const s = await (
    await f.request('/sessions', 'POST', {
      machineId: f.machineId,
      provider: 'codex',
    })
  ).json();
  await f.request(`/sessions/${s.id}`, 'PATCH', { title: 'Название вручную' });
  await f.request(`/sessions/${s.id}/message`, 'POST', {
    message: 'Первое сообщение',
  });
  const read = async () => await (await f.request(`/sessions/${s.id}`)).json();
  const current = await waitFor(read, (s) => s.status === 'approval');
  assert.equal(current.title, 'Название вручную');
  await f.request(`/sessions/${s.id}/stop`, 'POST', {});
});

test('process launch rejects unsupported providers, arbitrary operations and traversal on both platforms', () => {
  assert.throws(() => processSpec('shell', 'agent'));
  assert.throws(() => processSpec('codex', 'rm -rf /'));
  assert.deepEqual(processSpec('codex', 'install', 'win32').args, [
    'install',
    '--global',
    '@openai/codex',
  ]);
  assert.equal(
    processSpec('codex', 'install', 'linux').executable,
    '/bin/bash',
  );
  assert.ok(
    !processSpec('codex', 'install', 'linux').args[1].includes('npm install'),
  );
  assert.throws(() => projectPath('/project/../etc'));
  assert.throws(() => projectPath('C:\\project\\..\\Windows', 'win32'));
  assert.throws(() => projectPath('/tmp/hello\nworld'));
  assert.equal(
    projectPath('D:\\Projects\\hello', 'win32'),
    'D:\\Projects\\hello',
  );
});

test('RPC streams fragmented lines, handles timeouts and rejects pending work when transport closes', async () => {
  const p = {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    input: new PassThrough(),
    events: new EventEmitter(),
    close() {},
  };
  const rpc = new AgentRpc(p, { timeout: 30 });
  const request = rpc.request('hello');
  p.stdout.write('{"id":1,"res');
  p.stdout.write('ult":{"ok":true}}\n');
  assert.deepEqual(await request, { ok: true });
  await assert.rejects(rpc.request('timeout'), /не ответил/);
  const pending = rpc.request('later');
  rpc.close();
  await assert.rejects(pending, /отключён/);
});

test('RPC drops buffered and late agent notifications once the transport closes', () => {
  const process = {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    input: new PassThrough(),
    events: new EventEmitter(),
    close() {},
  };
  const rpc = new AgentRpc(process);
  const received = [];
  rpc.on('message', ({ method }) => {
    received.push(method);
    if (method === 'turn/completed') rpc.close();
  });
  process.stdout.write('{"method":"turn/completed"}\n{"method":"thread/status/changed"}\n');
  process.stdout.write('{"method":"account/updated"}\n');
  assert.deepEqual(received, ['turn/completed']);
});

test('live model catalogs paginate, cache, refresh and validate machine context without inference or secrets', async (t) => {
  const f = await fixture(t);
  const path = '/machines/' + f.machineId + '/agents/codex/models';
  const read = async (body = {}) =>
    (await f.request(path, 'POST', body)).json();
  const catalog = await read();
  assert.deepEqual(
    catalog.models.map((m) => m.id),
    ['model-from-agent', 'plain-model'],
  );
  assert.equal(catalog.models[0].reasoning[1].id, 'high');
  assert.equal(catalog.models[0].defaultReasoning, 'low');
  assert.equal(catalog.defaultModelId, 'model-from-agent');
  assert.ok(catalog.updatedAt);
  assert.ok(!JSON.stringify(catalog).includes('catalog-must-not-leak'));
  assert.equal(f.calls.filter((c) => c.method === 'model/list').length, 2);
  await read();
  assert.equal(f.calls.filter((c) => c.method === 'model/list').length, 2);
  await read({ refresh: true });
  assert.equal(f.calls.filter((c) => c.method === 'model/list').length, 4);
  assert.ok(
    !f.calls.some((c) =>
      ['thread/start', 'turn/start', 'session/prompt'].includes(c.method),
    ),
  );
  const alien = randomUUID();
  f.store.save(
    'settings',
    {
      id: alien,
      recordType: 'workspace',
      name: 'Other',
      machineId: randomUUID(),
      path: '/tmp',
    },
    {},
  );
  assert.equal(
    (await f.request(path, 'POST', { projectId: alien })).status,
    400,
  );
});

test('Codex model and reasoning persist, apply to the next turn and reject unsupported or active changes', async (t) => {
  const f = await fixture(t);
  const create = (body) =>
    f.request('/sessions', 'POST', {
      machineId: f.machineId,
      provider: 'codex',
      mode: 'read-only',
      ...body,
    });
  assert.equal((await create({ model: 'made-up-model' })).status, 409);
  assert.equal(
    (await create({ model: 'plain-model', reasoning: 'high' })).status,
    409,
  );
  assert.equal((await create({ reasoning: 'high' })).status, 400);
  const s = await (
    await create({ model: 'model-from-agent', reasoning: 'high' })
  ).json();
  assert.equal(s.reasoning, 'high');
  const endpoint = '/sessions/' + s.id;
  await f.request(endpoint + '/message', 'POST', {
    message: 'Test model selection',
  });
  const read = async () => (await f.request(endpoint)).json();
  await waitFor(read, (s) => s.status === 'approval');
  const turn = f.calls.find((c) => c.method === 'turn/start');
  assert.equal(turn.params.model, 'model-from-agent');
  assert.equal(turn.params.effort, 'high');
  assert.equal(
    (await f.request(endpoint, 'PATCH', { model: 'plain-model' })).status,
    409,
  );
  await f.request(endpoint + '/approval', 'POST', {
    id: 'permission-1',
    decision: 'accept',
  });
  await waitFor(read, (s) => s.status === 'idle');
  const changed = await (
    await f.request(endpoint, 'PATCH', { model: 'plain-model' })
  ).json();
  assert.equal(changed.reasoning, '');
  await f.request(endpoint + '/message', 'POST', {
    message: 'Continue with another model',
  });
  await waitFor(read, (s) => s.status === 'approval');
  assert.equal(
    f.calls.filter((c) => c.method === 'turn/start').at(-1).params.model,
    'plain-model',
  );
  assert.equal(
    f.calls.filter((c) => c.method === 'turn/start').at(-1).params.effort,
    null,
  );
  assert.ok(f.calls.some((c) => c.method === 'thread/resume'));
  assert.equal(
    (await read()).messages.filter((m) => m.role === 'user').length,
    2,
  );
});

test('OpenCode models use project config, discover dependent reasoning, reuse probes and apply native config IDs', async (t) => {
  const f = await fixture(t);
  const path = '/machines/' + f.machineId + '/agents/opencode/models';
  const first = await (await f.request(path, 'POST', {})).json();
  assert.deepEqual(
    first.models.map((m) => m.id),
    ['provider/reasoner', 'provider/plain'],
  );
  assert.equal(first.models[0].reasoning[1].id, 'deep');
  const next = await (
    await f.request(path, 'POST', { model: 'provider/plain' })
  ).json();
  assert.deepEqual(
    next.models.find((m) => m.id === 'provider/plain').reasoning,
    [],
  );
  assert.ok(f.calls.some((c) => c.method === 'session/load'));
  assert.equal(f.calls.filter((c) => c.method === 'session/new').length, 1);
  assert.ok(!f.calls.some((c) => c.method === 'session/prompt'));
  const refreshed = await (
    await f.request(path, 'POST', { model: 'removed-model', refresh: true })
  ).json();
  assert.equal(refreshed.models.length, 2);
  const s = await (
    await f.request('/sessions', 'POST', {
      machineId: f.machineId,
      provider: 'opencode',
      model: 'provider/reasoner',
      reasoning: 'deep',
    })
  ).json();
  assert.ok(s.id);
  const endpoint = '/sessions/' + s.id;
  await f.request(endpoint + '/message', 'POST', {
    message: 'Native ACP config test',
  });
  await waitFor(
    async () => (await f.request(endpoint)).json(),
    (s) => s.status === 'approval',
  );
  assert.ok(
    f.calls.some(
      (c) =>
        c.method === 'session/set_config_option' &&
        c.params.configId === 'thinking' &&
        c.params.value === 'deep',
    ),
  );
  assert.ok(!f.calls.some((c) => c.method === 'session/set_model'));
  await f.request(endpoint + '/stop', 'POST');
  const detail = await (await f.request(endpoint)).json();
  assert.ok(
    !detail.messages.some((m) => m.content === 'Replay must not be duplicated'),
  );
});

test('ACP legacy catalogs retain set_model fallback; grouped options and current-model-only effort stay capability driven', async () => {
  const state = {
    models: {
      currentModelId: 'old/a',
      availableModels: [
        { modelId: 'old/a', name: 'Old A' },
        { modelId: 'old/b', name: 'Old B' },
      ],
    },
  };
  const runtime = { nativeId: 'old-session', modelState: state };
  const calls = [];
  await setAcpSelection(
    {
      request: async (method, params) => {
        calls.push({ method, params });
        return {};
      },
    },
    runtime,
    'old/b',
  );
  assert.equal(calls[0].method, 'session/set_model');
  await assert.rejects(
    () =>
      setAcpSelection({ request: async () => ({}) }, runtime, 'old/b', 'high'),
    /reasoning/,
  );
  const grouped = acpOptions({
    configOptions: [
      {
        id: 'models',
        category: 'model',
        type: 'select',
        currentValue: 'p/a',
        options: [
          {
            group: 'p',
            name: 'Provider',
            options: [
              { value: 'p/a', name: 'A' },
              { value: 'p/b', name: 'B' },
            ],
          },
        ],
      },
      {
        id: 'depth',
        category: 'thought_level',
        type: 'select',
        currentValue: 'deep',
        options: [{ value: 'deep', name: 'Deep' }],
      },
    ],
  });
  assert.equal(grouped.models[0].group, 'Provider');
  assert.equal(grouped.models[0].reasoning[0].id, 'deep');
  assert.deepEqual(grouped.models[1].reasoning, []);
  await assert.rejects(
    () =>
      codexModels({ request: async () => ({ data: [], nextCursor: 'same' }) }),
    /повторяющуюся/,
  );
});

test('catalog failures can be retried and parallel reads share one probe whose process is closed', async () => {
  let opened = 0,
    closed = 0;
  const calls = [];
  const catalog = createModelCatalog({
    connectors: null,
    isClosed: () => false,
    openProcess: async () => {
      opened++;
      if (opened === 1) throw new Error('Agent requires sign-in');
      await new Promise((r) => setImmediate(r));
      return fakeAgent('codex', calls, () => closed++);
    },
  });
  const machine = { id: 'catalog-machine' };
  try {
    await assert.rejects(
      () => catalog.get(machine, 'codex', '/test'),
      /sign-in/,
    );
    const results = await Promise.all(
      Array.from({ length: 5 }, () => catalog.get(machine, 'codex', '/test')),
    );
    assert.equal(opened, 2);
    assert.equal(closed, 1);
    assert.ok(results.every((r) => r.models.length === 2));
    await catalog.get(machine, 'codex', '/test', { refresh: true });
    assert.equal(opened, 3);
    assert.equal(closed, 2);
    assert.ok(!calls.some((c) => c.method === 'turn/start'));
  } finally {
    catalog.close();
  }
});

test('installed Codex remains installed when app-server fails, and missing CLI keeps useful diagnostics', async (t) => {
  const broken = await fixture(t, {
    openProcess: async (m, opts) => {
      if (opts.operation === 'version') return fakeVersion(opts.provider);
      throw new Error('app-server failed hidden-ssh-password');
    },
  });
  const status = await (
    await broken.request('/machines/' + broken.machineId + '/agents/codex')
  ).json();
  assert.equal(status.installed, true);
  assert.equal(status.ready, false);
  assert.equal(status.version, 'codex 1.0.0');
  assert.match(status.error, /app-server failed/);
  assert.ok(!status.error.includes('hidden-ssh-password'));
  const absent = await fixture(t, {
    openProcess: async () => fakeVersion('codex', 127, 'codex: not found'),
  });
  const missing = await (
    await absent.request('/machines/' + absent.machineId + '/agents/codex')
  ).json();
  assert.equal(missing.installed, false);
  assert.equal(missing.missing, true);
  assert.match(missing.error, /not found/);
});

test('successful installation clears cached runtimes and models before checking the installed version again', async (t) => {
  const calls = [];
  let starts = 0,
    closed = 0;
  const f = await fixture(t, {
    openProcess: async (m, opts) => {
      if (opts.operation === 'version' || opts.operation === 'install')
        return fakeVersion(opts.provider);
      starts++;
      return fakeAgent(opts.provider, calls, () => closed++);
    },
  });
  const base = '/machines/' + f.machineId + '/agents/codex';
  assert.equal((await (await f.request(base)).json()).ready, true);
  await f.request(base + '/models', 'POST', {});
  assert.equal(starts, 2);
  const install = await (
    await f.request(base + '/install', 'POST', { confirm: true })
  ).json();
  await waitFor(
    async () => (await f.request('/tasks/' + install.id)).json(),
    (x) => x.status === 'success',
  );
  assert.equal(closed, 2);
  await f.request(base + '/models', 'POST', {});
  assert.equal(starts, 3);
  assert.equal((await (await f.request(base)).json()).ready, true);
  assert.equal(starts, 4);
});

test('an installation opening its SSH channel already reserves the machine against duplicate installs', async (t) => {
  let release,
    starting = false;
  const gate = new Promise((r) => {
    release = r;
  });
  const f = await fixture(t, {
    openProcess: async (m, opts) => {
      if (opts.operation === 'install') {
        starting = true;
        await gate;
      }
      return fakeVersion(opts.provider);
    },
  });
  const base = '/machines/' + f.machineId + '/agents/codex/install';
  const first = f.request(base, 'POST', { confirm: true });
  await waitFor(
    async () => starting,
    (x) => x,
  );
  const second = await f.request(base, 'POST', { confirm: true });
  assert.equal(second.status, 409);
  release();
  assert.equal((await first).status, 202);
});

test('account vault supports personal and work accounts, encrypts credentials, binds defaults and pins each chat independently', async (t) => {
  const brokers = fakeAccountBrokers(),
    f = await fixture(t, { accountOptions: brokers, allowAnyMachine: true });
  const create = async (name, key) => {
    const r = await f.request('/accounts', 'POST', {
      provider: 'codex',
      name,
      method: 'api',
      apiKey: key,
    });
    assert.equal(r.status, 201);
    return r.json();
  };
  const personal = await create('Personal', 'private-personal-key'),
    work = await create('Work', 'private-work-key');
  assert.equal(personal.status, 'connected');
  assert.equal(work.email, 'work@example.test');
  const row = f.store.db
    .prepare('SELECT data,secret FROM settings WHERE id=?')
    .get(personal.id);
  assert.ok(!row.data.includes('private-personal-key'));
  assert.ok(!row.secret.includes('private-personal-key'));
  assert.equal(
    f.store.get('settings', personal.id).secret.credentials.OPENAI_API_KEY,
    'private-personal-key',
  );
  const secondId = randomUUID();
  f.store.save(
    'servers',
    { ...f.store.list('servers')[0], id: secondId, name: 'Second computer' },
    {},
  );
  const bind = (m, a) =>
    f.request('/machines/' + m + '/agents/codex/account', 'POST', {
      accountId: a,
    });
  assert.equal((await bind(f.machineId, personal.id)).status, 200);
  await bind(secondId, personal.id);
  const make = (m) =>
    f
      .request('/sessions', 'POST', {
        machineId: m,
        provider: 'codex',
        mode: 'read-only',
      })
      .then((r) => r.json());
  const first = await make(f.machineId),
    second = await make(secondId);
  assert.equal(first.accountId, personal.id);
  assert.equal(first.profileId, first.id);
  await bind(f.machineId, work.id);
  const third = await make(f.machineId);
  assert.equal(third.accountId, work.id);
  assert.equal(
    (await (await f.request('/sessions/' + first.id)).json()).accountId,
    personal.id,
  );
  assert.equal(
    (
      await f.request('/sessions/' + first.id + '/message', 'POST', {
        message: 'First account context',
      })
    ).status,
    202,
  );
  const read = async () => (await f.request('/sessions/' + first.id)).json();
  await waitFor(read, (s) => s.status === 'approval');
  assert.ok(
    f.calls.some(
      (c) =>
        c.method === 'account/login/start' &&
        c.params.apiKey === 'private-personal-key',
    ),
  );
  assert.equal(
    (await f.request('/accounts/' + personal.id, 'DELETE', {})).status,
    409,
  );
  await f.request('/sessions/' + first.id + '/approval', 'POST', {
    id: 'permission-1',
    decision: 'accept',
  });
  await waitFor(read, (s) => s.status === 'idle');
  const switched = await (
    await f.request('/sessions/' + first.id, 'PATCH', { accountId: work.id })
  ).json();
  assert.equal(switched.accountId, work.id);
  assert.equal(switched.nativeId, 'native-thread');
  assert.equal(switched.profileId, first.id);
  await f.request('/sessions/' + first.id + '/message', 'POST', {
    message: 'Continue with work account',
  });
  await waitFor(read, (s) => s.status === 'approval');
  assert.ok(f.calls.some((c) => c.method === 'thread/resume'));
  assert.ok(
    f.calls.some(
      (c) =>
        c.method === 'account/login/start' &&
        c.params.apiKey === 'private-work-key',
    ),
  );
  await f.request('/sessions/' + first.id + '/approval', 'POST', {
    id: 'permission-1',
    decision: 'accept',
  });
  await waitFor(read, (s) => s.status === 'idle');
  assert.equal(
    (await read()).messages.filter((m) => m.role === 'user').length,
    2,
  );
  const snapshot = await (await f.request('')).json();
  assert.equal(snapshot.accounts.length, 2);
  assert.ok(!JSON.stringify(snapshot).includes('private-personal-key'));
  const detail = await (await f.request('/accounts/' + personal.id)).json();
  assert.ok(!('secret' in detail));
  assert.equal(
    (await f.request('/accounts/' + personal.id, 'DELETE', {})).status,
    200,
  );
  assert.equal(f.store.get('servers', secondId).agentAccounts.codex, null);
  assert.equal(
    (
      await f.request('/sessions/' + second.id + '/message', 'POST', {
        message: 'Revoked account must not run',
      })
    ).status,
    403,
  );
  assert.equal(
    (await f.request('/accounts/' + work.id, 'PATCH', { name: 'Work renamed' }))
      .status,
    200,
  );
});

test('Codex device authorization stays private, supplies access tokens only, and handles refresh without exposing approval requests', async (t) => {
  const brokers = fakeAccountBrokers(),
    f = await fixture(t, { accountOptions: brokers });
  const created = await (
    await f.request('/accounts', 'POST', {
      provider: 'codex',
      name: 'ChatGPT personal',
      method: 'oauth',
    })
  ).json();
  assert.equal(created.status, 'pending');
  assert.equal(created.login.userCode, 'SAFE-CODE');
  const flow = brokers.logins[0];
  flow.onLogin({ success: true });
  const account = await waitFor(
    async () => (await f.request('/accounts/' + created.id)).json(),
    (a) => a.status === 'connected',
  );
  assert.equal(account.email, 'personal@example.test');
  assert.ok(flow.closed);
  const session = await (
    await f.request('/sessions', 'POST', {
      machineId: f.machineId,
      provider: 'codex',
      accountId: account.id,
      mode: 'read-only',
    })
  ).json();
  await f.request('/sessions/' + session.id + '/message', 'POST', {
    message: 'Check external authorization',
  });
  const read = async () => (await f.request('/sessions/' + session.id)).json();
  await waitFor(read, (s) => s.status === 'approval');
  const login = f.calls.find(
    (c) =>
      c.method === 'account/login/start' &&
      c.params.type === 'chatgptAuthTokens',
  );
  assert.equal(login.params.chatgptAccountId, 'org-personal');
  assert.ok(login.params.accessToken);
  assert.ok(!JSON.stringify(f.calls).includes('private-refresh-org-personal'));
  assert.ok(
    f.calls.find((c) => c.method === 'initialize').params.capabilities
      .experimentalApi,
  );
  const native = f.processes.find((p) => p.emit && p.input);
  native.emit({
    id: 'refresh-auth',
    method: 'account/chatgptAuthTokens/refresh',
    params: { previousAccountId: 'org-personal' },
  });
  await waitFor(
    async () => f.calls.find((c) => c.id === 'refresh-auth' && !c.method),
    (x) => !!x,
  );
  assert.ok(
    f.calls.find((c) => c.id === 'refresh-auth' && !c.method).result
      .accessToken,
  );
  const beforeRefresh = brokers.refreshes;
  for (const id of ['concurrent-one', 'concurrent-two'])
    native.emit({
      id,
      method: 'account/chatgptAuthTokens/refresh',
      params: { previousAccountId: 'org-personal' },
    });
  await waitFor(
    async () =>
      f.calls.filter(
        (c) => ['concurrent-one', 'concurrent-two'].includes(c.id) && !c.method,
      ).length,
    (n) => n === 2,
  );
  assert.equal(
    brokers.refreshes - beforeRefresh,
    1,
    'concurrent refresh requests must reuse one rotating token refresh',
  );
  native.emit({
    id: 'wrong-account',
    method: 'account/chatgptAuthTokens/refresh',
    params: { previousAccountId: 'org-other' },
  });
  await waitFor(
    async () => f.calls.find((c) => c.id === 'wrong-account' && !c.method),
    (x) => !!x,
  );
  assert.ok(f.calls.find((c) => c.id === 'wrong-account' && !c.method).error);
  assert.equal((await read()).approvals.length, 1);
  assert.ok(
    !JSON.stringify(await read()).includes('private-refresh-org-personal'),
  );
  await f.request('/sessions/' + session.id + '/stop', 'POST');
});

test('OpenCode portable accounts use isolated profiles, preserve native chat history and serialize OAuth token updates', async (t) => {
  const brokers = fakeAccountBrokers(),
    f = await fixture(t, { accountOptions: brokers });
  const result = await (
    await f.request('/accounts', 'POST', {
      provider: 'opencode',
      vendor: 'openai',
      name: 'OpenCode OAuth',
      method: 'device',
    })
  ).json();
  assert.equal(result.status, 'pending');
  brokers.logins.at(-1).complete();
  const account = await waitFor(
    async () => (await f.request('/accounts/' + result.id)).json(),
    (a) => a.status === 'connected',
  );
  const first = await (
    await f.request('/sessions', 'POST', {
      machineId: f.machineId,
      provider: 'opencode',
      accountId: account.id,
    })
  ).json();
  const second = await (
    await f.request('/sessions', 'POST', {
      machineId: f.machineId,
      provider: 'opencode',
      accountId: account.id,
      mode: 'workspace-write',
    })
  ).json();
  await f.request('/sessions/' + first.id + '/message', 'POST', {
    message: 'Run a safe mocked turn',
  });
  const read = async () => (await f.request('/sessions/' + first.id)).json();
  await waitFor(read, (s) => s.status === 'approval');
  assert.equal(
    f.profiles.get(f.machineId + ':' + first.id).openai.type,
    'oauth',
  );
  const blocked = await f.request(
    '/machines/' + f.machineId + '/agents/opencode/models',
    'POST',
    { sessionId: second.id },
  );
  assert.equal(blocked.status, 409);
  assert.equal(
    (
      await f.request('/accounts/' + account.id + '/login', 'POST', {
        method: 'device',
      })
    ).status,
    409,
  );
  await f.request('/sessions/' + first.id + '/approval', 'POST', {
    id: 'permission-1',
    decision: 'once',
  });
  await waitFor(read, (s) => s.status === 'idle');
  assert.ok(!f.profiles.has(f.machineId + ':' + first.id));
  await f.request('/sessions/' + first.id + '/message', 'POST', {
    message: 'Resume native session',
  });
  await waitFor(read, (s) => s.status === 'approval');
  assert.ok(f.calls.some((c) => c.method === 'session/load'));
  assert.ok(
    f.opened.filter((p) => p.operation === 'agent').every((p) => p.profileId),
  );
  await f.request('/sessions/' + first.id + '/approval', 'POST', {
    id: 'permission-1',
    decision: 'once',
  });
  await waitFor(read, (s) => s.status === 'idle');
  assert.equal(
    (await read()).messages.filter((m) => m.role === 'user').length,
    2,
  );
  assert.ok(!JSON.stringify(await read()).includes('private-refresh'));
  const rows = f.store.list('settings');
  assert.ok(
    rows
      .filter((x) => x.recordType === 'account_target')
      .every((x) => !x.credentialPresent),
  );
});

test('unauthenticated Codex rejects before accepting or persisting the message and returns a durable sign-in explanation', async (t) => {
  const f = await fixture(t, {
    openProcess: async (m, opts) => {
      if (opts.operation === 'version') return fakeVersion('codex');
      const p = fakeAgent('codex', []),
        write = p.input.write.bind(p.input);
      p.input.write = (bytes) => {
        const request = JSON.parse(bytes.toString());
        if (request.method === 'account/read') {
          setImmediate(() =>
            p.emit({
              id: request.id,
              result: { account: null, requiresOpenaiAuth: true },
            }),
          );
          return true;
        }
        return write(bytes);
      };
      return p;
    },
  });
  const s = await (
    await f.request('/sessions', 'POST', {
      machineId: f.machineId,
      provider: 'codex',
    })
  ).json();
  const response = await f.request('/sessions/' + s.id + '/message', 'POST', {
    message: 'Keep this draft',
  });
  assert.equal(response.status, 403);
  const detail = await (await f.request('/sessions/' + s.id)).json();
  assert.equal(detail.messages.length, 0);
  assert.match(detail.authError, /авторизац/);
  assert.match(detail.errorMessage, /Настройках/);
});

test('account removal is confirmed, blocks active chats and preserves history without falling back to native credentials', async (t) => {
  const f = await fixture(t, { accountOptions: fakeAccountBrokers() });
  const a = await (
    await f.request('/accounts', 'POST', {
      provider: 'codex',
      name: 'Remove this account',
      method: 'api',
      apiKey: 'private-remove-test-key',
    })
  ).json();
  const accountUrl = `/accounts/${a.id}`,
    removeUrl = accountUrl + '/remove';
  const { project } = await deletionWorkspace(f);
  await f.request(`/machines/${f.machineId}/agents/codex/account`, 'POST', {
    accountId: a.id,
  });
  const s = await (
    await f.request('/sessions', 'POST', {
      projectId: project.id,
      provider: 'codex',
    })
  ).json();
  const read = async () => (await f.request('/sessions/' + s.id)).json();
  assert.equal(
    (await f.request(removeUrl, 'DELETE', { confirm: true }, 'wrong-owner'))
      .status,
    401,
  );
  assert.equal((await f.request(removeUrl, 'DELETE')).status, 400);
  await f.request(`/sessions/${s.id}/message`, 'POST', {
    message: 'Keep this chat history',
  });
  await waitFor(read, (s) => s.status === 'approval');
  assert.equal(
    (await f.request(removeUrl, 'DELETE', { confirm: true })).status,
    409,
  );
  assert.equal(f.store.get('servers', f.machineId).agentAccounts.codex, a.id);
  await f.request(`/sessions/${s.id}/approval`, 'POST', {
    id: 'permission-1',
    decision: 'accept',
  });
  await waitFor(read, (s) => s.status === 'idle');
  await f.request('/sessions/' + s.id, 'PATCH', { archived: true });
  const before = await read();
  assert.ok(before.messages.some((m) => m.role === 'assistant'));
  const marker = join(f.dir, 'keep-account-project-file.txt');
  writeFileSync(marker, 'user files remain');
  const removed = await f.request(removeUrl, 'DELETE', { confirm: true });
  assert.equal(removed.status, 200);
  assert.equal((await removed.json()).removedId, a.id);
  assert.equal(f.store.get('settings', a.id), null);
  assert.equal((await f.request(accountUrl)).status, 404);
  assert.ok(
    !(await (await f.request('/accounts')).json()).accounts.some(
      (x) => x.id === a.id,
    ),
  );
  assert.ok(
    !(await (await f.request('')).json()).accounts.some((x) => x.id === a.id),
  );
  assert.equal(f.store.get('servers', f.machineId).agentAccounts.codex, null);
  const after = await read();
  assert.equal(after.archived, true);
  assert.equal(
    after.accountId,
    a.id,
    'keep the unavailable identity instead of silently switching an existing chat',
  );
  assert.equal(after.nativeId, before.nativeId);
  assert.deepEqual(after.messages, before.messages);
  assert.equal(readFileSync(marker, 'utf8'), 'user files remain');
  await f.request('/sessions/' + s.id, 'PATCH', { archived: false });
  assert.equal(
    (
      await f.request(`/sessions/${s.id}/message`, 'POST', {
        message: 'Do not use the machine account',
      })
    ).status,
    404,
  );
  assert.deepEqual((await read()).messages, before.messages);
  await waitFor(
    async () =>
      f.store
        .list('settings')
        .filter(
          (x) => x.recordType === 'account_target' && x.accountId === a.id,
        ).length,
    (n) => n === 0,
  );
});

test('removing a pending account cancels its broker and late authentication cannot resurrect the record', async (t) => {
  const brokers = fakeAccountBrokers();
  let completeRead,
    reading = false;
  const f = await fixture(t, {
    accountOptions: {
      ...brokers,
      codexLogin: async (...args) => {
        const broker = await brokers.codexLogin(...args),
          read = broker.read;
        broker.read = async () => {
          reading = true;
          await new Promise((r) => {
            completeRead = r;
          });
          return read();
        };
        return broker;
      },
    },
  });
  const a = await (
    await f.request('/accounts', 'POST', {
      provider: 'codex',
      name: 'Pending removal',
      method: 'oauth',
    })
  ).json();
  brokers.logins[0].onLogin({ success: true });
  await waitFor(
    async () => reading,
    (x) => x,
  );
  assert.equal(
    (await f.request(`/accounts/${a.id}/remove`, 'DELETE', { confirm: true }))
      .status,
    200,
  );
  assert.equal(brokers.logins[0].closed, true);
  completeRead();
  await new Promise((r) => setImmediate(r));
  assert.equal(f.store.get('settings', a.id), null);
  assert.equal((await f.request(`/accounts/${a.id}`)).status, 404);
  const disconnected = await (
    await f.request('/accounts', 'POST', {
      provider: 'claude',
      name: 'Disconnected removal',
      method: 'api',
      apiKey: 'private-disconnected-fixture',
    })
  ).json();
  await f.request('/accounts/' + disconnected.id, 'DELETE');
  assert.equal(
    (await (await f.request('/accounts/' + disconnected.id)).json()).status,
    'disconnected',
  );
  assert.equal(
    (
      await f.request(`/accounts/${disconnected.id}/remove`, 'DELETE', {
        confirm: true,
      })
    ).status,
    200,
  );
  assert.equal(f.store.get('settings', disconnected.id), null);
});

test('deleted account credentials on an offline machine are cleaned after restart without retaining the account or its secrets', async (t) => {
  const f = await fixture(t);
  const a = await (
    await f.request('/accounts', 'POST', {
      provider: 'claude',
      name: 'Offline account',
      method: 'api',
      apiKey: 'private-offline-fixture',
    })
  ).json();
  const profileId = randomUUID(),
    targetId = `account-target:${f.machineId}:claude:${profileId}`;
  const machine = f.store.get('servers', f.machineId);
  machine.transport = 'connector';
  machine.status = 'offline';
  f.store.save('servers', machine);
  f.store.save(
    'settings',
    {
      id: targetId,
      recordType: 'account_target',
      machineId: f.machineId,
      profileId,
      accountId: a.id,
      provider: 'claude',
      format: 'claude',
      vendor: 'anthropic',
      credentialPresent: true,
    },
    {},
  );
  f.profiles.set(`${f.machineId}:${profileId}`, {
    env: { ANTHROPIC_API_KEY: 'private-offline-fixture' },
  });
  const result = await (
    await f.request(`/accounts/${a.id}/remove`, 'DELETE', { confirm: true })
  ).json();
  assert.equal(result.pendingCleanup, 1);
  assert.equal(f.store.get('settings', a.id), null);
  const target = f.store.get('settings', targetId);
  assert.equal(target.retired, true);
  assert.deepEqual(target.secret, {});
  assert.ok(!JSON.stringify(target).includes('private-offline-fixture'));
  f.app.hub.close();
  const cleaner = createAccounts(f.store, {
    openProcess: async (m, opts) =>
      fakeProfile({ machineId: m.id, ...opts }, f.profiles),
  });
  try {
    await cleaner.cleanupMachine({ ...machine, status: 'online' });
  } finally {
    cleaner.close();
  }
  assert.equal(f.profiles.size, 0);
  assert.equal(f.store.get('settings', targetId), null);
  assert.equal(f.store.get('settings', a.id), null);
});

test('an OpenCode chat can switch away from a deleted account with pending offline credentials without erasing the replacement', async (t) => {
  const f = await fixture(t, {
    accountOptions: fakeAccountBrokers(),
    nativeVersion: '2.0.29',
  });
  const make = async (name, apiKey) =>
    (
      await f.request('/accounts', 'POST', {
        provider: 'opencode',
        vendor: 'openai',
        name,
        method: 'key',
        apiKey,
      })
    ).json();
  const old = await make('Old OpenCode account', 'private-old-account-fixture'),
    next = await make(
      'Replacement OpenCode account',
      'private-next-account-fixture',
    );
  const s = await (
    await f.request('/sessions', 'POST', {
      machineId: f.machineId,
      provider: 'opencode',
      accountId: old.id,
    })
  ).json();
  const targetId = `account-target:${f.machineId}:opencode:${s.profileId}`;
  const machine = f.store.get('servers', f.machineId);
  f.store.save('servers', {
    ...machine,
    transport: 'connector',
    status: 'offline',
  });
  f.store.save(
    'settings',
    {
      id: targetId,
      recordType: 'account_target',
      machineId: f.machineId,
      profileId: s.profileId,
      accountId: old.id,
      provider: 'opencode',
      vendor: 'openai',
      format: 'opencode-v2',
      credentialPresent: true,
    },
    {},
  );
  f.profiles.set(
    `${f.machineId}:${s.profileId}`,
    f.store.get('settings', old.id).secret.credentials.native2,
  );
  assert.equal(
    (await f.request(`/accounts/${old.id}/remove`, 'DELETE', { confirm: true }))
      .status,
    200,
  );
  f.store.save('servers', machine);
  assert.equal(
    (await f.request(`/sessions/${s.id}`, 'PATCH', { accountId: next.id }))
      .status,
    200,
  );
  assert.equal(
    (
      await f.request(`/sessions/${s.id}/message`, 'POST', {
        message: 'Use the replacement account',
      })
    ).status,
    202,
  );
  const read = async () => (await f.request('/sessions/' + s.id)).json();
  await waitFor(read, (s) => s.status === 'approval');
  assert.equal(f.store.get('settings', targetId).accountId, next.id);
  assert.equal(
    f.profiles.get(`${f.machineId}:${s.profileId}`)[0].value.key,
    'private-next-account-fixture',
  );
  const cleaner = createAccounts(f.store, {
    openProcess: async (m, opts) =>
      fakeProfile({ machineId: m.id, ...opts }, f.profiles),
  });
  try {
    await cleaner.cleanupMachine(machine);
  } finally {
    cleaner.close();
  }
  assert.equal(
    f.profiles.get(`${f.machineId}:${s.profileId}`)[0].value.key,
    'private-next-account-fixture',
  );
  await f.request(`/sessions/${s.id}/stop`, 'POST');
  await waitFor(
    async () => f.profiles.size,
    (n) => n === 0,
  );
});

test('account removal waits for credential preparation so an in-flight model probe cannot write a key after deletion', async (t) => {
  const profiles = new Map(),
    calls = [];
  let written = false,
    release;
  const f = await fixture(t, {
    openProcess: async (m, opts) => {
      if (opts.operation.startsWith('profile-')) {
        const p = fakeProfile({ machineId: m.id, ...opts }, profiles);
        if (opts.operation === 'profile-write') {
          const emit = p.events.emit.bind(p.events);
          p.events.emit = (event, ...args) => {
            if (event === 'close') {
              written = true;
              release = () => emit(event, ...args);
              return true;
            }
            return emit(event, ...args);
          };
        }
        return p;
      }
      return fakeAgent('claude', calls);
    },
  });
  const a = await (
    await f.request('/accounts', 'POST', {
      provider: 'claude',
      name: 'Preparing removal',
      method: 'api',
      apiKey: 'private-preparing-fixture',
    })
  ).json();
  const models = f.request(
    `/machines/${f.machineId}/agents/claude/models`,
    'POST',
    { accountId: a.id },
  );
  await waitFor(
    async () => written,
    (x) => x,
  );
  assert.equal(
    (await f.request(`/accounts/${a.id}/remove`, 'DELETE', { confirm: true }))
      .status,
    409,
  );
  assert.equal(f.store.get('settings', a.id).status, 'connected');
  release();
  assert.equal((await models).status, 200);
  assert.equal(profiles.size, 0);
  assert.equal(
    (await f.request(`/accounts/${a.id}/remove`, 'DELETE', { confirm: true }))
      .status,
    200,
  );
  assert.equal(f.store.get('settings', a.id), null);
});

test('vault validates account/provider context and cancellation cannot leave an authenticated browser payload', async (t) => {
  const brokers = fakeAccountBrokers(),
    f = await fixture(t, { accountOptions: brokers });
  const a = await (
    await f.request('/accounts', 'POST', {
      provider: 'codex',
      name: 'Temporary',
      method: 'oauth',
    })
  ).json();
  assert.equal(
    (await f.request('/accounts', 'GET', null, 'wrong')).status,
    401,
  );
  assert.equal(
    (await f.request('/accounts/' + a.id + '/cancel', 'POST', {})).status,
    200,
  );
  const cancelled = await (await f.request('/accounts/' + a.id)).json();
  assert.equal(cancelled.status, 'disconnected');
  assert.ok(!cancelled.login);
  assert.ok(brokers.logins[0].closed);
  assert.equal(
    (
      await f.request('/sessions', 'POST', {
        machineId: f.machineId,
        provider: 'codex',
        accountId: a.id,
      })
    ).status,
    403,
  );
  const key = await (
    await f.request('/accounts', 'POST', {
      provider: 'codex',
      name: 'Work',
      method: 'api',
      apiKey: 'private-work-api-key',
    })
  ).json();
  assert.equal(
    (
      await f.request(
        '/machines/' + f.machineId + '/agents/opencode/account',
        'POST',
        { accountId: key.id },
      )
    ).status,
    400,
  );
  assert.equal(
    (
      await f.request('/sessions', 'POST', {
        machineId: f.machineId,
        provider: 'opencode',
        accountId: key.id,
      })
    ).status,
    400,
  );
});

test('OpenCode v-prefixed native versions transfer and revoke exact native credentials without interactive pickers', async (t) => {
  const f = await fixture(t, {
    accountOptions: fakeAccountBrokers(),
    nativeVersion: 'v2.0.29',
  });
  const a = await (
    await f.request('/accounts', 'POST', {
      provider: 'opencode',
      vendor: 'openai',
      name: 'Work',
      method: 'key',
      apiKey: 'private-v2-test-key',
    })
  ).json();
  const r = await f.request(
    `/machines/${f.machineId}/agents/opencode/models`,
    'POST',
    { accountId: a.id },
  );
  assert.equal(r.status, 200);
  assert.ok((await r.json()).models.length);
  const transfers = f.opened.filter((o) => o.operation.startsWith('profile-'));
  assert.ok(transfers.every((o) => o.profileFormat === 'opencode-v2'));
  const cleared = transfers.find((o) => o.operation === 'profile-clear');
  assert.match(cleared.profileCredential, /^cred_test/);
  assert.equal(cleared.profileVendor, 'openai');
  assert.equal(f.profiles.size, 0);
  assert.ok(
    f.store
      .list('settings')
      .filter((r) => r.recordType === 'account_target')
      .every((r) => !r.credentialPresent),
  );
});

test('cancelling an OAuth flow while its final read is pending cannot reconnect the account', async (t) => {
  const brokers = fakeAccountBrokers();
  let completeRead,
    reading = false;
  const f = await fixture(t, {
    accountOptions: {
      ...brokers,
      codexLogin: async (...args) => {
        const broker = await brokers.codexLogin(...args),
          read = broker.read;
        broker.read = async () => {
          reading = true;
          await new Promise((r) => {
            completeRead = r;
          });
          return read();
        };
        return broker;
      },
    },
  });
  const a = await (
    await f.request('/accounts', 'POST', {
      provider: 'codex',
      name: 'Cancelled',
      method: 'oauth',
    })
  ).json();
  brokers.logins[0].onLogin({ success: true });
  await waitFor(
    async () => reading,
    (x) => x,
  );
  assert.equal(
    (await f.request(`/accounts/${a.id}/cancel`, 'POST', {})).status,
    200,
  );
  completeRead();
  await new Promise((r) => setImmediate(r));
  const state = await (await f.request(`/accounts/${a.id}`)).json();
  assert.equal(state.status, 'disconnected');
  assert.ok(!f.store.get('settings', a.id).secret.credentials);
});

test('OpenCode recovers rotated credentials after interruption and discards copies from a previous login', async (t) => {
  const brokers = fakeAccountBrokers(),
    f = await fixture(t, { accountOptions: brokers });
  const result = await (
    await f.request('/accounts', 'POST', {
      provider: 'opencode',
      vendor: 'openai',
      name: 'Portable',
      method: 'device',
    })
  ).json();
  brokers.logins.at(-1).complete();
  await waitFor(
    async () => (await f.request(`/accounts/${result.id}`)).json(),
    (a) => a.status === 'connected',
  );
  async function abandoned(refresh, generation) {
    const a = f.store.get('settings', result.id),
      profileId = randomUUID();
    const credentials = { ...a.secret.credentials.legacy.openai, refresh };
    f.profiles.set(`${f.machineId}:${profileId}`, { openai: credentials });
    f.store.save(
      'settings',
      {
        id: `account-target:${f.machineId}:opencode:${profileId}`,
        recordType: 'account_target',
        machineId: f.machineId,
        profileId,
        accountId: a.id,
        provider: 'opencode',
        vendor: 'openai',
        format: 'opencode-v1',
        credentialPresent: true,
        authGeneration: generation,
      },
      {},
    );
    return profileId;
  }
  const dirty = await abandoned('rotated-after-crash', 1);
  assert.equal(
    (
      await f.request(
        `/machines/${f.machineId}/agents/opencode/models`,
        'POST',
        { accountId: result.id },
      )
    ).status,
    200,
  );
  assert.equal(
    f.store.get('settings', result.id).secret.credentials.legacy.openai.refresh,
    'rotated-after-crash',
  );
  assert.ok(!f.profiles.has(`${f.machineId}:${dirty}`));
  const a = f.store.get('settings', result.id);
  a.authGeneration = 2;
  f.store.save('settings', a, a.secret);
  const stale = await abandoned('old-invalidated-login', 1);
  assert.equal(
    (
      await f.request(
        `/machines/${f.machineId}/agents/opencode/models`,
        'POST',
        { accountId: result.id, refresh: true },
      )
    ).status,
    200,
  );
  assert.equal(
    f.store.get('settings', result.id).secret.credentials.legacy.openai.refresh,
    'rotated-after-crash',
  );
  assert.ok(!f.profiles.has(`${f.machineId}:${stale}`));
});

test('failed OpenCode authentication releases its OAuth lease and allows a fresh sign-in', async (t) => {
  const brokers = fakeAccountBrokers(),
    profiles = new Map();
  const f = await fixture(t, {
    accountOptions: brokers,
    openProcess: async (m, opts) => {
      if (opts.operation.startsWith('profile-'))
        return fakeProfile({ machineId: m.id, ...opts }, profiles);
      if (opts.operation === 'version') return fakeVersion(opts.provider);
      const p = fakeAgent(opts.provider, []),
        write = p.input.write.bind(p.input);
      p.input.write = (bytes) => {
        const message = JSON.parse(bytes.toString());
        if (message.method === 'session/prompt') {
          setImmediate(() =>
            p.emit({
              id: message.id,
              error: { message: '401 authentication rejected' },
            }),
          );
          return true;
        }
        return write(bytes);
      };
      return p;
    },
  });
  const a = await (
    await f.request('/accounts', 'POST', {
      provider: 'opencode',
      vendor: 'openai',
      name: 'Reconnect',
      method: 'device',
    })
  ).json();
  brokers.logins.at(-1).complete();
  await waitFor(
    async () => (await f.request(`/accounts/${a.id}`)).json(),
    (x) => x.status === 'connected',
  );
  const s = await (
    await f.request('/sessions', 'POST', {
      machineId: f.machineId,
      provider: 'opencode',
      accountId: a.id,
    })
  ).json();
  assert.equal(
    (
      await f.request(`/sessions/${s.id}/message`, 'POST', {
        message: 'Fail safely',
      })
    ).status,
    202,
  );
  const detail = await waitFor(
    async () => (await f.request(`/sessions/${s.id}`)).json(),
    (x) => x.status === 'error',
  );
  assert.match(detail.authError, /авторизац/);
  assert.equal(profiles.size, 0);
  assert.equal(
    (await f.request(`/accounts/${a.id}/login`, 'POST', { method: 'device' }))
      .status,
    200,
  );
});

test('stopping during agent initialization preserves the draft and never starts a model turn', async (t) => {
  let initialized, finish;
  const calls = [];
  const f = await fixture(t, {
    openProcess: async (_m, opts) => {
      const p = fakeAgent(opts.provider, calls),
        write = p.input.write.bind(p.input);
      p.input.write = (bytes) => {
        const m = JSON.parse(bytes.toString());
        if (m.method === 'initialize') {
          initialized = true;
          finish = () => write(bytes);
          return true;
        }
        return write(bytes);
      };
      return p;
    },
  });
  const s = await (
    await f.request('/sessions', 'POST', {
      machineId: f.machineId,
      provider: 'codex',
    })
  ).json();
  const sending = f.request(`/sessions/${s.id}/message`, 'POST', {
    message: 'Keep cancelled draft',
  });
  await waitFor(
    async () => initialized,
    (x) => x,
  );
  await f.request(`/sessions/${s.id}/stop`, 'POST', {});
  finish();
  assert.equal((await sending).status, 409);
  const detail = await (await f.request(`/sessions/${s.id}`)).json();
  assert.equal(detail.status, 'interrupted');
  assert.equal(detail.messages.length, 0);
  assert.ok(!calls.some((c) => c.method === 'turn/start'));
});

async function removal(f, kind, id, body = {}) {
  const url = `/removals/${kind}/${id}`,
    preview = await (await f.request(url)).json();
  return f.request(url, 'DELETE', {
    confirm: true,
    revision: preview.revision,
    confirmName: preview.name,
    ...body,
  });
}
async function deletionWorkspace(f) {
  const project = await (
    await f.request('/projects', 'POST', {
      name: 'Delete test folder',
      machineId: f.machineId,
      path: join(f.dir, 'workspace'),
    })
  ).json();
  const chat = await (
    await f.request('/sessions', 'POST', {
      projectId: project.id,
      provider: 'codex',
    })
  ).json();
  return { project, chat };
}
test('chat deletion is explicit, removes archived history from the panel and never touches project files', async (t) => {
  const f = await fixture(t),
    { project, chat } = await deletionWorkspace(f);
  const file = join(f.dir, 'keep-this-file.txt');
  writeFileSync(file, 'untouched');
  await f.request(`/sessions/${chat.id}`, 'PATCH', { archived: true });
  assert.equal(
    (await f.request(`/sessions/${chat.id}`, 'DELETE', {})).status,
    400,
  );
  const plan = await (await f.request(`/removals/chat/${chat.id}`)).json();
  assert.equal(plan.chats, 1);
  assert.equal(plan.secret, undefined);
  assert.equal(plan.messages, undefined);
  assert.equal((await removal(f, 'chat', chat.id)).status, 200);
  assert.equal((await f.request(`/sessions/${chat.id}`)).status, 404);
  assert.equal((await removal(f, 'chat', chat.id)).status, 404);
  assert.ok(f.store.get('settings', project.id));
  assert.equal(readFileSync(file, 'utf8'), 'untouched');
  assert.equal(f.opened.length, 0);
});
test('deleting a project preserves its chats by default, including archived native history and original cwd', async (t) => {
  const f = await fixture(t),
    { project, chat } = await deletionWorkspace(f);
  const full = f.store.get('settings', chat.id);
  full.archived = true;
  full.nativeId = 'native-keep';
  full.secret.messages = [{ role: 'user', content: 'private history' }];
  delete full.cwd;
  f.store.save('settings', full);
  assert.equal((await removal(f, 'project', project.id)).status, 200);
  const detail = await (await f.request(`/sessions/${chat.id}`)).json();
  assert.equal(detail.projectId, null);
  assert.equal(detail.cwd, project.path);
  assert.equal(detail.nativeId, 'native-keep');
  assert.equal(detail.archived, true);
  assert.equal(detail.messages[0].content, 'private history');
  assert.equal(f.store.get('settings', project.id), null);
});
test('deleting a project together with its chats removes archived chats without touching unrelated folders', async (t) => {
  const f = await fixture(t),
    { project, chat } = await deletionWorkspace(f);
  const other = await (
    await f.request('/projects', 'POST', {
      name: 'Other',
      machineId: f.machineId,
      path: join(f.dir, 'other'),
    })
  ).json();
  const second = await (
    await f.request('/sessions', 'POST', {
      projectId: project.id,
      provider: 'codex',
    })
  ).json();
  await f.request(`/sessions/${second.id}`, 'PATCH', { archived: true });
  const response = await removal(f, 'project', project.id, {
    deleteChats: true,
  });
  assert.equal(response.status, 200);
  assert.deepEqual(
    new Set((await response.json()).deletedChats),
    new Set([chat.id, second.id]),
  );
  assert.ok(f.store.get('settings', other.id));
});
test('machine removal deletes linked panel records atomically, preserves accounts and leaves other machines intact', async (t) => {
  const f = await fixture(t),
    { project, chat } = await deletionWorkspace(f),
    serviceId = randomUUID(),
    accountId = randomUUID(),
    secondId = randomUUID();
  f.store.save(
    'projects',
    {
      id: serviceId,
      serverId: f.machineId,
      name: 'Running service',
      status: 'running',
    },
    { env: 'PRIVATE=service-secret' },
  );
  f.store.save(
    'settings',
    {
      id: randomUUID(),
      recordType: 'service_context',
      machineId: f.machineId,
      legacyProjectId: serviceId,
    },
    {},
  );
  f.store.save(
    'settings',
    {
      id: accountId,
      recordType: 'agent_account',
      provider: 'codex',
      name: 'Personal',
      status: 'connected',
    },
    { credentials: { OPENAI_API_KEY: 'keep-account-key' } },
  );
  f.store.save('servers', { id: secondId, name: 'Another server' }, {});
  const preview = await (
    await f.request(`/removals/machine/${f.machineId}`)
  ).json();
  assert.equal(preview.projects, 1);
  assert.equal(preview.chats, 1);
  assert.equal(preview.services, 1);
  assert.equal(
    (await removal(f, 'machine', f.machineId, { confirmName: 'incorrect' }))
      .status,
    400,
  );
  const response = await removal(f, 'machine', f.machineId);
  assert.equal(response.status, 200);
  assert.equal(f.store.get('servers', f.machineId), null);
  assert.equal(f.store.get('settings', project.id), null);
  assert.equal(f.store.get('settings', chat.id), null);
  assert.equal(f.store.get('projects', serviceId), null);
  assert.ok(f.store.get('servers', secondId));
  assert.equal(
    f.store.get('settings', accountId).secret.credentials.OPENAI_API_KEY,
    'keep-account-key',
  );
  assert.equal(f.opened.length, 0);
});
test('active chats and stale confirmations block the entire removal without partially deleting related records', async (t) => {
  const f = await fixture(t),
    { project, chat } = await deletionWorkspace(f);
  const url = `/removals/machine/${f.machineId}`,
    preview = await (await f.request(url)).json();
  await f.request('/sessions', 'POST', {
    projectId: project.id,
    provider: 'codex',
  });
  assert.equal(
    (
      await f.request(url, 'DELETE', {
        confirm: true,
        revision: preview.revision,
        confirmName: preview.name,
      })
    ).status,
    409,
  );
  const full = f.store.get('settings', chat.id);
  full.status = 'approval';
  f.store.save('settings', full);
  assert.equal((await removal(f, 'machine', f.machineId)).status, 409);
  assert.equal(
    (await removal(f, 'project', project.id, { deleteChats: true })).status,
    409,
  );
  assert.equal((await removal(f, 'chat', chat.id)).status, 409);
  assert.ok(f.store.get('settings', project.id));
  assert.ok(f.store.get('servers', f.machineId));
});
test('service deletion works with legacy API disabled, preserving chats, native IDs and every remote process', async (t) => {
  const f = await fixture(t),
    { project, chat } = await deletionWorkspace(f),
    id = randomUUID();
  f.store.save(
    'projects',
    { id, serverId: f.machineId, name: 'Service', status: 'running' },
    { env: 'SECRET=value' },
  );
  const full = f.store.get('settings', chat.id);
  full.serviceId = id;
  full.nativeId = 'keep-native';
  f.store.save('settings', full);
  assert.equal((await removal(f, 'service', id)).status, 200);
  assert.equal(f.store.get('projects', id), null);
  assert.ok(f.store.get('settings', project.id));
  assert.equal(f.store.get('settings', chat.id).nativeId, 'keep-native');
  assert.equal(f.store.get('settings', chat.id).serviceId, undefined);
  assert.equal(f.opened.length, 0);
});
test('machine and service removal inspect the full job journal beyond the newest 100 operations', async (t) => {
  const f = await fixture(t),
    id = randomUUID();
  f.store.save(
    'projects',
    { id, serverId: f.machineId, name: 'Service', status: 'running' },
    {},
  );
  for (let i = 0; i < 110; i++)
    f.store.save('jobs', {
      id: randomUUID(),
      status: 'success',
      createdAt: '2026-01-01',
      logs: [],
    });
  f.store.save('jobs', {
    id: randomUUID(),
    projectId: id,
    serverId: f.machineId,
    status: 'pending',
    createdAt: '2000-01-01',
    logs: [],
  });
  assert.equal((await removal(f, 'service', id)).status, 409);
  assert.equal((await removal(f, 'machine', f.machineId)).status, 409);
  assert.ok(f.store.get('projects', id));
  assert.ok(f.store.get('servers', f.machineId));
});
test('a chat being created cannot resurrect an already deleted machine or leave an orphan session', async (t) => {
  let release, started;
  const ready = new Promise((resolve) => {
    started = resolve;
  });
  const f = await fixture(t, {
    resolveHome: async () => {
      started();
      return new Promise((resolve) => {
        release = resolve;
      });
    },
  });
  const opening = f.request('/sessions', 'POST', {
    machineId: f.machineId,
    provider: 'codex',
  });
  await ready;
  assert.equal((await removal(f, 'machine', f.machineId)).status, 200);
  release(process.cwd());
  assert.equal((await opening).status, 409);
  assert.equal(f.store.get('servers', f.machineId), null);
  assert.equal(
    f.store.list('settings').filter((s) => s.recordType === 'session').length,
    0,
  );
});

test('deleting a chat retires only its isolated credentials, keeping the shared account usable', async (t) => {
  const f = await fixture(t, { accountOptions: fakeAccountBrokers() }),
    { chat } = await deletionWorkspace(f);
  const a = await (
    await f.request('/accounts', 'POST', {
      provider: 'codex',
      name: 'Personal',
      method: 'api',
      apiKey: 'private-test-key',
    })
  ).json();
  const full = f.store.get('settings', chat.id);
  full.accountId = a.id;
  full.profileId = chat.id;
  f.store.save('settings', full);
  const targetId = `account-target:${f.machineId}:codex:${chat.id}`;
  f.store.save(
    'settings',
    {
      id: targetId,
      recordType: 'account_target',
      machineId: f.machineId,
      profileId: chat.id,
      accountId: a.id,
      provider: 'codex',
      format: 'codex',
      credentialPresent: true,
    },
    {},
  );
  f.profiles.set(`${f.machineId}:${chat.id}`, {
    OPENAI_API_KEY: 'private-test-key',
  });
  assert.equal((await removal(f, 'chat', chat.id)).status, 200);
  await waitFor(
    async () => f.store.get('settings', targetId),
    (value) => value === null,
  );
  assert.equal(f.profiles.has(`${f.machineId}:${chat.id}`), false);
  assert.equal(
    f.store.get('settings', a.id).secret.credentials.OPENAI_API_KEY,
    'private-test-key',
  );
  assert.ok(f.opened.every((o) => o.operation === 'profile-clear'));
});
test('deleting an OpenCode chat saves a pending rotated OAuth token before clearing its remote copy', async (t) => {
  const f = await fixture(t),
    { chat } = await deletionWorkspace(f),
    accountId = randomUUID();
  const old = {
    type: 'oauth',
    access: 'old-access',
    refresh: 'old-refresh',
    expires: Date.now() + 3600000,
  };
  f.store.save(
    'settings',
    {
      id: accountId,
      recordType: 'agent_account',
      name: 'OAuth',
      provider: 'opencode',
      vendor: 'openai',
      authType: 'oauth',
      status: 'connected',
      authGeneration: 1,
    },
    { credentials: { legacy: { openai: old } } },
  );
  const full = f.store.get('settings', chat.id);
  full.provider = 'opencode';
  full.accountId = accountId;
  full.profileId = chat.id;
  f.store.save('settings', full);
  const targetId = `account-target:${f.machineId}:opencode:${chat.id}`;
  f.store.save(
    'settings',
    {
      id: targetId,
      recordType: 'account_target',
      machineId: f.machineId,
      profileId: chat.id,
      accountId,
      provider: 'opencode',
      vendor: 'openai',
      format: 'opencode-v1',
      authGeneration: 1,
      credentialPresent: true,
    },
    {},
  );
  f.profiles.set(`${f.machineId}:${chat.id}`, {
    openai: { ...old, access: 'rotated-access', refresh: 'rotated-refresh' },
  });
  assert.equal((await removal(f, 'chat', chat.id)).status, 200);
  await waitFor(
    async () => f.store.get('settings', targetId),
    (value) => value === null,
  );
  assert.equal(
    f.store.get('settings', accountId).secret.credentials.legacy.openai.refresh,
    'rotated-refresh',
  );
  assert.equal(f.profiles.size, 0);
});
test('removing an offline machine with uncleared credentials requires a separate explicit acknowledgement', async (t) => {
  const f = await fixture(t),
    { chat } = await deletionWorkspace(f);
  const targetId = `account-target:${f.machineId}:codex:${chat.id}`;
  f.store.save(
    'settings',
    {
      id: targetId,
      recordType: 'account_target',
      machineId: f.machineId,
      profileId: chat.id,
      accountId: randomUUID(),
      provider: 'codex',
      credentialPresent: true,
    },
    {},
  );
  assert.equal((await removal(f, 'machine', f.machineId)).status, 409);
  assert.ok(f.store.get('servers', f.machineId));
  assert.ok(f.store.get('settings', chat.id));
  assert.equal(
    (
      await removal(f, 'machine', f.machineId, {
        allowUnclearedCredentials: true,
      })
    ).status,
    200,
  );
  assert.equal(f.store.get('settings', targetId), null);
  assert.equal(f.opened.length, 0);
});

test('a stopped chat can be deleted without late agent events recreating it', async (t) => {
  const f = await fixture(t),
    { chat } = await deletionWorkspace(f);
  assert.equal(
    (
      await f.request(`/sessions/${chat.id}/message`, 'POST', {
        message: 'Test only',
      })
    ).status,
    202,
  );
  await waitFor(
    async () => (await f.request(`/sessions/${chat.id}`)).json(),
    (s) => s.status === 'approval',
  );
  assert.equal((await removal(f, 'chat', chat.id)).status, 409);
  await f.request(`/sessions/${chat.id}/stop`, 'POST', {});
  assert.equal((await removal(f, 'chat', chat.id)).status, 200);
  for (const process of f.processes)
    process.emit?.({
      method: 'turn/completed',
      params: { turn: { status: 'completed' } },
    });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.store.get('settings', chat.id), null);
});
test('machine deletion is blocked while an agent installation is still opening', async (t) => {
  let finish,
    started = false;
  const gate = new Promise((resolve) => {
    finish = resolve;
  });
  const f = await fixture(t, {
    openProcess: async (_m, options) => {
      if (options.operation === 'install') {
        started = true;
        await gate;
      }
      return fakeVersion(options.provider);
    },
  });
  const installing = f.request(
    `/machines/${f.machineId}/agents/codex/install`,
    'POST',
    { confirm: true },
  );
  await waitFor(
    async () => started,
    (value) => value,
  );
  assert.equal((await removal(f, 'machine', f.machineId)).status, 409);
  finish();
  assert.equal((await installing).status, 202);
  assert.ok(f.store.get('servers', f.machineId));
});

test('machine notes and unrestricted display names persist independently of the connection and list order', async (t) => {
  const f = await fixture(t);
  const secondId = randomUUID();
  const original = f.store.get('servers', f.machineId);
  f.store.save('servers', { id: secondId, name: 'Offline', transport: 'connector', status: 'offline' }, {});
  const metadata = '/machines/' + f.machineId + '/metadata';
  const name = '🛠 Сервер #1 / тест и мониторинг';
  const notes = 'Первая строка\nВторая строка';
  assert.equal((await f.request(metadata, 'PATCH', { name, notes })).status, 200);
  assert.equal((await f.request(metadata, 'PATCH', { name: 'а'.repeat(65) })).status, 400);
  assert.equal((await f.request(metadata, 'PATCH', { notes: 'а'.repeat(4001) })).status, 400);
  assert.deepEqual(f.store.get('servers', f.machineId), { ...original, name, notes });
  const previousIds = [f.machineId, secondId];
  const ids = [secondId, f.machineId];
  assert.equal((await f.request('/machines/order', 'PATCH', { previousIds, ids })).status, 200);
  assert.equal((await f.request('/machines/order', 'PATCH', { previousIds, ids })).status, 409);
  assert.equal((await f.request('/machines/order', 'PATCH', { previousIds: ids, ids: [secondId, secondId] })).status, 400);
  const snapshot = await (await fetch(f.base + '/api/state', {
    headers: { Authorization: 'Bearer ' + f.token },
  })).json();
  assert.deepEqual(snapshot.servers.map(({ id }) => id), ids);
  assert.equal(snapshot.servers[1].notes, notes);
  assert.equal(snapshot.servers[1].secret, undefined);
  const newId = randomUUID();
  f.store.save('servers', { id: newId, name: 'New' }, {});
  assert.deepEqual(f.store.snapshot().servers.map(({ id }) => id), [...ids, newId]);
  assert.equal((await f.request(metadata, 'PATCH', { notes: '' })).status, 200);
  assert.equal(f.store.get('servers', f.machineId).notes, '');
});

test('release checks use the installed agent release line and never start an installer', async (t) => {
  const urls = [];
  const f = await fixture(t, {
    nativeVersion: '1.19.3',
    fetchReleases: async (url) => {
      urls.push(url);
      return Response.json({ latest: url.includes('opencode-ai') ? '1.19.5' : '1.19.3' });
    },
  });
  const base = '/machines/' + f.machineId + '/agents/';
  const opencode = await f.request(base + 'opencode/updates');
  assert.equal(opencode.status, 200);
  assert.deepEqual(await opencode.json(), { installedVersion: '1.19.3', latestVersion: '1.19.5', updateAvailable: true });
  assert.equal((await (await f.request(base + 'codex/updates')).json()).updateAvailable, false);
  assert.deepEqual(urls, [
    'https://registry.npmjs.org/-/package/opencode-ai/dist-tags',
    'https://registry.npmjs.org/-/package/%40openai%2Fcodex/dist-tags',
  ]);
  assert.deepEqual(f.opened.map(({ operation }) => operation), ['version', 'version']);
  const task = await f.request(base + 'opencode/update', 'POST', { confirm: true });
  assert.equal(task.status, 202);
  assert.equal(f.opened.find(({ operation }) => operation === 'update').updateTarget, '1.19.5');
});

test('agent maintenance scopes the active-chat check to the chosen agent and machine', async (t) => {
  let openUpdate;
  const opening = new Promise((resolve) => { openUpdate = resolve; });
  let releaseUpdate;
  const gate = new Promise((resolve) => { releaseUpdate = resolve; });
  const f = await fixture(t, {
    openProcess: async (_machine, { provider, operation }) => {
      if (operation === 'update') {
        openUpdate();
        await gate;
      }
      return fakeVersion(provider);
    },
  });
  const secondId = randomUUID();
  f.store.save('servers', { id: secondId, name: 'Second', transport: 'local' }, {});
  const saveChat = (machineId, provider, status = 'running') => {
    const id = randomUUID();
    f.store.save('settings', { id, recordType: 'session', machineId, provider, status, cwd: f.dir, projectId: null },
      { messages: [], approvals: [] });
    return id;
  };
  saveChat(f.machineId, 'opencode');
  saveChat(secondId, 'codex');
  const same = saveChat(f.machineId, 'codex', 'approval');
  const base = '/machines/' + f.machineId + '/agents/codex/';
  assert.equal((await f.request(base + 'install', 'POST', { confirm: true })).status, 409);
  assert.equal((await f.request(base + 'update', 'POST', { confirm: true })).status, 409);
  const idle = f.store.get('settings', same);
  f.store.save('settings', { ...idle, status: 'idle' });
  assert.equal((await f.request(base + 'install', 'POST', {})).status, 400);
  const installing = await f.request(base + 'install', 'POST', { confirm: true });
  assert.equal(installing.status, 202);
  const installTask = await installing.json();
  await waitFor(async () => (await f.request('/tasks/' + installTask.id)).json(), ({ status }) => status === 'success');
  const updating = f.request(base + 'update', 'POST', { confirm: true });
  await opening;
  try {
    assert.equal((await f.request('/sessions/' + same + '/message', 'POST', { message: 'Should wait' })).status, 409);
  } finally {
    releaseUpdate();
  }
  assert.equal((await updating).status, 202);
});
