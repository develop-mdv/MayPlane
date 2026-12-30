import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as settle } from 'node:timers/promises';
import { createPanelFeed } from '../lib/panel-feed.ts';
import { panelJson } from '../lib/panel-request.ts';
import { translator } from '../lib/i18n/translate.mjs';

function workspace(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const doc = globalThis.document;
  globalThis.document = { hidden: false };
  t.after(() => {
    if (doc) globalThis.document = doc;
    else delete globalThis.document;
  });
  const status = [],
    errors = [];
  const feed = createPanelFeed((value) => status.push(value));
  const watch = (topic, read) => {
    const stop = feed.watch(
      topic,
      read,
      (e) => {
        if (e) errors.push(e);
      },
      6000,
    );
    t.after(stop);
    return stop;
  };
  async function advance(ms) {
    t.mock.timers.tick(ms);
    await settle();
  }
  return { feed, status, errors, watch, advance };
}

test('a short timeout recovers without an alert or a reconnect indicator', async (t) => {
  const { status, errors, watch, advance } = workspace(t);
  let reads = 0;
  watch('chat:one', async () => {
    if (++reads === 1)
      throw new DOMException('signal timed out', 'TimeoutError');
  });
  await settle();
  await advance(1000);
  assert.equal(reads, 2);
  await advance(12000);
  assert.deepEqual(errors, []);
  assert.deepEqual(status, []);
});

test('three delayed reads share one indicator and retry only unfinished reads', async (t) => {
  const { feed, status, errors, watch, advance } = workspace(t);
  const offline = new Set(['state', 'hub', 'chat:one']);
  const calls = [];
  for (const topic of offline) {
    watch(topic, async () => {
      calls.push(topic);
      if (offline.has(topic))
        throw Object.assign(new Error('signal timed out'), { status: 504 });
    });
  }
  await settle();
  for (const delay of [1000, 2000, 4000, 4999]) await advance(delay);
  assert.deepEqual(status, []);
  await advance(1);
  assert.deepEqual(status, [true]);
  assert.deepEqual(errors, []);
  offline.delete('state');
  offline.delete('hub');
  feed.retry();
  await settle();
  assert.deepEqual(status, [true]);
  calls.length = 0;
  offline.clear();
  feed.retry();
  await settle();
  assert.deepEqual(calls, ['chat:one']);
  assert.deepEqual(status, [true, false]);
  assert.deepEqual(errors, []);
});

test('leaving a stalled chat clears its indicator and a retry cannot overlap an active read', async (t) => {
  const { feed, status, errors, watch, advance } = workspace(t);
  let calls = 0;
  const stop = watch(
    'chat:one',
    (signal) =>
      new Promise((_, reject) => {
        calls++;
        signal.addEventListener('abort', () => reject(signal.reason));
      }),
  );
  await advance(12000);
  feed.retry();
  feed.retry();
  assert.equal(calls, 1);
  stop();
  await settle();
  await advance(90000);
  assert.equal(calls, 1);
  assert.deepEqual(status, [true, false]);
  assert.deepEqual(errors, []);
});

test('real access errors are visible immediately and stay separate from transport failures', async (t) => {
  const { status, errors, watch } = workspace(t);
  watch('chat:one', async () => {
    throw Object.assign(new Error('Access denied'), { status: 403 });
  });
  await settle();
  assert.deepEqual(status, []);
  assert.deepEqual(errors, ['Access denied']);
});

test('a timed-out send is never replayed and the user is told to check the chat', async (t) => {
  const request = t.mock.method(globalThis, 'fetch', async () => {
    throw new DOMException('signal timed out', 'TimeoutError');
  });
  await assert.rejects(
    panelJson('/api/hub/sessions/id/message', { method: 'POST' }, 10000),
    (error) => {
      assert.match(error.message, /Check the chat/);
      assert.match(translator('ru')(error.message), /Перед повтором проверьте/);
      return true;
    },
  );
  assert.equal(request.mock.callCount(), 1);
});

test('panel requests handle timeouts in the body and preserve authentication and server errors', async (t) => {
  let unauthorized = 0;
  const responses = [
    {
      status: 200,
      ok: true,
      json: async () => {
        throw new DOMException('signal timed out', 'TimeoutError');
      },
    },
    Response.json({ error: 'signal timed out' }, { status: 504 }),
    new Response('<html>gateway</html>', { status: 502 }),
    Response.json({ error: 'Sign in' }, { status: 401 }),
    Response.json({ error: 'Access denied' }, { status: 403 }),
  ];
  t.mock.method(globalThis, 'fetch', async () => responses.shift());
  const get = () => panelJson('/api/hub', {}, 10000, () => unauthorized++);
  for (const status of [200, 504, 502]) {
    await assert.rejects(get(), {
      status,
      message: 'No response from the panel. Please try again.',
    });
  }
  await assert.rejects(get(), { status: 401, message: 'Sign in' });
  assert.equal(unauthorized, 1);
  await assert.rejects(get(), { status: 403, message: 'Access denied' });
});
