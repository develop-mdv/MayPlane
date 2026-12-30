import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createMcpAccess } from '../runner/mcp-access.mjs';
import { customizationRevision } from '../runner/service-customization.mjs';

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE settings (id TEXT PRIMARY KEY, data TEXT NOT NULL)');
  const host = { id: randomUUID(), name: 'Host', transport: 'local' };
  const target = {
    id: randomUUID(),
    name: 'Remote',
    secret: { password: 'real-secret' },
  };
  const project = {
    id: randomUUID(),
    name: 'Checkout',
    machineId: target.id,
    recordType: 'workspace',
  };
  const records = new Map([host, target, project].map((x) => [x.id, x]));
  const registry = new Map();
  const writes = [];
  const access = createMcpAccess({
    store: {
      db,
      get: (_, id) => records.get(id),
      list: () => [host, target],
      encryptJson: JSON.stringify,
      decryptJson: JSON.parse,
    },
    ownerVersion: () => 1,
    grantActive: () => true,
    panelUrl: () => 'https://panel.example',
    hub: {
      services: {
        get: (id) => registry.get(id),
        list: () => [...registry.values()],
      },
      dispatch(path, method, body, delegated) {
        delegated.check();
        writes.push({ path, method, body });
        return {
          results: body.ids.map((id) => ({
            id,
            serviceId: randomUUID(),
            existing: false,
          })),
        };
      },
    },
  });
  t.after(() => {
    access.close();
    db.close();
  });
  const { connection } = access.create({
    name: 'Agent',
    mode: 'custom',
    machineIds: [host.id, target.id],
    rules: {
      chats: 'auto',
      services: 'auto',
      delegate: 'ask',
      projects: 'deny',
      machines: 'deny',
      logs: 'deny',
    },
  });
  const card = {
    id: randomUUID(),
    fields: {
      machineId: target.id,
      name: 'API',
      projectId: project.id,
      source: { type: 'manual' },
    },
  };
  const batch = {
    id: randomUUID(),
    cards: [card],
    warnings: ['private-debug-output'],
    mcpTurnId: randomUUID(),
    mcpMachineIds: [target.id],
  };
  const chat = {
    id: randomUUID(),
    recordType: 'session',
    machineId: host.id,
    mcpConnectionId: connection.id,
    mcpTurn: true,
    status: 'idle',
    secret: { mcpDraftTurnId: batch.mcpTurnId, serviceBatches: [batch] },
  };
  records.set(chat.id, chat);
  const read = (c = connection) =>
    access.call(c, 'get_service_drafts', { chatId: chat.id });
  const save = (...cardIds) =>
    access.call(connection, 'save_service_drafts', {
      chatId: chat.id,
      batchId: batch.id,
      cardIds: cardIds.length ? cardIds : [card.id],
    });
  const accept = ({ operationId }) =>
    access.decide(operationId, { decision: 'accept' });
  return {
    host,
    target,
    project,
    card,
    batch,
    chat,
    connection,
    registry,
    writes,
    access,
    read,
    save,
    accept,
  };
}

