import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createMcpAccess } from '../runner/mcp-access.mjs';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { createNotificationPush } from '../runner/notification-push.mjs';

const worker = readFileSync(
  new URL('../public/reply-notifications.js', import.meta.url),
  'utf8',
);

test('only active, opted-in owners receive generic MCP reminders, even with previews enabled', async () => {
  const deliveries = [];
  let enabled = true,
    state;
  const store = {
    get: () => state,
    save: (_table, record, secret) => {
      state = { ...record, secret };
    },
  };
  const push = createNotificationPush(store, {
    ownerActive: (id) => enabled && id === 'owner',
    sendNotification: async (_subscription, json, options) => {
      deliveries.push({
        data: JSON.parse(json),
        topic: options.topic,
        ttl: options.TTL,
      });
    },
  });
  const notice = {
    kind: 'mcp',
    id: randomUUID(),
    provider: 'private',
    version: 'private',
    chat: 'private',
    preview: 'private',
    details: 'private',
  };
  await push.publish(notice);
  assert.equal(deliveries.length, 0);
  push.handle(
    'POST',
    {
      subscription: {
        endpoint: 'https://fcm.googleapis.com/fcm/send/test-only',
        keys: { p256dh: 'x'.repeat(87), auth: 'x'.repeat(22) },
      },
      language: 'ru',
      previews: true,
      sound: false,
    },
    'owner',
    () => {},
  );
  await push.publish({ ...notice, id: 'invalid' });
  await push.publish(notice);
  await push.publish({ ...notice, id: randomUUID() });
  assert.equal(deliveries.length, 2);
  assert.deepEqual(deliveries[0].data, {
    id: notice.id,
    kind: 'mcp',
    version: 1,
    provider: 'MayPlane',
    language: 'ru',
    sound: false,
  });
  assert.equal(deliveries[0].topic, deliveries[1].topic);
  assert.equal(deliveries[0].ttl, 120);
  enabled = false;
  await push.publish(notice);
  assert.equal(deliveries.length, 2);
  assert.equal(Object.keys(state.secret.subscriptions).length, 0);
  push.close();
});

function fixture() {
  const events = {},
    tabs = [],
    notifications = [],
    opened = [];
  const self = {
    addEventListener: (key, fn) => {
      events[key] = fn;
    },
    clients: {
      matchAll: async () => tabs,
      openWindow: async (url) => opened.push(url),
    },
    registration: {
      showNotification: async (title, options) =>
        notifications.push({ title, ...options }),
    },
  };
  runInNewContext(worker, { self, URL });
  let work;
  const waitUntil = (pending) => {
    work = pending;
  };
  return {
    tabs,
    notifications,
    opened,
    push(payload) {
      events.push({ waitUntil, data: { json: () => payload } });
      return work;
    },
    click(data) {
      events.notificationclick({
        waitUntil,
        notification: { data, close() {} },
      });
      return work;
    },
  };
}

test('the worker shows localized MCP notifications and opens only a same-origin approval link', async () => {
  const f = fixture();
  for (const language of ['ru', 'en']) {
    const id = randomUUID();
    await f.push({
      kind: 'mcp',
      id,
      language,
      sound: false,
      chat: 'private',
      preview: 'private',
    });
    const item = f.notifications.at(-1);
    assert.equal(item.lang, language);
    assert.equal(item.silent, true);
    assert.equal(item.tag, 'mayplane-mcp-approval');
    assert.match(item.body, language === 'ru' ? /подтвердить/ : /approve/);
    assert.ok(!JSON.stringify(item).includes('private'));
    await f.click(item.data);
    assert.equal(f.opened.at(-1), '/#approval=' + id);
  }
  for (const id of [
    'bad',
    randomUUID() + '&url=https://example.com',
    null,
    [randomUUID()],
  ]) {
    await f.push({ id, kind: 'mcp' });
    await f.click({ approvalId: id });
  }
  assert.equal(f.notifications.length, 2);
  assert.equal(f.opened.length, 2);
});

test('the worker skips foreground reminders and routes approvals and ordinary chat replies separately', async () => {
  const f = fixture();
  const id = randomUUID();
  const tab = {
    url: 'https://plane.example/',
    focused: true,
    visibilityState: 'visible',
    postMessage(data) {
      this.message = data;
    },
    focus() {
      this.focused = true;
    },
  };
  f.tabs.push(tab);
  await f.push({ kind: 'mcp', id });
  assert.equal(f.notifications.length, 0);
  tab.focused = false;
  await f.push({ kind: 'mcp', id });
  await f.click(f.notifications[0].data);
  assert.equal(tab.message.type, 'mayplane:open-reply');
  assert.equal(tab.message.hash, '#approval=' + id);
  assert.ok(tab.focused);
  tab.focused = false;
  await f.push({
    kind: 'approval',
    id,
    version: 42,
    preview: 'Review changes',
  });
  const notice = f.notifications.at(-1);
  assert.equal(notice.tag, 'mayplane-approval');
  assert.equal(notice.body, 'Review changes');
  await f.click(notice.data);
  assert.equal(tab.message.hash, '#reply=' + id + '&request=42');
  assert.equal(f.opened.length, 0);
});

test('polling and retrying an outstanding request do not trigger duplicate pushes', async (t) => {
  const db = new DatabaseSync(':memory:');
  const id = randomUUID();
  const notified = [];
  const access = createMcpAccess({
    store: {
      db,
      encryptJson: JSON.stringify,
      decryptJson: JSON.parse,
      list: () => [{ id }],
      get: () => ({ id, name: 'Test' }),
      orderedServers: () => [],
    },
    hub: { notify: async (value) => notified.push(value) },
    ownerVersion: () => 1,
    panelUrl: () => 'https://plane.example',
  });
  t.after(() => {
    access.close();
    db.close();
  });
  const { connection } = access.create({
    name: 'Test',
    mode: 'ask',
    machineIds: [id],
  });
  const first = await access.call(connection, 'list_chats', {});
  assert.equal(first.status, 'pending');
  assert.equal(
    (await access.call(connection, 'list_chats', {})).operationId,
    first.operationId,
  );
  await access.call(connection, 'get_operation', {
    operationId: first.operationId,
  });
  await access.call(connection, 'list_servers', {});
  await access.decide(first.operationId, { decision: 'decline' });
  assert.deepEqual(notified, [first.operationId]);
});
