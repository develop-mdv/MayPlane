import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openStore } from '../runner/store.mjs';
import { createApp } from '../runner/server.mjs';
import { scrub } from '../runner/mcp-tools.mjs';

const key = 'ssh-password-opaque';
const marker = 'hidden-example-service-value';
async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mp-mcp-'));
  const store = openStore(dir, randomBytes(32));
  const id = randomUUID(),
    other = randomUUID(),
    serviceId = randomUUID(),
    projectId = randomUUID(),
    chatId = randomUUID();
  for (const [machineId, name] of [
    [id, 'Build'],
    [other, 'Out of scope'],
  ]) {
    store.save(
      'servers',
      {
        id: machineId,
        name,
        platform: 'linux',
        transport: 'ssh',
        host: '192.0.2.1',
        port: 22,
        username: 'robot',
        fingerprint: 'SHA256:' + 'x'.repeat(43),
        notes: marker,
        checkedAt: new Date().toISOString(),
        status: 'online',
        cpu: 12,
      },
      { password: key },
    );
  }
  store.save(
    'settings',
    {
      id: projectId,
      recordType: 'workspace',
      machineId: other,
      name: 'Out of scope',
      path: '/private',
    },
    {},
  );
  store.save(
    'settings',
    {
      id: 'service:' + serviceId,
      recordType: 'service',
      serviceId,
      name: 'Checkout',
      source: { type: 'systemd', unit: 'checkout.service' },
      projectId,
      machineId: id,
      notes: marker,
      url: 'https://demo.example.org/',
      customization: {
        fields: [
          {
            type: 'link',
            label: 'Private',
            url: 'https://example.org/?token=' + marker,
          },
          { type: 'link', label: 'Docs', url: 'https://example.org/docs' },
        ],
      },
    },
    {},
  );
  store.save(
    'settings',
    {
      id: chatId,
      recordType: 'session',
      machineId: id,
      provider: 'codex',
      status: 'idle',
      updatedAt: new Date().toISOString(),
    },
    {
      title: 'Internal',
      approvals: [],
      messages: [
        { role: 'tool', content: marker },
        { role: 'user', content: 'Review' },
        { role: 'assistant', content: 'Hello ' + key + '\nAPI_KEY=' + marker },
      ],
    },
  );
  const commands = [];
  const withMachine = async (m, work) =>
    work(async (file, args) => {
      assert.equal(m.id, id);
      if (file === 'journalctl')
        return (
          '2026-01-01T10:20:30Z request received\n2026-01-01T10:20:31Z Bearer ' +
          marker +
          '\n2026-01-01T10:20:32Z ' +
          key
        );
      if (file === 'systemctl' && args.includes('restart')) commands.push(args);
      return '';
    });
  const app = createApp({
    store,
    token: 'admin',
    engine: {},
    hubOptions: { serviceOptions: { withMachine } },
  });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(async () => {
    app.terminals.close();
    await new Promise((resolve) => app.server.close(resolve));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const request = (
    path,
    body,
    token = 'admin',
    method = body ? 'POST' : 'GET',
    headers = {},
  ) =>
    fetch(base + path, {
      method,
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
        ...headers,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const owner = async (path = '', body) => {
    const response = await request('/api/hub/mcp' + path, body);
    assert.ok(response.ok, response.status + ' ' + path);
    return response.json();
  };
  const create = (mode = 'ask', options = {}) =>
    owner('/connections', {
      name: 'My client',
      machineIds: [id],
      mode,
      ...options,
    });
  const rpc = async (token, method, params) => {
    const response = await request(
      '/mcp',
      { jsonrpc: '2.0', id: 1, method, params },
      token,
    );
    assert.equal(response.status, 200);
    return (await response.json()).result;
  };
  const call = async (token, name, args = {}) => {
    const result = await rpc(token, 'tools/call', { name, arguments: args });
    assert.doesNotMatch(
      JSON.stringify(result),
      new RegExp([marker, key, 'Out of scope'].join('|')),
    );
    return result.structuredContent || result;
  };
  const approve = (op, minutes) =>
    owner('/approvals/' + op.operationId, { decision: 'accept', minutes });
  return {
    id,
    other,
    chatId,
    serviceId,
    projectId,
    store,
    commands,
    create,
    request,
    owner,
    rpc,
    call,
    approve,
    base,
  };
}

test('stateless MCP transport separates owner, bearer, scopes, cards and resources', async (t) => {
  const { id, other, projectId, serviceId, create, request, rpc, call, base } =
    await fixture(t);
  const { token } = await create('read');
  const msg = { id: 1, jsonrpc: '2.0', method: 'ping' };
  assert.equal((await request('/mcp', msg)).status, 401);
  assert.equal(
    (
      await request('/mcp', msg, token, 'POST', {
        origin: 'https://outside.invalid',
      })
    ).status,
    403,
  );
  assert.equal((await request('/api/hub', null, token)).status, 401);
  assert.equal(
    (
      await request(
        '/mcp',
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        token,
      )
    ).status,
    202,
  );
  assert.equal(
    (await request('/mcp', { ...msg, large: 'x'.repeat(65536) }, token)).status,
    413,
  );
  const init = await rpc(token, 'initialize', {
    protocolVersion: '2025-11-25',
  });
  assert.equal(init.protocolVersion, '2025-11-25');
  const { tools } = await rpc(token, 'tools/list');
  assert.ok(
    !tools.some((x) => x.name === 'create_project' || x.name === 'server_exec'),
  );
  const uri = tools.find((x) => x.name === 'get_service')._meta.ui.resourceUri;
  const { contents } = await rpc(token, 'resources/read', { uri });
  assert.match(contents[0].text, /ui\/notifications\/tool-result/);
  assert.equal((await call(token, 'list_servers')).total, 1);
  assert.equal(
    (await call(token, 'get_server', { serverId: id })).metrics.cpu,
    12,
  );
  const service = await call(token, 'get_service', { serviceId });
  assert.equal(service.panelUrl, base + '/#service=' + serviceId);
  assert.equal(service.projectId, null);
  assert.deepEqual(service.links, [
    { label: 'Docs', url: 'https://example.org/docs' },
  ]);
  for (const [name, args] of [
    ['get_server', { serverId: other }],
    ['get_project', { projectId }],
    ['create_project', { serverId: id, name: 'No', path: '/tmp' }],
    ['list_servers', { secret: true }],
    ['approve_action', {}],
  ]) {
    assert.equal((await call(token, name, args)).isError, true);
  }
});

test('owner-only approvals are encrypted, one-shot, scoped, stale-safe and revocable', async (t) => {
  const { id, create, call, approve, owner, request, store } = await fixture(t);
  const { token, connection } = await create();
  const second = await create();
  const args = { serverId: id, name: 'Queued operation', path: '/srv/queued' };
  const op = await call(token, 'create_project', args);
  assert.equal(op.status, 'pending');
  assert.equal(
    (await call(token, 'create_project', args)).operationId,
    op.operationId,
  );
  assert.equal(
    (await call(second.token, 'get_operation', { operationId: op.operationId }))
      .isError,
    true,
  );
  assert.equal(
    (
      await request(
        '/api/hub/mcp/approvals/' + op.operationId,
        { decision: 'accept' },
        token,
      )
    ).status,
    401,
  );
  assert.equal((await (await request('/api/hub')).json()).mcpPending, 1);
  assert.match((await owner()).approvals[0].details, /srv\/queued/);
  assert.doesNotMatch(
    JSON.stringify(store.db.prepare('SELECT * FROM mcp_requests').all()),
    /srv|Queued operation/,
  );
  assert.doesNotMatch(
    JSON.stringify(store.db.prepare('SELECT * FROM mcp_connections').all()),
    new RegExp(token),
  );
  const results = await Promise.all(
    [1, 2].map(() =>
      request('/api/hub/mcp/approvals/' + op.operationId, {
        decision: 'accept',
      }),
    ),
  );
  assert.deepEqual(
    results.map((x) => x.status).sort((a, b) => a - b),
    [200, 409],
  );
  const done = await call(token, 'get_operation', {
    operationId: op.operationId,
  });
  assert.equal(done.result.name, args.name);
  const change = await call(token, 'update_server', {
    serverId: id,
    name: 'New title',
  });
  const machine = store.get('servers', id);
  store.save('servers', { ...machine, host: '192.0.2.44' });
  assert.equal((await approve(change)).status, 'failed');
  assert.equal(store.get('servers', id).name, 'Build');
  const next = await call(token, 'update_server', {
    serverId: id,
    name: 'Revoked',
  });
  assert.equal(
    (
      await request(
        '/api/hub/mcp/connections/' + connection.id,
        {},
        'admin',
        'DELETE',
      )
    ).status,
    200,
  );
  assert.equal(
    (
      await request('/api/hub/mcp/approvals/' + next.operationId, {
        decision: 'accept',
      })
    ).status,
    409,
  );
  assert.equal(
    (await request('/mcp', { id: 2, jsonrpc: '2.0', method: 'ping' }, token))
      .status,
    401,
  );
});

test('service actions recheck binding, temporary approvals are exact, and output is filtered', async (t) => {
  const { serviceId, chatId, commands, call, create, approve, store } =
    await fixture(t);
  const { token } = await create();
  const args = { serviceId, action: 'restart' };
  const first = await call(token, 'control_service', args);
  assert.equal(commands.length, 0);
  assert.equal((await approve(first, 30)).status, 'completed');
  assert.equal(commands.length, 1);
  assert.equal(
    (await call(token, 'control_service', args)).status,
    'completed',
  );
  assert.equal(commands.length, 2);
  assert.equal(
    (await call(token, 'control_service', { serviceId, action: 'stop' }))
      .status,
    'pending',
  );
  const logs = await call(token, 'get_service_logs', { serviceId });
  await approve(logs);
  const logResult = await call(token, 'get_operation', {
    operationId: logs.operationId,
  });
  assert.match(logResult.result.lines.join('\n'), /request received/);
  const history = await call(token, 'get_chat_messages', { chatId });
  await approve(history);
  const chat = await call(token, 'get_operation', {
    operationId: history.operationId,
  });
  assert.equal(chat.result.messages.length, 2);
  assert.match(chat.result.messages.at(-1).content, /REDACTED/);
  store.db.prepare('DELETE FROM settings WHERE id=?').run(chatId);
  assert.equal(
    (await call(token, 'get_operation', { operationId: history.operationId }))
      .isError,
    true,
  );
  const service = store.get('settings', 'service:' + serviceId);
  store.save('settings', {
    ...service,
    source: { type: 'systemd', unit: 'other.service' },
  });
  assert.equal((await call(token, 'control_service', args)).status, 'pending');
  assert.equal(commands.length, 2);
});

test('presets, custom restrictions, expiry, declines and registration are enforced on the server', async (t) => {
  const { id, create, request, call, owner, store } = await fixture(t);
  const rules = {
    logs: 'deny',
    chats: 'deny',
    delegate: 'deny',
    projects: 'auto',
    services: 'auto',
    machines: 'auto',
  };
  const config = { name: 'test', mode: 'custom', machineIds: [id], rules };
  assert.equal((await request('/api/hub/mcp/connections', config)).status, 400);
  const { token } = await create('custom', {
    rules: { ...rules, machines: 'ask' },
  });
  assert.equal((await call(token, 'list_chats')).isError, true);
  const { result: p } = await call(token, 'create_project', {
    serverId: id,
    path: '/srv/auto',
    name: 'Automatic',
  });
  assert.equal(p.path, '/srv/auto');
  const registered = await call(token, 'register_service', {
    serverId: id,
    projectId: p.id,
    type: 'manual',
    name: 'Demo',
  });
  assert.equal(registered.result.projectId, p.id);
  const { token: safe } = await create('safe');
  const change = await call(safe, 'rename_project', {
    projectId: p.id,
    name: 'Test',
  });
  assert.equal(change.status, 'completed');
  const op = await call(safe, 'update_server', {
    serverId: id,
    notes: 'New note',
  });
  const path = '/approvals/' + op.operationId;
  assert.equal(
    (await request('/api/hub/mcp' + path, { decision: 'accept', minutes: 30 }))
      .status,
    400,
  );
  assert.equal((await owner(path, { decision: 'decline' })).status, 'denied');
  const stale = await call(safe, 'update_server', {
    serverId: id,
    notes: 'Next',
  });
  store.db
    .prepare('UPDATE mcp_requests SET expires=0 WHERE id=?')
    .run(stale.operationId);
  assert.equal(
    (await call(safe, 'get_operation', { operationId: stale.operationId }))
      .status,
    'expired',
  );
  assert.equal(store.get('servers', id).notes, marker);
});

test('secret filter handles multiline PEM, URL credentials, tokens and exact matches', () => {
  const text =
    '-----BEGIN OPENSSH PRIVATE KEY-----\n' +
    marker +
    '\n-----END OPENSSH PRIVATE KEY-----\nhttps://example.org/?k=' +
    marker +
    '\nhttps://u:' +
    marker +
    '@example.com/\nAuthorization: Bearer ' +
    marker +
    '\nAPI_TOKEN="' +
    marker +
    '"\n' +
    key;
  assert.doesNotMatch(scrub(text, [key]), new RegExp(marker + '|' + key));
});

test('URL elicitation is negotiated for status checks and cannot authorize a change', async (t) => {
  const { request, id, create, call, approve } = await fixture(t);
  const { token } = await create();
  const init = await request(
    '/mcp',
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: { elicitation: { url: {} } },
      },
    },
    token,
  );
  const session = init.headers.get('mcp-session-id');
  assert.ok(session);
  const op = await call(token, 'update_server', {
    serverId: id,
    name: 'New title',
  });
  const check = async () =>
    (
      await request(
        '/mcp',
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'get_operation',
            arguments: { operationId: op.operationId },
          },
        },
        token,
        'POST',
        { 'Mcp-Session-Id': session },
      )
    ).json();
  const { error } = await check();
  assert.equal(error.code, -32042);
  assert.equal(error.data.elicitations[0].url, op.approvalUrl);
  assert.equal((await check()).error.code, -32042);
  await approve(op);
  assert.equal(
    (await check()).result.structuredContent.result.name,
    'New title',
  );
});