test('MCP draft summaries omit raw fields, warnings and unsafe links and save only selected cards', async (t) => {
  const { card, batch, chat, writes, access, read, save, accept } = fixture(t);
  const sensitive = {
    id: randomUUID(),
    fields: {
      ...card.fields,
      name: 'Admin real-secret',
      notes: 'private-notes',
      source: { type: 'docker', container: 'admin' },
      page: { type: 'ssh', port: 4321, path: '/private-page' },
      healthUrl: 'http://127.0.0.1:1234/private-health',
      url: 'https://example.com/webhooks/private-token',
      customization: { design: { html: '<div>private-html</div>' } },
      inputFields: [{ label: 'private-field', type: 'secret' }],
    },
  };
  batch.cards.push(sensitive);
  const response = await read();
  const [group] = response.result.batches;
  assert.equal(group.warningCount, 1);
  assert.equal(group.cards[1].requiresReview, true);
  assert.deepEqual(group.cards[1].components, [
    { type: 'docker', name: 'admin' },
  ]);
  assert.equal(group.cards[1].url, undefined);
  const approved = await save();
  assert.equal(approved.status, 'completed');
  assert.equal(approved.result.results[0].cardId, card.id);
  assert.deepEqual(writes, [
    {
      path: 'sessions/' + chat.id + '/service-drafts/' + batch.id + '/save',
      method: 'POST',
      body: { ids: [card.id] },
    },
  ]);
  const pending = await save(sensitive.id);
  assert.equal(pending.status, 'pending');
  assert.equal(writes.length, 1);
  assert.doesNotMatch(
    JSON.stringify([response, pending, access.snapshot()]),
    /real-secret|private-|127\.0\.0\.1/,
  );
  assert.equal((await accept(pending)).status, 'completed');
  assert.deepEqual(writes[1].body.ids, [sensitive.id]);
});

test('MCP draft access cannot cross the delegated turn, grant, server or project boundary', async (t) => {
  const {
    host,
    target,
    project,
    card,
    batch,
    chat,
    connection,
    access,
    writes,
    read,
    save,
  } = fixture(t);
  await assert.rejects(read({ ...connection, grantId: randomUUID() }), {
    status: 403,
  });
  await assert.rejects(read({ ...connection, machineIds: [host.id] }), {
    status: 403,
  });
  await assert.rejects(save(card.id, randomUUID()), { status: 403 });
  batch.mcpMachineIds = [host.id];
  await assert.rejects(save(), { status: 403 });
  batch.mcpMachineIds = [target.id];
  project.machineId = host.id;
  await assert.rejects(save(), { status: 403 });
  project.machineId = target.id;
  batch.replaced = true;
  assert.deepEqual((await read()).result.batches, []);
  await assert.rejects(save(), { status: 403 });
  batch.replaced = false;
  const { operationId } = await read();
  chat.secret.mcpDraftTurnId = randomUUID();
  await assert.rejects(
    access.call(connection, 'get_operation', { operationId }),
    { status: 409 },
  );
  assert.deepEqual((await read()).result.batches, []);
  await assert.rejects(save(), { status: 403 });
  delete chat.secret.mcpDraftTurnId;
  delete batch.mcpTurnId;
  await assert.rejects(save(), { status: 403 });
  assert.equal(writes.length, 0);
});

test('MCP approval pins credentials, project, deduplication and the complete hidden proposal', async (t) => {
  const { target, project, card, registry, writes, save, accept } = fixture(t);
  card.fields.inputFields = [{ type: 'secret', label: 'Token' }];
  for (const change of [
    () => {
      target.secret.password = 'rotated';
    },
    () => {
      project.path = '/new';
    },
    () => {
      card.fields.inputFields[0].label = 'Changed';
    },
    () => {
      registry.set('existing', { ...card.fields, id: 'existing' });
    },
  ]) {
    const pending = await save();
    assert.equal(pending.status, 'pending');
    change();
    assert.equal((await accept(pending)).status, 'failed');
  }
  assert.equal(writes.length, 0);
});

test('MCP service transfers require both servers and the exact existing revision', async (t) => {
  const { host, card, batch, registry, writes, save, accept } = fixture(t);
  const original = {
    id: randomUUID(),
    machineId: host.id,
    name: 'Original',
    source: { type: 'manual' },
  };
  registry.set(original.id, original);
  card.edit = {
    serviceId: original.id,
    revision: customizationRevision(original, true),
  };
  await assert.rejects(save(), { status: 403 });
  batch.mcpMachineIds.push(host.id);
  const pending = await save();
  assert.equal(pending.status, 'pending');
  original.name = 'Edited by owner';
  assert.equal((await accept(pending)).status, 'failed');
  assert.equal(writes.length, 0);
});
