import assert from 'node:assert/strict';
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
} from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import ssh2 from 'ssh2';
import {
  inlineMentionRanges,
  mentionQuery,
  mentionText,
  unwrapChatTargetsInput,
} from '../lib/chat-references.mjs';
import { unwrapServiceCustomizationInput } from '../lib/service-customization.mjs';
import { serviceHasChat } from '../lib/service-workspace.mjs';
import { createChatTargets } from '../runner/chat-targets.mjs';
import { createHub } from '../runner/hub.mjs';
import { createMcpAccess } from '../runner/mcp-access.mjs';
import { connectionRules } from '../runner/mcp-catalog.mjs';
import { controlServiceSource } from '../runner/service-runtime.mjs';
import { openStore } from '../runner/store.mjs';

test('mention suggestions recognize typed queries without reopening existing tags', () => {
  const name = mentionText('Веб сервис');
  const saved = `Логи ${name}`;
  const mentions = [{ kind: 'service', start: 5, end: saved.length }];
  assert.equal(mentionQuery('dev@example.com', 15, []), null);
  assert.deepEqual(mentionQuery('статус @сервер?', 14, []), {
    start: 7,
    end: 14,
    query: 'сервер',
  });
  assert.equal(mentionQuery(saved, saved.length, mentions), null);
});

test('inline history uses the saved position of repeated names and restores unambiguous legacy mentions', () => {
  const text = 'Пример @prod, проверь @prod.';
  const start = text.lastIndexOf('@prod');
  const mention = { id: 'prod', text: '@prod' };
  const selected = { ...mention, start, end: start + mention.text.length };
  assert.deepEqual(inlineMentionRanges(text, [selected]), [selected]);
  assert.deepEqual(inlineMentionRanges(text, [mention]), []);
  assert.deepEqual(inlineMentionRanges('dev@prod и @prod.', [mention]), [
    { ...mention, start: 11, end: 16 },
  ]);
});

test('legacy panel chats restore owner-selected machines without trusting native transcript mentions', () => {
  const prod = { kind: 'machine', id: randomUUID(), name: 'Prod' };
  const other = { kind: 'machine', id: randomUUID(), name: 'Other' };
  const chat = createChatTargets({
    findMachine: (id) => ({
      id,
      name: id === prod.id ? prod.name : other.name,
      fingerprint: 'SHA256:' + 'a'.repeat(43),
    }),
  });
  const session = {
    secret: {
      messages: [
        { role: 'user', mentions: [prod, prod] },
        { role: 'assistant', mentions: [other] },
        { role: 'user', content: 'Продолжай' },
      ],
    },
  };
  const keys = (s, onHost = true) => [
    ...chat.prepare('Ещё раз', [], s, onHost).targets.keys(),
  ];
  assert.deepEqual(keys(session), ['machine:' + prod.id]);
  assert.deepEqual(keys(session, false), []);
  assert.deepEqual(keys({ ...session, nativeSource: true }), []);
  assert.deepEqual(
    keys({ ...session, nativeSource: false, nativeSyncedAt: new Date().toISOString() }),
    [],
  );
  assert.deepEqual(keys({ ...session, nativeSource: true, sshTarget: other }), [
    'machine:' + other.id,
  ]);
  assert.deepEqual(
    keys({ ...session, secret: { ...session.secret, sshTargets: [] } }),
    [],
  );
});

test('delegated messages never restore SSH targets from the owner’s session or history', () => {
  const projectId = randomUUID();
  const machineId = randomUUID();
  const reference = { kind: 'machine', id: machineId };
  const chat = createChatTargets({
    findMachine: (id) => ({
      id, name: 'Prod', fingerprint: 'SHA256:' + 'a'.repeat(43),
    }),
    getProject: () => ({ machineId, name: 'App', path: '/app' }),
  });
  for (const secret of [
    { sshTargets: [{ reference }] },
    { historyHints: { targets: [reference] } },
    { messages: [{ role: 'user', mentions: [reference] }] },
  ]) {
    const session = { secret };
    assert.equal(chat.prepare('Continue', [], session, true).targets.size, 1);
    for (const mentions of [
      [],
      [{ kind: 'project', id: projectId, start: 0, end: 4 }],
    ]) {
      const prepared = chat.prepare('@App', mentions, session, true, false);
      assert.equal(prepared.targets.size, 0);
      assert.deepEqual(prepared.defaultTargets, []);
      assert.equal(prepared.selection, undefined);
    }
  }
});