test('HTTP MCP advertises delegation settings and enforces the connection allowlist before approval', async (t) => {
  const { id: serverId, other, create, rpc, call, owner } = await fixture(t);
  const scope = { serverId, provider: 'codex' };
  const { token } = await create('ask', {
    agentPolicies: [{ ...scope, accountId: 'native', models: ['allowed'] }],
  });
  const { tools } = await rpc(token, 'tools/list');
  const spec = tools.find((tool) => tool.name === 'create_task').inputSchema;
  for (const key of ['agentMode', 'model', 'reasoning', 'accountId']) {
    assert.ok(spec.properties[key]);
    assert.ok(!spec.required.includes(key));
  }
  assert.ok(tools.some((tool) => tool.name === 'list_models'));
  assert.equal(
    (await call(token, 'list_accounts', scope)).items[0].requiresModel,
    true,
  );
  for (const args of [
    { ...scope, serverId: other },
    { ...scope, provider: 'claude' },
    { ...scope, model: 'other' },
    { ...scope, accountId: randomUUID() },
  ]) {
    assert.equal((await call(token, 'list_models', args)).isError, true);
  }
  assert.equal((await owner()).approvals.length, 0);
  const pending = await call(token, 'list_models', scope);
  assert.equal(pending.status, 'pending');
  assert.equal((await owner()).approvals[0].parameters.accountId, 'native');
  const { token: readToken } = await create('read');
  for (const name of ['list_accounts', 'list_models']) {
    assert.equal((await call(readToken, name, scope)).isError, true);
  }
});

