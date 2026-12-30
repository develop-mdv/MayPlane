import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../runner/store.mjs';
import { seal, unseal } from '../runner/security.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mayplane-history-'));
  const key = randomBytes(32);
  const stores = [];
  const open = () => {
    const store = openStore(dir, key);
    stores.push(store);
    return store;
  };
  t.after(() => {
    for (const store of stores) if (store.db.isOpen) store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const session = {
    id: randomUUID(),
    recordType: 'session',
    machineId: randomUUID(),
  };
  const old = (db, id, secret) =>
    db
      .prepare('INSERT INTO settings VALUES (?,?,?)')
      .run(
        id,
        JSON.stringify({ ...session, id }),
        seal(JSON.stringify(secret), key),
      );
  return { dir, key, open, old, session };
}

test('migrates encrypted messages once, preserves order, attachments, links and over 2000 messages', (t) => {
  const { open, old, session, key } = fixture(t);
  const legacy = open();
  const messages = Array.from({ length: 2055 }, (_, i) => ({
    id: 'private-id-' + i,
    role: i % 2 ? 'user' : 'assistant',
    content: 'private content ' + i,
  }));
  messages[1].mentions = [{ kind: 'service', id: 'private-service' }];
  messages[1].attachments = [{ id: 'file', name: 'private-name' }];
  old(legacy.db, session.id, {
    title: 'private-title',
    messages,
    approvals: [],
  });
  legacy.saveChatAttachment(session.id, {
    id: 'file',
    bytes: Buffer.from('private bytes'),
  });
  legacy.close();
  const store = open();
  const meta = store.db
    .prepare('SELECT * FROM settings WHERE id=?')
    .get(session.id);
  assert(!JSON.stringify(meta).includes('private'));
  assert(!Object.hasOwn(JSON.parse(unseal(meta.secret, key)), 'messages'));
  const full = store.get('settings', session.id);
  assert.deepEqual(full.secret.messages, messages);
  assert.equal(full.secret.historyHints.services[0].id, 'private-service');
  assert.equal(
    store.chatAttachment(session.id, 'file').bytes.toString(),
    'private bytes',
  );
  const persisted = store.db
    .prepare('SELECT * FROM chat_messages ORDER BY position')
    .all();
  assert.equal(persisted.length, messages.length);
  assert(!JSON.stringify(persisted).includes('private'));
  const paged = [];
  let cursor = {};
  for (;;) {
    const next = store.history.window(session.id, new URLSearchParams(cursor));
    assert(next.messages.length <= 40);
    paged.unshift(...next.messages.map((m) => m.id));
    if (!next.hasOlder) break;
    cursor = { before: next.messages[0].position, epoch: next.epoch };
  }
  assert.deepEqual(
    paged,
    messages.map((m) => m.id),
  );
  store.close();
  const reopened = open();
  assert.deepEqual(
    reopened.db
      .prepare('SELECT * FROM chat_messages ORDER BY position LIMIT 1')
      .get(),
    persisted[0],
  );
  reopened.db.prepare('DELETE FROM settings WHERE id=?').run(session.id);
  assert(!reopened.db.prepare('SELECT * FROM chat_messages').get());
  assert(!reopened.db.prepare('SELECT * FROM chat_heads').get());
  assert(!reopened.chatAttachment(session.id, 'file'));
});

test('a failed migration rolls the entire batch back without replacing the old transcript', (t) => {
  const { open, old, session, dir } = fixture(t);
  const legacy = open();
  old(legacy.db, session.id, { messages: [{ id: 'one', content: 'old' }] });
  old(legacy.db, randomUUID(), { messages: 'damaged' });
  const previous = legacy.db.prepare('SELECT * FROM settings').all();
  legacy.close();
  assert.throws(open, /Invalid chat history/);
  const db = new DatabaseSync(join(dir, 'mayplane.sqlite'), { readOnly: true });
  try {
    assert.deepEqual(db.prepare('SELECT * FROM settings').all(), previous);
    assert(!db.prepare('SELECT * FROM chat_messages').get());
  } finally {
    db.close();
  }
});

test('only changed rows are written, deltas include edits and stale epochs reset', (t) => {
  const { open, session } = fixture(t);
  const store = open();
  const id = session.id;
  const page = (args = {}) =>
    store.history.window(id, new URLSearchParams(args));
  const messages = Array.from({ length: 88 }, (_, i) => ({
    id: String(i),
    role: 'assistant',
    content: String(i),
  }));
  store.save('settings', session, { messages });
  const initial = page();
  const cursor = { since: initial.revision, epoch: initial.epoch };
  const older = { before: initial.messages[0].position, epoch: initial.epoch };
  assert(page(cursor).unchanged);
  const first = () =>
    store.db
      .prepare('SELECT * FROM chat_messages ORDER BY position LIMIT 1')
      .get();
  const untouched = first();
  const updated = store.get('settings', id);
  store.history.edit(updated, { ...messages[76], content: 'updated' });
  store.history.edit(updated, {
    id: 'new',
    role: 'tool',
    content: 'large output',
  });
  store.save('settings', updated);
  assert.deepEqual(first(), untouched);
  assert.equal(page(older).messages.at(-1).id, '47');
  const delta = page(cursor);
  assert(delta.delta);
  assert.deepEqual(
    delta.messages.map((m) => m.content),
    ['updated', ''],
  );
  const position = delta.messages.at(-1).position;
  assert.equal(store.history.tool(id, position), 'large output');
  assert.throws(() => store.history.tool(randomUUID(), position), {
    status: 404,
  });
  assert.throws(() => page({ limit: 101 }), { status: 400 });
  assert.throws(() => page({ limit: -1 }), { status: 400 });
  assert.throws(() => page({ ...older, since: 1 }), { status: 400 });
  assert.throws(() => page({ since: 'NaN' }), { status: 400 });
  const replaced = store.get('settings', id);
  replaced.secret.messages = messages.slice(0, 3);
  store.save('settings', replaced);
  assert(!page(cursor).delta);
  assert.throws(() => page(older), { status: 409 });
  assert.throws(() => store.history.tool(id, position), { status: 404 });
  assert.equal(page().messages.length, 3);
});

test('a stream sends only the suffix unless the provider replaces the item', (t) => {
  const { open, session } = fixture(t);
  const store = open();
  const id = session.id;
  const message = { id: 'a', role: 'assistant', content: 'Привет 🌎' };
  store.save('settings', session, { messages: [message] });
  const first = store.history.window(id, new URLSearchParams());
  const cursor = new URLSearchParams({
    epoch: first.epoch,
    since: first.revision,
    tail: first.messages[0].position,
    offset: message.content.length,
  });
  const metadata = () =>
    store.db.prepare('SELECT secret FROM settings WHERE id=?').get(id).secret;
  const original = metadata();
  store.history.updateText(
    id,
    { ...message, content: message.content + '!' },
    true,
  );
  store.history.updateText(
    id,
    { ...message, content: message.content + '! OK' },
    true,
  );
  const delta = store.history.window(id, cursor);
  assert(delta.messagesOnly);
  assert.equal(delta.messages[0].appendFrom, message.content.length);
  assert.equal(delta.messages[0].content, '! OK');
  assert.equal(metadata(), original);
  store.history.updateText(
    id,
    { ...message, content: 'completely replaced' },
    false,
  );
  assert.equal(
    store.history.window(id, cursor).messages[0].content,
    'completely replaced',
  );
  const current = store.get('settings', id);
  store.save('settings', { ...current, status: 'idle' });
  assert.equal(store.history.window(id, cursor).messagesOnly, false);
});