test('Compose control acts only on the replicas of the selected component', async () => {
  const id = (digit) => digit.repeat(64);
  const calls = [];
  const execute = async (file, args) => {
    calls.push([file, ...args]);
    if (args[0] === 'ps')
      return [
        { id: id('1'), stack: 'prod', component: 'api' },
        { id: id('2'), stack: 'prod', component: 'api' },
        { id: id('3'), stack: 'prod', component: 'worker' },
        { id: id('4'), stack: 'prod', component: 'api', oneOff: 'true' },
        { id: id('5'), stack: 'staging', component: 'api' },
      ]
        .map((row) => JSON.stringify(row))
        .join('\n');
    return '';
  };
  const source = { type: 'compose', stack: 'prod', component: 'api' };
  assert.equal(
    await controlServiceSource(execute, source, 'restart', () => {
      assert.equal(calls.length, 1);
    }),
    2,
  );
  assert.deepEqual(calls[1], ['docker', 'restart', '--', id('1'), id('2')]);
});

function fakeAgent(calls, prompts, mcpHttp) {
  const input = new PassThrough(),
    stdout = new PassThrough(),
    stderr = new PassThrough();
  const events = new EventEmitter();
  const emit = (packet) => stdout.write(JSON.stringify(packet) + '\n');
  input.on('data', (bytes) => {
    const message = JSON.parse(bytes.toString());
    calls.push(message);
    const responses = {
      initialize: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          mcpCapabilities: { http: mcpHttp },
        },
      },
      'account/read': { requiresOpenaiAuth: false },
      'thread/start': { thread: { id: 'native' } },
      'thread/resume': { thread: { id: 'native' } },
      'turn/start': { turn: { id: 'turn' } },
      'turn/interrupt': {},
      'session/new': { sessionId: 'native' },
      'session/load': {},
    };
    if (message.method === 'turn/start')
      prompts.push(message.params.input[0].text);
    if (message.method === 'session/prompt')
      prompts.push(message.params.prompt[0].text);
    if (Object.hasOwn(responses, message.method))
      emit({ id: message.id, result: responses[message.method] });
  });
  return { input, stdout, stderr, events, emit, close() {} };
}