test('only the owner can change delegation on the same token, with revision checks and isolated tool schemas', async (t) => {
  const {
    id: serverId,
    other,
    chatId,
    create,
    call,
    owner,
    request,
    rpc,
  } = await fixture(t);
  const scope = { serverId, provider: 'codex' };
  const { connection, token } = await create('ask', {
    expiresIn: 30,
    agentPolicies: [{ ...scope, accountId: 'native', models: ['allowed'] }],
  });
  const peer = await create();
  const path = '/connections/' + connection.id + '/delegation';
  const endpoint = '/api/hub/mcp' + path;
  const enable = {
    delegate: 'auto',
    allowAgentAutoApprove: true,
    expectedRevision: 0,
  };
  const schema = async (bearer, enabled) => {
    const { tools } = await rpc(bearer, 'tools/list');
    for (const name of ['create_task', 'send_message']) {
      const { inputSchema } = tools.find((tool) => tool.name === name);
      assert.equal(
        inputSchema.properties.autoApproveTurn?.type,
        enabled ? 'boolean' : undefined,
      );
    }
  };
  await schema(token, false);
  const pending = await call(token, 'list_models', scope);
  assert.equal(pending.status, 'pending');
  const separate = await call(token, 'get_chat_messages', { chatId });
  const peerRequest = await call(peer.token, 'list_models', scope);
  assert.equal((await request(endpoint, enable, token)).status, 401);
  for (const body of [
    { ...enable, delegate: 'ask' },
    { ...enable, delegate: 'deny' },
    { ...enable, expectedRevision: '0' },
    { ...enable, allowAgentAutoApprove: 'true' },
    { ...enable, machineIds: [serverId, other] },
    { ...enable, agentPolicies: [] },
    { delegate: 'auto', expectedRevision: 0 },
  ])
    assert.equal((await request(endpoint, body)).status, 400);
  await schema(token, false);
  const updated = await owner(path, enable);
  assert.equal(updated.id, connection.id);
  assert.equal(updated.mode, 'custom');
  assert.equal(updated.delegationRevision, 1);
  assert.equal(updated.allowAgentAutoApprove, true);
  assert.equal(updated.expiresAt, connection.expiresAt);
  assert.deepEqual(updated.machineIds, connection.machineIds);
  assert.deepEqual(updated.agentPolicies, connection.agentPolicies);
  assert.deepEqual(updated.rules, { ...connection.rules, delegate: 'auto' });
  assert.equal(updated.token, undefined);
  const status = async (op, bearer = token) =>
    (await call(bearer, 'get_operation', { operationId: op.operationId }))
      .status;
  assert.equal(await status(pending), 'expired');
  assert.equal(await status(separate), 'pending');
  assert.equal(await status(peerRequest, peer.token), 'pending');
  await schema(token, true);
  await schema(peer.token, false);
  for (const args of [
    { ...scope, serverId: other },
    { ...scope, model: 'blocked' },
  ])
    assert.equal((await call(token, 'list_models', args)).isError, true);
  const disable = {
    delegate: 'ask',
    allowAgentAutoApprove: false,
    expectedRevision: 1,
  };
  assert.equal(
    (await request(endpoint, { ...disable, expectedRevision: 0 })).status,
    409,
  );
  await schema(token, true);
  const restored = await owner(path, disable);
  assert.equal(restored.delegationRevision, 2);
  assert.deepEqual(restored.rules, connection.rules);
  await schema(token, false);
  assert.equal((await call(token, 'list_models', scope)).status, 'pending');
});

