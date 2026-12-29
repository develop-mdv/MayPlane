import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { PassThrough, Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { runMcpStdio } from '../runner/mcp-stdio.mjs';

const token = 'mpc_' + randomBytes(32).toString('base64url');
const script = fileURLToPath(
  new URL('../runner/mcp-stdio.mjs', import.meta.url),
);
const line = (id, method, params) =>
  JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';

async function run(chunks, env = {}) {
  const output = new PassThrough();
  let result = '';
  output.setEncoding('utf8');
  output.on('data', (chunk) => {
    result += chunk;
  });
  await runMcpStdio({
    env: { MAYPLANE_MCP_TOKEN: token, ...env },
    input: Readable.from(chunks),
    output,
  });
  assert.ok(!result.includes(token));
  return result
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((row) => JSON.parse(row));
}

async function serve(t, handle) {
  const server = createServer(handle);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return 'http://127.0.0.1:' + server.address().port;
}

test('stdio requires an explicit connection secret and a literal loopback MCP endpoint', async () => {
  for (const MAYPLANE_MCP_URL of [
    'https://example.org/mcp',
    'http://user@127.0.0.1:8788/mcp',
    'http://localhost.example:8788/mcp',
    'http://127.0.0.1:8788/api/state',
    'http://127.0.0.1:8788/mcp?token=wrong',
    'http://127.0.0.1:99999/mcp',
    'http://127.0.0.1:1@other.example/mcp',
    'http://[::ffff:127.0.0.1]:8788/mcp',
    'http://localhost:8788/%2e%2e/mcp',
  ])
    await assert.rejects(run([], { MAYPLANE_MCP_URL }), /Invalid local MCP/);
  for (const MAYPLANE_MCP_TOKEN of [
    '',
    'bad',
    token + '\r\nX-Test: 1',
    token.replace('mpc_', 'mpoa_'),
  ])
    await assert.rejects(run([], { MAYPLANE_MCP_TOKEN }), /Invalid local MCP/);
  assert.deepEqual(
    await run([], { MAYPLANE_MCP_URL: 'http://[::1]:8788/mcp' }),
    [],
  );
});

test('framing bounds unfinished lines, discards invalid UTF-8 and ignores notifications', async () => {
  const result = await run([
    Buffer.alloc(65536, 97),
    'a',
    'b\n',
    Buffer.from([255, 10]),
    '\nnot json\r\n{}\n',
    line(undefined, 'notifications/initialized'),
    line(null, 'ping'),
    'x'.repeat(65537),
  ]);
  assert.deepEqual(
    result.map((x) => x.error.code),
    [-32600, -32700, -32700, -32600, -32600, -32600],
  );
  assert.ok(result.every((x) => x.jsonrpc === '2.0' && x.id === null));
});

test('stdio CLI forwards only authenticated JSON-RPC to loopback and keeps stdout clean', async (t) => {
  const requests = [];
  const base = await serve(t, async (req, res) => {
    let body = '';
    req.setEncoding('utf8');
    for await (const part of req) body += part;
    const message = JSON.parse(body);
    requests.push({
      method: req.method,
      url: req.url,
      headers: req.headers,
      message,
    });
    const result =
      message.method === 'initialize'
        ? { protocolVersion: '2025-11-25' }
        : { value: 'Сервер', token };
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Mcp-Session-Id': 'a'.repeat(36),
    });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
  });
  const child = spawn(process.execPath, [script], {
    env: {
      MAYPLANE_MCP_URL: base.replace('127.0.0.1', 'localhost') + '/mcp',
      MAYPLANE_MCP_TOKEN: token,
      HTTP_PROXY: 'http://127.0.0.1:1',
      NODE_USE_ENV_PROXY: '1',
    },
  });
  t.after(() => child.kill());
  let stdout = '',
    stderr = '';
  child.stdout.setEncoding('utf8').on('data', (x) => {
    stdout += x;
  });
  child.stderr.setEncoding('utf8').on('data', (x) => {
    stderr += x;
  });
  const closed = once(child, 'close');
  child.stdin.end(
    line(1, 'initialize') +
      line(undefined, 'notifications/initialized') +
      line('two', 'tools/call', { name: 'list_servers' }),
  );
  assert.equal((await closed)[0], 0);
  assert.ok(!stdout.includes(token) && !stderr.includes(token));
  const replies = stdout
    .trim()
    .split('\n')
    .map((s) => JSON.parse(s));
  assert.deepEqual(
    replies.map((r) => r.id),
    [1, 'two'],
  );
  assert.equal(replies[1].result.value, 'Сервер');
  assert.equal(replies[1].result.token, '[REDACTED]');
  assert.equal(requests.length, 2);
  assert.ok(
    requests.every(
      (r) =>
        r.method === 'POST' &&
        r.url === '/mcp' &&
        r.headers.authorization === 'Bearer ' + token &&
        !r.headers.cookie,
    ),
  );
  assert.equal(requests[1].headers['mcp-protocol-version'], '2025-11-25');
  assert.equal(requests[1].headers['mcp-session-id'], 'a'.repeat(36));
});

test('stdio does not follow redirects, forward HTTP failures or retry invalid replies', async (t) => {
  let total = 0;
  const base = await serve(t, (req, res) => {
    ++total;
    req.resume();
    const headers = { 'Content-Type': 'application/json' };
    if (total === 1)
      res.writeHead(307, { Location: base + '/private' }).end('private');
    else if (total === 2) res.writeHead(401).end('private');
    else if (total === 3)
      res
        .writeHead(200, headers)
        .end(JSON.stringify({ jsonrpc: '2.0', id: 99, result: 'private' }));
    else res.writeHead(200, headers).end('x'.repeat(1024 * 1024 + 1));
  });
  const ok = Buffer.from(line(1, 'tools/call', { message: '⚡' }));
  const split = ok.indexOf(Buffer.from('⚡')) + 1;
  const replies = await run(
    [
      ok.subarray(0, split),
      ok.subarray(split),
      line(2, 'ping'),
      line(3, 'ping'),
      line(4, 'ping'),
    ],
    { MAYPLANE_MCP_URL: base + '/mcp' },
  );
  assert.equal(total, 4);
  assert.deepEqual(
    replies.map((x) => x.id),
    [1, 2, 3, 4],
  );
  assert.ok(replies.every((x) => x.error.code === -32000));
  assert.ok(!JSON.stringify(replies).includes('private'));
});
