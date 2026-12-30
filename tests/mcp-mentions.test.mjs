import assert from 'node:assert/strict';
import test from 'node:test';
import { maxChatMentions } from '../lib/chat-references.mjs';
import {
  serviceChatDefaultRequest,
  serviceChatRequest,
} from '../lib/service-chat.mjs';
import { createChatTargets } from '../runner/chat-targets.mjs';
import {
  connectionRules,
  validateCall,
  visibleTools,
} from '../runner/mcp-catalog.mjs';
import { resolveMcpMentions } from '../runner/mcp-mentions.mjs';

const connection = { machineIds: ['a', 'b'], rules: connectionRules('ask') };
const server = { kind: 'server', id: 'a' };
const service = { kind: 'service', id: 'c' };
const project = { kind: 'project', id: 'd' };

function fixture() {
  const servers = {
    a: {
      id: 'a',
      name: 'Production',
      secret: { password: 'machine-credential' },
    },
    b: { id: 'b', name: 'Staging', fingerprint: 'ssh-identity' },
    f: { id: 'f', name: 'Forbidden' },
  };
  const settings = {
    d: {
      id: 'd',
      machineId: 'b',
      recordType: 'workspace',
      name: 'Сайт API',
      path: '/app',
    },
    e: { id: 'e', machineId: 'a', recordType: 'session' },
  };
  const card = {
    id: 'c',
    machineId: 'a',
    name: 'Web',
    directory: '/web',
    source: { type: 'docker', container: 'web' },
    secret: { token: 'service-credential' },
  };
  const store = { get: (table, id) => ({ servers, settings })[table][id] };
  const services = {
    get(id) {
      if (id !== card.id)
        throw Object.assign(new Error('missing'), { status: 404 });
      return card;
    },
  };
  const chat = createChatTargets({
    findMachine: (id) => servers[id],
    getService: (id) => services.get(id),
    getProject: (id) => settings[id],
  });
  const resolve = (message, mentions) =>
    resolveMcpMentions(connection, { message, mentions }, store, services);
  return { servers, settings, card, chat, resolve };
}

test('MCP task tools describe and validate only structured targets and /services', () => {
  const tools = visibleTools(connection);
  for (const [tool, args] of [
    ['create_task', { serverId: 'a', provider: 'codex' }],
    ['send_message', { chatId: 'a' }],
  ]) {
    const schema = tools.find(({ name }) => name === tool).inputSchema;
    assert.equal(schema.properties.mentions.maxItems, maxChatMentions);
    assert.equal(schema.properties.mentions.items.additionalProperties, false);
    const check = (message, mentions) =>
      validateCall(connection, tool, { ...args, message, mentions });
    assert.equal(check('/services', []), 'delegate');
    for (const text of ['/services', ' /Services\nпроверь', 'Обычный текст'])
      assert.equal(check(text, [server, service, project]), 'delegate');
    for (const text of [
      '/compact',
      ' /services2',
      '/services/other',
      '/services \n /compact',
      '/services /services',
    ])
      assert.throws(() => check(text, [server]));
    for (const mentions of [
      null,
      {},
      [null],
      ['@Web'],
      [server, server],
      [server, { kind: 'machine', id: 'a' }],
      [{ kind: 'session', id: 'a' }],
      [{ kind: 'service' }],
      [{ ...server, id: '../a' }],
      [{ ...server, id: ['a'] }],
      ...[
        'name',
        'path',
        'machineId',
        'target',
        'start',
        'end',
        'autoApprove',
      ].map((key) => [{ ...server, [key]: 'a' }]),
      Array.from({ length: maxChatMentions + 1 }, (_, i) => ({
        ...server,
        id: String(i),
      })),
    ])
      assert.throws(() => check('/services', mentions));
  }
});

test('MCP draft tools follow chat and service permissions and require exact selected IDs', () => {
  const read = { rules: connectionRules('read') };
  const args = { chatId: 'a', batchId: 'b', cardIds: ['c', 'd'] };
  const save = (cardIds) =>
    validateCall(connection, 'save_service_drafts', { ...args, cardIds });
  assert.equal(
    validateCall(read, 'get_service_drafts', { chatId: 'a' }),
    'chats',
  );
  assert.equal(save(args.cardIds), 'services');
  assert.throws(() => validateCall(read, 'save_service_drafts', args));
  assert.throws(() =>
    validateCall({ rules: { chats: 'deny' } }, 'get_service_drafts', {
      chatId: 'a',
    }),
  );
  for (const ids of [
    [],
    'a',
    ['a', 'a'],
    ['not-an-id'],
    [{}],
    Array.from({ length: 9 }, (_, i) => String(i)),
  ])
    assert.throws(() => save(ids));
});

test('MCP resolves mentions into ordered native chat ranges and matching review labels', () => {
  const { chat, resolve } = fixture();
  const result = resolve('  /services  🚀 @Web на @Production', [
    server,
    project,
    service,
  ]);
  assert.equal(
    result.message,
    '  /services  🚀 @Web на @Production @"Сайт API"',
  );
  assert.deepEqual(result.targets, ['a', 'b']);
  assert.deepEqual(result.labels, [
    '@Web · Production',
    '@Production',
    '@"Сайт API" · Staging',
  ]);
  const { mentions, targets } = chat.prepare(
    result.message,
    result.mentions,
    {},
    false,
  );
  assert.deepEqual(
    mentions.map((m) => [m.kind, m.id, m.text]),
    [
      ['service', 'c', '@Web'],
      ['machine', 'a', '@Production'],
      ['project', 'd', '@"Сайт API"'],
    ],
  );
  assert.equal(mentions[2].path, '/app');
  assert.equal(targets.size, 0);
  assert.doesNotMatch(JSON.stringify(result), /credential|ssh-identity|\/web/);
  assert.deepEqual(
    resolve('  /services  🚀 @Web на @Production', result.mentions),
    result,
  );
  assert.equal(
    serviceChatRequest(resolve('/services', [server]).message),
    serviceChatDefaultRequest + ' @Production',
  );
});

test('raw labels never grant access and ambiguous text gets its own selected token', () => {
  const { resolve } = fixture();
  assert.deepEqual(resolve('/services @Forbidden').targets, []);
  const text = 'mail@Web @WebApp @Web @Web';
  const result = resolve(text, [service]);
  assert.equal(result.message, text + ' @Web');
  assert.equal(result.mentions[0].start, text.length + 1);
});

test('MCP rechecks membership and target identities without binding live telemetry', () => {
  const { resolve, servers, settings, card } = fixture();
  const request = () => resolve('Inspect', [server, project, service]).binding;
  const binding = request();
  servers.a.status = 'offline';
  card.checkedAt = 'later';
  assert.deepEqual(request(), binding);
  for (const [object, field, changed] of [
    [servers.a.secret, 'password', 'rotated'],
    [servers.b, 'fingerprint', 'replacement'],
    [settings.d, 'path', '/renamed'],
    [card, 'directory', '/other'],
    [card.source, 'container', 'replacement'],
  ]) {
    const old = object[field];
    object[field] = changed;
    assert.notDeepEqual(request(), binding);
    object[field] = old;
  }
  const denied = (ref) =>
    assert.throws(() => resolve('Inspect', [ref]), {
      status: 403,
      message: 'Target unavailable',
    });
  denied({ ...server, id: 'f' });
  denied({ ...service, id: 'f' });
  denied({ ...project, id: 'e' });
  settings.d.machineId = card.machineId = 'f';
  denied(project);
  denied(service);
  delete servers.a;
  denied(server);
});