test('MCP connections can opt into automatic delegation at creation without widening read-only access', async (t) => {
  const { id, create, rpc, request } = await fixture(t);
  const { connection: read, token } = await create('read');
  const enabled = {
    delegate: 'auto',
    allowAgentAutoApprove: true,
    expectedRevision: 0,
  };
  const base = '/api/hub/mcp/connections';
  assert.equal(
    (await request(base + '/' + read.id + '/delegation', enabled)).status,
    403,
  );
  for (const mode of ['read', 'ask', 'safe'])
    assert.equal(
      (
        await request(base, {
          name: 'Invalid preset',
          mode,
          machineIds: [id],
          allowAgentAutoApprove: true,
        })
      ).status,
      400,
    );
  const rules = { ...read.rules, delegate: 'auto' };
  const automatic = await create('custom', {
    rules,
    allowAgentAutoApprove: true,
  });
  assert.equal(automatic.connection.allowAgentAutoApprove, true);
  assert.deepEqual(automatic.connection.rules, rules);
  const { tools } = await rpc(automatic.token, 'tools/list');
  assert.equal(
    tools.find((tool) => tool.name === 'create_task').inputSchema.properties
      .autoApproveTurn.type,
    'boolean',
  );
  assert.ok(!tools.some((tool) => tool.name === 'server_exec'));
  const restricted = await rpc(token, 'tools/list');
  assert.ok(!restricted.tools.some((tool) => tool.name === 'create_task'));
});

