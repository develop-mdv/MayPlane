import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { AgentRpc } from '../runner/agent-rpc.mjs';

function fixture(t, options) {
  const stdout = new PassThrough();
  const rpc = new AgentRpc(
    {
      stdout,
      stderr: new PassThrough(),
      input: new PassThrough(),
      events: new EventEmitter(),
      close() {},
    },
    options,
  );
  t.after(() => rpc.close());
  const received = [];
  rpc.on('message', (message) => received.push(message));
  const write = (...messages) =>
    stdout.write(
      messages.map((message) => JSON.stringify(message) + '\n').join(''),
    );
  return { rpc, received, write };
}

const text = (delta, fields = {}) => ({
  method: 'item/agentMessage/delta',
  params: {
    threadId: 'thread',
    turnId: 'turn',
    itemId: 'reply',
    delta,
    ...fields,
  },
});

test('Codex text is combined only within one read and flushed before RPC replies and approvals', async (t) => {
  const { rpc, received, write } = fixture(t, { coalesceCodexText: true });
  const approval = {
    id: 'approval',
    method: 'item/commandExecution/requestApproval',
  };
  const response = rpc.request('probe');
  write(
    text('О'),
    text('т'),
    { id: 1, result: 42 },
    text('вет'),
    approval,
    text('!'),
  );
  assert.deepEqual(received, [text('От'), text('вет'), approval, text('!')]);
  write(text(' '), text('🌍'));
  assert.deepEqual(received.at(-1), text(' 🌍'));
  assert.equal(received.length, 5);
  assert.equal(await response, 42);
});

test('Codex does not combine distinct items, extended events, requests or tool output', (t) => {
  const { received, write } = fixture(t, { coalesceCodexText: true });
  const output = {
    ...text('log'),
    method: 'item/commandExecution/outputDelta',
  };
  const input = [
    text('a'),
    text('b', { itemId: 'other' }),
    text('c'),
    text('d', { turnId: 'other' }),
    text('e'),
    text('f', { threadId: 'other' }),
    text('g'),
    text('h', { index: 1 }),
    text('i'),
    { ...text('j'), id: 43 },
    text('k'),
    output,
    output,
  ];
  write(...input);
  assert.deepEqual(received, input);
});

test('other RPC clients retain individual deltas and closing mid-batch stops delivery', (t) => {
  const other = fixture(t);
  other.write(text('a'), text('b'));
  assert.deepEqual(other.received, [text('a'), text('b')]);
  const { rpc, received, write } = fixture(t, { coalesceCodexText: true });
  rpc.once('message', () => rpc.close());
  write(text('a'), text('b'), { method: 'turn/completed' }, text('c'));
  assert.deepEqual(received, [text('ab')]);
});