async function sshFixture(t, password, commandResponse) {
  const key = generateKeyPairSync('rsa', {
    modulusLength: 2048,
  }).privateKey.export({ type: 'pkcs1', format: 'pem' });
  const fingerprint =
    'SHA256:' +
    createHash('sha256')
      .update(ssh2.utils.parseKey(key).getPublicSSH())
      .digest('base64')
      .replace(/=+$/, '');
  const scriptRequests = [],
    clients = new Set();
  let authentications = 0;
  const server = new ssh2.Server({ hostKeys: [key] }, (client) => {
    clients.add(client);
    client.on('error', () => {});
    client.once('close', () => clients.delete(client));
    client.on('authentication', (ctx) => {
      if (ctx.method !== 'password' || ctx.password !== password)
        return ctx.reject();
      authentications++;
      ctx.accept();
    });
    client.on('ready', () =>
      client.on('session', (accept) => {
        accept().on('exec', (accept) => {
          const channel = accept();
          let script = '';
          channel.on('data', (chunk) => {
            script += chunk.toString();
            if (!script.endsWith('\0')) return;
            scriptRequests.push(script);
            if (commandResponse) {
              const { stdout, stderr, exitCode } = commandResponse(script);
              if (stdout) channel.write(stdout);
              if (stderr) channel.stderr.write(stderr);
              channel.exit(exitCode);
              channel.end();
              return;
            }
            if (script.includes("'journalctl'")) {
              channel.write(
                `2025-01-01T12:00:00.000000+00:00 Application log ${password}\n`,
              );
            } else if (script.includes("'show'")) {
              channel.write(
                'Id=worker.service\nLoadState=loaded\nActiveState=inactive\n',
              );
            }
            channel.exit(0);
            channel.end();
          });
        });
      }),
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = new Promise((resolve) => server.close(resolve));
    for (const client of clients) client.end();
    await closed;
  });
  return {
    host: '127.0.0.1',
    port: server.address().port,
    fingerprint,
    scripts: scriptRequests,
    get authentications() {
      return authentications;
    },
  };
}

function chatFixture(
  t,
  ssh,
  password,
  { otherSsh = ssh, withService = true, mcpHttp = true } = {},
) {
  const cwd = mkdtempSync(join(tmpdir(), 'mayplane-host-ssh-'));
  const store = openStore(cwd, randomBytes(32));
  const local = randomUUID(),
    remote = randomUUID(),
    unrelated = randomUUID(),
    project = randomUUID(),
    service = randomUUID();
  const launches = [],
    prompts = [],
    calls = [];
  store.save(
    'servers',
    {
      id: local,
      transport: 'local',
      name: 'Panel',
      platform: process.platform,
    },
    {},
  );
  for (const [id, name, endpoint] of [
    [remote, 'Prod', ssh],
    [unrelated, 'Other', otherSsh],
  ])
    store.save(
      'servers',
      {
        id,
        name,
        host: endpoint.host,
        port: endpoint.port,
        fingerprint: endpoint.fingerprint,
        username: 'owner',
        checkedAt: new Date().toISOString(),
      },
      { password },
    );
  store.save(
    'settings',
    {
      id: project,
      recordType: 'workspace',
      machineId: local,
      name: 'Workspace',
      path: cwd,
    },
    {},
  );
  const card = {
    id: `service:${service}`,
    serviceId: service,
    recordType: 'service',
    machineId: remote,
    name: 'Веб сервис',
    source: { type: 'systemd', unit: 'worker.service' },
  };
  if (withService) store.save('settings', card, {});
  const hub = createHub(new EventEmitter(), store, {
    resolveHome: async () => cwd,
    openProcess: async (machine, options) => {
      const process = fakeAgent(calls, prompts, mcpHttp);
      if (options.operation === 'auth-status')
        setImmediate(() => {
          process.stdout.write('{"loggedIn":true}');
          process.events.emit('close', 0);
        });
      else launches.push({ machine, options, process });
      return process;
    },
  });
  t.after(() => {
    hub.close();
    store.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  async function request(path, method = 'GET', body = {}) {
    let data;
    assert(
      await hub.handle('/api/hub' + path, method, body, (value) => {
        data = value;
      }),
    );
    return data;
  }
  async function waitFor(check) {
    for (let attempt = 0; attempt < 100; attempt++) {
      const value = await check();
      if (value) return value;
      await pause(15);
    }
    assert.fail('Expected chat event');
  }
  let nextId = 0;
  const mcp = (connection, method, params, headers) =>
    fetch(connection.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${connection.token}`,
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++nextId, method, params }),
      signal: AbortSignal.timeout(5000),
    });
  const tool = async (connection, name, args) => {
    const response = await mcp(connection, 'tools/call', {
      name,
      arguments: args,
    });
    assert.equal(response.status, 200);
    return (await response.json()).result;
  };
  return {
    local,
    remote,
    unrelated,
    project,
    service,
    card,
    request,
    waitFor,
    launches,
    prompts,
    calls,
    store,
    hub,
    mcp,
    tool,
  };
}

test(
  'delegated @mentions obey MCP rules and revoke pending SSH requests with the grant',
  { timeout: 15000 },
  async (t) => {
    const password = 'delegated-fixture-password';
    const ssh = await sshFixture(t, password);
    const f = chatFixture(t, ssh, password);
    // Let the independent startup monitor finish before counting agent traffic.
    await f.hub.mcp.services.refreshMachine(f.remote);
    const baseline = ssh.authentications;
    const startupScripts = [...ssh.scripts];
    const access = createMcpAccess({
      store: f.store,
      hub: f.hub.mcp,
      ownerVersion: () => 1,
      panelUrl: () => 'https://panel.example',
    });
    t.after(() => access.close());
    const { connection } = access.create({
      name: 'External agent',
      machineIds: [f.local, f.remote],
      mode: 'custom',
      rules: { ...connectionRules('ask'), machines: 'deny' },
    });
    const { operationId } = await access.call(connection, 'create_task', {
      projectId: f.project,
      provider: 'codex',
      message: 'Inspect @Prod and compare with @Other',
      mentions: [
        { kind: 'server', id: f.remote },
        { kind: 'service', id: f.service },
      ],
    });
    const { chatId, status } = await access.decide(operationId, {
      decision: 'accept',
      autoApproveTurn: true,
    });
    assert.equal(status, 'completed');
    const path = '/sessions/' + chatId;
    const prompt = await f.waitFor(() => f.prompts[0]);
    assert.deepEqual(
      unwrapChatTargetsInput(prompt).mentions.map(({ id }) => id),
      [f.remote, f.service],
    );
    assert(!prompt.includes(password));
    assert(!prompt.includes(f.unrelated));
    const { hostMcp } = f.launches[0].options;
    const target = 'service:' + f.service;
    for (const [tool, args] of [
      ['server_exec', { target: 'machine:' + f.remote, command: 'hostname' }],
      ['server_status', { target: 'machine:' + f.unrelated }],
      ['service_logs', { target }],
    ]) {
      const response = await f.tool(hostMcp, tool, args);
      assert.equal(response.isError, true);
    }
    assert.equal(ssh.authentications, baseline);
    assert.deepEqual((await f.request(path)).approvals, []);

    // Auto-approval for the agent turn never authorizes SSH changes.
    const restart = f.tool(hostMcp, 'service_control', { target, action: 'restart' });
    const approval = await f.waitFor(async () => (await f.request(path)).approvals[0]);
    assert.equal(approval.kind, 'ssh');
    assert.equal(approval.params.sshOperation.source, 'worker.service');
    access.revoke(connection.id);
    assert.equal((await restart).isError, true);
    await assert.rejects(
      f.request(path + '/approval', 'POST', { id: approval.id, decision: 'accept' }),
      { status: 409 },
    );
    assert.equal(ssh.authentications, baseline);
    assert.deepEqual(ssh.scripts, startupScripts);
  },
);

test(
  'host Codex operates on the selected SSH service using stored credentials and an explicit approval',
  { timeout: 20000 },
  async (t) => {
    const password = 'local-fixture-ssh-password';
    const ssh = await sshFixture(t, password);
    const f = chatFixture(t, ssh, password);
    const session = await f.request('/sessions', 'POST', {
      machineId: f.local,
      provider: 'codex',
    });
    const path = `/sessions/${session.id}`;
    await f.request(path + '/execution', 'PATCH', {
      autoApprove: true,
      confirmAutoApprove: true,
    });
    const message = 'Логи @"Веб сервис" для @Workspace';
    const mentions = [
      { kind: 'service', id: f.service, start: 5, end: 18 },
      { kind: 'project', id: f.project, start: 23, end: message.length },
    ];
    await f.request(path + '/message', 'POST', {
      message: '  ' + message + ' \n',
      mentions: mentions.map((ref) => ({
        ...ref,
        start: ref.start + 2,
        end: ref.end + 2,
      })),
    });
    await f.waitFor(() => f.prompts[0]);
    const connection = f.launches[0].options.hostMcp;
    assert.equal(f.launches[0].machine.id, f.local);
    assert(!JSON.stringify(f.launches[0].options).includes(password));
    assert(!f.prompts[0].includes(password));
    assert(!f.prompts[0].includes(connection.token));
    assert.deepEqual(
      unwrapChatTargetsInput(f.prompts[0]).mentions.map(({ id }) => id),
      [f.service, f.project],
    );
    const saved = (await f.request(path)).messages[0];
    assert.equal(saved.content, message);
    assert.deepEqual(
      saved.mentions.map(({ kind, id, start, end }) => ({
        kind,
        id,
        start,
        end,
      })),
      mentions,
    );
    assert.equal(
      (
        await f.mcp(
          connection,
          'tools/list',
          {},
          { Origin: 'http://example.test' },
        )
      ).status,
      403,
    );
    assert.equal(
      (await f.mcp({ ...connection, token: 'invalid' }, 'tools/list', {}))
        .status,
      401,
    );
    assert(
      (
        await (await f.mcp(connection, 'tools/list', {})).json()
      ).result.tools.some(({ name }) => name === 'service_control'),
    );

    const target = `service:${f.service}`;
    assert.equal(
      (
        await f.tool(connection, 'server_exec', {
          target,
          command: 'hostname',
        })
      ).isError,
      true,
    );
    const wrongTarget = await f.tool(connection, 'server_status', {
      target: `machine:${f.unrelated}`,
    });
    assert.equal(wrongTarget.isError, true);
    const logs = await f.tool(connection, 'service_logs', { target });
    assert(ssh.authentications > 0);
    assert.equal(logs.isError, undefined);
    assert.match(logs.content[0].text, /Application log \[REDACTED\]/);
    assert(ssh.scripts.every((script) => !script.includes(password)));

    const restart = () =>
      f.tool(connection, 'service_control', { target, action: 'restart' });
    const waitForApproval = () =>
      f.waitFor(async () => (await f.request(path)).approvals[0]);
    const changed = () =>
      ssh.scripts.filter((script) => script.includes("'restart'"));
    const first = restart();
    const denied = await waitForApproval();
    assert.equal(denied.kind, 'ssh');
    assert.equal(denied.params.sshOperation.source, 'worker.service');
    assert.equal(changed().length, 0);
    await f.request(path + '/approval', 'POST', {
      id: denied.id,
      decision: 'decline',
    });
    assert.equal((await first).isError, true);
    assert.equal(changed().length, 0);

    const second = restart();
    const approved = await waitForApproval();
    const decision = { id: approved.id, decision: 'accept' };
    await f.request(path + '/approval', 'POST', decision);
    await assert.rejects(f.request(path + '/approval', 'POST', decision), {
      status: 409,
    });
    assert.equal(JSON.parse((await second).content[0].text).completed, true);
    assert.equal(changed().length, 1);
    assert.match(
      changed()[0],
      /'systemctl' '--no-ask-password' '--no-pager' 'restart' '--' 'worker\.service'/,
    );

    f.launches[0].process.emit({
      method: 'turn/completed',
      params: { threadId: 'native', turn: { id: 'turn', status: 'completed' } },
    });
    await f.waitFor(async () => (await f.request(path)).status === 'idle');
    assert.equal(
      (await f.tool(connection, 'service_logs', { target })).isError,
      true,
    );

    await f.request(path + '/message', 'POST', { message, mentions });
    await f.waitFor(() => f.prompts[1]);
    const third = restart();
    await waitForApproval();
    await f.request(path + '/stop', 'POST');
    await third.catch(() => {});
    assert.equal(changed().length, 1);
    assert.deepEqual((await f.request(path)).approvals, []);
    assert.equal((await f.mcp(connection, 'tools/list', {})).status, 401);
  },
);

test(
  'Codex can submit an SSH command for one owner decision through its native MCP approval request',
  { timeout: 15000 },
  async (t) => {
    const password = 'fixture-password';
    const ssh = await sshFixture(t, password, () => ({
      stdout: 'example.txt\n',
      exitCode: 0,
    }));
    const f = chatFixture(t, ssh, password, { withService: false });
    const session = await f.request('/sessions', 'POST', {
      machineId: f.local,
      provider: 'codex',
    });
    const path = '/sessions/' + session.id;
    await f.request(path + '/message', 'POST', {
      message: '@Prod ls',
      mentions: [{ kind: 'machine', id: f.remote, start: 0, end: 5 }],
    });
    await f.waitFor(() => f.prompts.length);
    const agent = f.launches[0];
    const connection = agent.options.hostMcp;
    const catalog = await f.mcp(connection, 'tools/list', {});
    assert.equal(catalog.headers.get('connection'), 'close');
    assert((await catalog.json()).result.tools.some(({ name }) => name === 'server_exec'));
    const args = { target: 'machine:' + f.remote, command: 'ls' };
    const meta = {
      codex_approval_kind: 'mcp_tool_call',
      tool_name: 'server_exec',
      tool_params: args,
      persist: ['session', 'always'],
    };
    const elicit = (overrides = {}) => {
      const id = randomUUID();
      agent.process.emit({
        id,
        method: 'mcpServer/elicitation/request',
        params: {
          threadId: 'native',
          turnId: 'turn',
          serverName: 'mayplane_ssh',
          mode: 'form',
          _meta: meta,
          requestedSchema: { type: 'object', properties: {} },
          ...overrides,
        },
      });
      return f.calls.find((packet) => packet.id === id);
    };
    for (const invalid of [
      { threadId: 'other' },
      { turnId: 'old' },
      { turnId: null },
      { mode: 'url' },
      { _meta: { ...meta, codex_approval_kind: 'other' } },
      { _meta: { ...meta, tool_name: 'server_status' } },
      { _meta: { ...meta, tool_params: { ...args, target: 'machine:' + f.unrelated } } },
      { requestedSchema: { type: 'object', properties: { answer: { type: 'string' } } } },
    ]) {
      assert.equal(elicit(invalid).result.action, 'decline');
    }
    assert.equal(elicit({ serverName: 'other_mcp' }).error.code, -32601);
    for (const decision of ['decline', 'accept']) {
      assert.deepEqual(elicit().result, { action: 'accept', content: {} });
      const call = f.tool(connection, 'server_exec', args);
      const { id, params } = await f.waitFor(
        async () => (await f.request(path)).approvals[0],
      );
      assert.equal(params.sshOperation.command, 'ls');
      assert.equal(params.sshOperation.machine, 'Prod');
      assert.equal(ssh.authentications, 0);
      await f.request(path + '/approval', 'POST', { id, decision });
      const result = await call;
      if (decision === 'decline') {
        assert.equal(result.isError, true);
      } else {
        assert.deepEqual(JSON.parse(result.content[0].text), {
          target: args.target,
          output: 'example.txt\n',
          exitCode: 0,
          truncated: false,
        });
      }
    }
    assert.deepEqual(ssh.scripts, ['ls\n\0']);
    agent.process.emit({
      method: 'turn/completed',
      params: { threadId: 'native', turn: { id: 'turn', status: 'completed' } },
    });
    await f.waitFor(async () => (await f.request(path)).status === 'idle');
    assert.equal(elicit().result.action, 'decline');
  },
);

test(
  'a host chat runs an approved command on each selected SSH server across turns',
  { timeout: 20000 },
  async (t) => {
    const password = 'fixture-password';
    const command = "ss -lntup | grep -E ':(443|4443)\\b'";
    const first = await sshFixture(t, password, () => ({
      stdout:
        'listening :443\n'.padEnd(32766, 'a') + password + 'a'.repeat(8000),
      exitCode: 0,
    }));
    const second = await sshFixture(t, password, () => ({
      stderr: 'diagnostic: ' + password + '\n',
      exitCode: 1,
    }));
    const f = chatFixture(t, first, password, {
      otherSsh: second,
      withService: false,
    });
    const { id } = await f.request('/sessions', 'POST', {
      machineId: f.local,
      provider: 'codex',
    });
    const path = '/sessions/' + id;
    await f.request(path + '/execution', 'PATCH', {
      autoApprove: true,
      confirmAutoApprove: true,
    });
    const prod = { kind: 'machine', id: f.remote, start: 0, end: 5 };
    const other = { kind: 'machine', id: f.unrelated, start: 6, end: 12 };
    const prodKey = 'machine:' + prod.id,
      otherKey = 'machine:' + other.id;
    await f.request(path + '/message', 'POST', {
      message: '@Prod @Other проверь порты',
      mentions: [prod, other],
    });
    await f.waitFor(() => f.prompts.length === 1);
    const finish = async () => {
      f.launches.at(-1).process.emit({
        method: 'turn/completed',
        params: {
          threadId: 'native',
          turn: { id: 'turn', status: 'completed' },
        },
      });
      await f.waitFor(async () => (await f.request(path)).status === 'idle');
    };
    await finish();
    assert.deepEqual(
      (await f.request(path)).sshTargets.map(({ id }) => id),
      [prod.id, other.id],
    );

    await f.request(path + '/message', 'POST', {
      message: 'Выполни эту команду на этих серверах',
    });
    const prompt = await f.waitFor(() => f.prompts[1]);
    assert.match(prompt, /server_exec/);
    assert(prompt.includes(prodKey) && prompt.includes(otherKey));
    assert.equal(unwrapChatTargetsInput(prompt).mentions, undefined);
    const connection = f.launches[0].options.hostMcp;
    const execute = (target, script = command) =>
      f.tool(connection, 'server_exec', { target, command: script });
    const definition = (
      await (await f.mcp(connection, 'tools/list', {})).json()
    ).result.tools.find(({ name }) => name === 'server_exec');
    assert.deepEqual(definition.inputSchema.required, ['target', 'command']);
    assert.equal(definition.annotations.readOnlyHint, false);
    assert.equal(definition.annotations.destructiveHint, true);
    assert.equal((await execute('machine:' + f.local)).isError, true);
    for (const invalid of ['', 'a\0b', 'a\u202Eb', 'x'.repeat(8193)])
      assert.equal((await execute(prodKey, invalid)).isError, true);
    assert.deepEqual((await f.request(path)).approvals, []);

    const prodCall = execute(prodKey);
    const otherCall = execute(otherKey);
    const approvals = await f.waitFor(async () => {
      const { approvals } = await f.request(path);
      return approvals.length === 2 && approvals;
    });
    const answer = (id, decision) =>
      f.request(path + '/approval', 'POST', { id, decision });
    const forMachine = (name) =>
      approvals.find((entry) => entry.params.sshOperation.machine === name);
    for (const [name, endpoint] of [
      ['Prod', first],
      ['Other', second],
    ]) {
      assert.deepEqual(forMachine(name).params.sshOperation, {
        action: 'exec',
        command,
        machine: name,
        address: 'owner@127.0.0.1:' + endpoint.port,
      });
      assert.equal(endpoint.authentications, 0);
    }
    await answer(forMachine('Prod').id, 'decline');
    assert.equal((await prodCall).isError, true);
    assert.equal((await f.request(path)).status, 'approval');
    await answer(forMachine('Other').id, 'accept');
    const failed = await otherCall;
    assert.equal(failed.isError, true);
    assert.deepEqual(JSON.parse(failed.content[0].text), {
      target: otherKey,
      exitCode: 1,
      output: 'diagnostic: [REDACTED]\n',
      truncated: false,
    });
    assert.deepEqual(second.scripts, [command + '\n\0']);
    assert.equal(first.authentications, 0);
    await assert.rejects(answer(forMachine('Other').id, 'accept'), {
      status: 409,
    });

    const accepted = execute(prodKey);
    const approval = await f.waitFor(
      async () => (await f.request(path)).approvals[0],
    );
    await answer(approval.id, 'accept');
    const successful = await accepted;
    assert.equal(successful.isError, undefined);
    const result = JSON.parse(successful.content[0].text);
    assert.equal(result.exitCode, 0);
    assert.equal(result.truncated, true);
    assert(
      result.output.startsWith('listening :443\n') &&
        result.output.length < 40000,
    );
    assert(!result.output.includes(password.slice(0, 2)));
    assert.deepEqual(first.scripts, [command + '\n\0']);
    const history = (await f.request(path)).messages.filter(
      (message) => message.role === 'tool',
    );
    assert(
      history.some(
        ({ content }) =>
          content.includes(command) &&
          content.includes('diagnostic: [REDACTED]'),
      ),
    );
    assert(!JSON.stringify(history).includes(password));
    await finish();

    await f.request(path + '/message', 'POST', {
      message: '@Prod проверь снова',
      mentions: [prod],
    });
    await f.waitFor(() => f.prompts.length === 3);
    assert.equal((await execute(otherKey)).isError, true);
    const stale = execute(prodKey);
    const pending = await f.waitFor(
      async () => (await f.request(path)).approvals[0],
    );
    const server = f.store.get('servers', prod.id);
    f.store.save('servers', { ...server, port: second.port });
    await answer(pending.id, 'accept');
    assert.equal((await stale).isError, true);
    assert.equal(first.scripts.length, 1);
    assert.equal(second.scripts.length, 1);
    await finish();
    const saved = (await f.request(path)).sshTargets;
    assert.equal(saved.length, 1);
    assert(saved[0].unavailable);
    await f.request(path, 'PATCH', { clearSshTargets: true });
    assert.deepEqual((await f.request(path)).sshTargets, []);
    await f.request(path + '/message', 'POST', { message: 'Продолжай' });
    assert.equal(await f.waitFor(() => f.prompts[3]), 'Продолжай');
    assert.equal(
      (
        await f.tool(f.launches.at(-1).options.hostMcp, 'server_exec', {
          target: prodKey,
          command,
        })
      ).isError,
      true,
    );
  },
);

test(
  'a host ACP chat pins a service, and changed sources invalidate pending approval',
  { timeout: 15000 },
  async (t) => {
    const password = 'local-acp-ssh-password';
    const ssh = await sshFixture(t, password);
    const f = chatFixture(t, ssh, password);
    const sshTarget = { kind: 'service', id: f.service };
    await assert.rejects(
      f.request('/sessions', 'POST', {
        machineId: f.remote,
        provider: 'opencode',
        sshTarget,
      }),
      { status: 400 },
    );
    const session = await f.request('/sessions', 'POST', {
      machineId: f.local,
      provider: 'opencode',
      sshTarget,
    });
    assert(serviceHasChat({ id: f.service }, session, []));
    const path = `/sessions/${session.id}`;
    await f.request(path + '/message', 'POST', { message: 'Останови службу' });
    const prompt = await f.waitFor(() => f.prompts[0]);
    assert.equal(unwrapServiceCustomizationInput(unwrapChatTargetsInput(prompt).content), 'Останови службу');
    const connection = f.launches[0].options.hostMcp;
    const config = f.calls.find(({ method }) => method === 'session/new').params
      .mcpServers[0];
    assert.equal(config.url, connection.url);
    assert.equal(config.name, 'mayplane_ssh');
    const result = f.tool(connection, 'service_control', {
      target: `service:${f.service}`,
      action: 'stop',
    });
    const approval = await f.waitFor(
      async () => (await f.request(path)).approvals[0],
    );
    f.store.save(
      'settings',
      { ...f.card, source: { type: 'systemd', unit: 'replacement.service' } },
      {},
    );
    await f.request(path + '/approval', 'POST', {
      id: approval.id,
      decision: 'accept',
    });
    assert.equal((await result).isError, true);
    assert(!ssh.scripts.some((script) => script.includes("'stop'")));
    await f.request(path + '/stop', 'POST');
  },
);

test('a panel chat discovers and applies a settings-only log source over authenticated SSH', async (t) => {
  const credential = randomBytes(24).toString('hex');
  const unit = { type: 'systemd', unit: 'omega-server.service' };
  const ssh = await sshFixture(t, credential, (script) => {
    let stdout = '';
    if (script.includes("'list-units'"))
      stdout = 'omega-server.service loaded active running Omega\n' +
        'unrelated.service loaded active running Other\n';
    if (script.includes("'show'") && (script.includes("'omega-server.service'") || script.includes("'omega-alias.service'")))
      stdout = 'Id=omega-server.service\nNames=omega-server.service omega-alias.service\n' +
        'LoadState=loaded\nActiveState=active\nWorkingDirectory=/opt/omega\n';
    if (script.includes("'show'") && script.includes("'unrelated.service'"))
      stdout += '\nId=unrelated.service\nLoadState=loaded\nActiveState=active\nWorkingDirectory=/srv/other\n';
    if (script.includes("'show'") && script.includes("'checkout.service'"))
      stdout = 'Id=checkout.service\nLoadState=loaded\nActiveState=active\nWorkingDirectory=/srv/checkout\n';
    if (script.includes("'journalctl'") && script.includes("'--unit=omega-server.service'"))
      stdout = '2026-12-20T14:37:00.000000+00:00 Omega started\n';
    return { stdout, exitCode: 0 };
  });
  const f = chatFixture(t, ssh, credential, { withService: false });
  const { id } = await f.request('/services', 'POST', {
    name: 'Quantom VPN',
    machineId: f.remote,
    directory: '/opt/omega',
    customization: { design: { html: '<section>Omega</section>' } },
  });
  const servicePath = '/services/' + id;
  const before = await f.request(servicePath);
  const session = await f.request('/sessions', 'POST', { machineId: f.local, provider: 'codex' });
  const path = '/sessions/' + session.id;
  const start = async (message, mention) => {
    const next = f.prompts.length;
    const start = message.indexOf('@');
    await f.request(path + '/message', 'POST', { message, mentions: [{
      ...mention, start, end: start + mentionText(mention.name).length,
    }] });
    await f.waitFor(() => f.prompts[next]);
    return f.prompts[next];
  };
  const reply = async (text) => {
    const process = f.launches[0].process;
    process.emit({ method: 'item/completed', params: {
      threadId: 'native', turnId: 'turn',
      item: { id: randomUUID(), type: 'agentMessage', text },
    } });
    process.emit({ method: 'turn/completed', params: { threadId: 'native', turn: { id: 'turn', status: 'completed' } } });
    return f.waitFor(async () => {
      const session = await f.request(path);
      return session.status === 'idle' ? session : null;
    });
  };
  const card = { kind: 'service', id, name: before.name };
  const prod = { kind: 'machine', id: f.remote, name: 'Prod' };
  const first = unwrapChatTargetsInput(await start('Подключи логи ' + mentionText(before.name), card));
  assert.match(first.content, /MAYPLANE_SERVICE_CUSTOMIZATION/);
  const candidates = await f.tool(f.launches[0].options.hostMcp, 'server_services', {
    target: 'service:' + id,
  });
  assert.equal(candidates.isError, undefined);
  assert.deepEqual(JSON.parse(candidates.content[0].text).services.map(({ source }) => source), [unit]);
  assert.equal((await reply('Нашёл источник.')).serviceCardId, id);

  const followup = unwrapChatTargetsInput(await start('@Prod вот сервер', prod));
  assert.match(followup.content, /"name":"Quantom VPN"/);
  assert(!followup.content.includes(credential));
  // An alias returned by the agent is resolved to the real unit for journalctl.
  const proposal = { card: { sources: [{ ...unit, unit: 'omega-alias.service' }] } };
  const detail = await reply('Готово к применению.\n\n```json\n' + JSON.stringify(proposal));
  const [draft] = detail.serviceCustomizations;
  assert.equal(draft.warning, undefined);
  assert.equal(draft.configuration, undefined);
  assert.deepEqual(draft.card.source, unit);
  assert.deepEqual((await f.request(servicePath)).source, { type: 'manual' });
  const apply = path + '/service-customizations/' + draft.id + '/apply';
  const saved = await f.request(apply, 'POST');
  assert.equal(saved.serviceId, id);
  assert.deepEqual(await f.request(apply, 'POST'), saved);
  const updated = await f.request(servicePath);
  assert.deepEqual(updated.customization, before.customization);
  assert.equal(updated.directory, '/opt/omega');
  assert.equal((await f.request(servicePath + '/logs')).lines[0].text, 'Omega started');
  assert(ssh.scripts.some((script) => script.includes("'show'") && script.includes("'omega-alias.service'")));
  assert(ssh.authentications > 1);

  await start('Создай карточку Checkout на @Prod', prod);
  const creation = await reply('```mayplane-services\n' + JSON.stringify({
    services: [{ name: 'Checkout', sources: [{ type: 'systemd', unit: 'checkout.service' }] }],
  }) + '\n```');
  const [batch] = creation.serviceBatches;
  assert.deepEqual(batch.warnings, []);
  assert.equal(batch.cards[0].fields.directory, '/srv/checkout');
  assert.equal(batch.cards[0].fields.machineId, f.remote);
  const { results } = await f.request(path + '/service-drafts/' + batch.id + '/save', 'POST', {
    ids: [batch.cards[0].id],
  });
  assert.equal((await f.request('/services/' + results[0].serviceId)).directory, '/srv/checkout');

  const other = { kind: 'machine', id: f.unrelated, name: 'Other' };
  const broken = f.store.get('servers', other.id);
  f.store.save('servers', broken, { password: 'wrong-password' });
  await start('/services Подключи источники на @Other', other);
  const unavailable = await reply('```mayplane-services\n' + JSON.stringify({
    services: [{ name: 'Unavailable', sources: [unit] }],
  }) + '\n```');
  const errorBatch = unavailable.serviceBatches.at(-1);
  assert.deepEqual(errorBatch.cards, []);
  assert.match(errorBatch.warnings[0], /Не удалось проверить источник .*Other.*Не удалось подключиться.*SSH/);
  assert(!errorBatch.warnings[0].includes(credential));
});

test('an ACP agent without HTTP MCP support can propose a card for an SSH server', async (t) => {
  const credential = randomBytes(24).toString('hex');
  const ssh = await sshFixture(t, credential);
  const f = chatFixture(t, ssh, credential, { withService: false, mcpHttp: false });
  const session = await f.request('/sessions', 'POST', { machineId: f.local, provider: 'opencode' });
  const path = '/sessions/' + session.id;
  const message = 'Создай карточку для worker.service на @Prod';
  await f.request(path + '/message', 'POST', {
    message,
    mentions: [{ kind: 'machine', id: f.remote, start: message.indexOf('@'), end: message.length }],
  });
  const input = await f.waitFor(() => f.prompts[0]);
  const prompt = JSON.parse(input.split('\n')[1]);
  assert.equal(prompt.mentions[0].target, undefined);
  assert.match(prompt.instructions, /не поддерживает SSH-инструменты/);
  const packet = f.calls.find(({ method }) => method === 'session/prompt');
  const { process } = f.launches[0];
  const unit = { type: 'systemd', unit: 'worker.service' };
  process.emit({
    method: 'session/update',
    params: { sessionId: 'native', update: {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: JSON.stringify({ services: [{ name: 'Worker', sources: [unit] }] }) },
    } },
  });
  process.emit({ id: packet.id, result: { stopReason: 'end_turn' } });
  const batch = await f.waitFor(async () => (await f.request(path)).serviceBatches[0]);
  assert.deepEqual(batch.warnings, []);
  assert.equal(batch.cards[0].fields.machineId, f.remote);
  assert.deepEqual(batch.cards[0].fields.source, unit);
  assert(ssh.authentications > 0);
});