test('HTTP MCP advertises service conversations and validates scoped references before owner review', async (t) => {
  const { id, other, serviceId, owner, rpc, call, create } = await fixture(t);
  const { token } = await create();
  const { tools } = await rpc(token, 'tools/list');
  const spec = (name) => tools.find((tool) => tool.name === name);
  for (const name of ['create_task', 'send_message']) {
    const { mentions, message } = spec(name).inputSchema.properties;
    assert.equal(mentions.items.additionalProperties, false);
    assert.match(message.description, /\/services/);
  }
  assert.equal(spec('get_service_drafts').annotations.readOnlyHint, true);
  assert.equal(spec('save_service_drafts').annotations.destructiveHint, true);
  const args = { serverId: id, provider: 'codex', message: '/services' };
  for (const mention of [
    { kind: 'server', id: other },
    { kind: 'service', id: serviceId, name: 'Forged' },
  ])
    assert.equal(
      (await call(token, 'create_task', { ...args, mentions: [mention] }))
        .isError,
      true,
    );
  assert.equal((await owner()).approvals.length, 0);
  const request = await call(token, 'create_task', {
    ...args,
    mentions: [{ kind: 'service', id: serviceId }],
  });
  assert.equal(request.status, 'pending');
  const [approval] = (await owner()).approvals;
  assert.match(approval.parameters.message, /@Checkout/);
  assert.deepEqual(approval.labels, ['@Checkout · Build']);
  assert.doesNotMatch(
    JSON.stringify(approval),
    new RegExp([marker, key, 'Out of scope'].join('|')),
  );
  await owner('/approvals/' + request.operationId, { decision: 'decline' });
});
