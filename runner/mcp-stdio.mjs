import { once } from 'node:events';
import { request } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const maxLine = 64 * 1024;
const maxResponse = 1024 * 1024;
const fallback = 'http://127.0.0.1:8788/mcp';
const failure = (id, code, message) => ({
  jsonrpc: '2.0',
  id,
  error: { code, message },
});

function localEndpoint(env) {
  const match =
    /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):([1-9]\d{0,4})\/mcp$/.exec(
      env.MAYPLANE_MCP_URL ?? fallback,
    );
  const token = env.MAYPLANE_MCP_TOKEN;
  if (
    !match ||
    Number(match[2]) > 65535 ||
    !/^mpc_[\w-]{43}$/.test(token || '')
  )
    throw new Error('Invalid local MCP configuration');
  return {
    // No DNS, environment proxy, HTTP redirects or client-controlled URLs.
    hostname: match[1] === '[::1]' ? '::1' : '127.0.0.1',
    port: Number(match[2]),
    token,
  };
}

// A malformed peer cannot force an unbounded allocation by omitting newlines.
async function* lines(input) {
  let chunks = [],
    size = 0;
  for await (const data of input) {
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
    let start = 0;
    while (start < bytes.length) {
      const newline = bytes.indexOf(10, start);
      const part = bytes.subarray(start, newline < 0 ? bytes.length : newline);
      size += part.length;
      if (size <= maxLine) chunks.push(part);
      if (newline < 0) break;
      if (size) yield size > maxLine ? null : Buffer.concat(chunks, size);
      chunks = [];
      size = 0;
      start = newline + 1;
    }
  }
  if (size) yield size > maxLine ? null : Buffer.concat(chunks, size);
}

async function post(endpoint, data, message, version) {
  const headers = {
    Authorization: 'Bearer ' + endpoint.token,
    'Content-Type': 'application/json',
    'Content-Length': data.length,
    Accept: 'application/json, text/event-stream',
  };
  if (version && message.method !== 'initialize')
    headers['MCP-Protocol-Version'] = version;
  if (message.method !== 'initialize' && endpoint.session)
    headers['Mcp-Session-Id'] = endpoint.session;
  const req = request({
    hostname: endpoint.hostname,
    port: endpoint.port,
    path: '/mcp',
    method: 'POST',
    headers,
    agent: false,
    signal: AbortSignal.timeout(45_000),
  });
  // Keep the error handler attached after headers: a deadline may also
  // abort a response while it is being read.
  const reply = new Promise((resolve, reject) => {
    req.once('response', resolve);
    req.once('error', reject);
  });
  req.end(data);
  const res = await reply;
  // Never forward HTTP error bodies, cookies or redirects to the MCP client.
  if (
    res.statusCode !== 200 ||
    !/^application\/json(?:;|$)/i.test(res.headers['content-type'] || '')
  ) {
    res.destroy();
    return failure(
      message.id,
      -32000,
      res.statusCode === 401
        ? 'MayPlane rejected the connection token.'
        : 'MayPlane returned HTTP ' + res.statusCode + '.',
    );
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of res) {
    size += chunk.length;
    if (size > maxResponse) throw new Error('Oversized response');
    chunks.push(chunk);
  }
  const value = JSON.parse(Buffer.concat(chunks, size));
  if (
    value?.jsonrpc !== '2.0' ||
    value.id !== message.id ||
    Object.hasOwn(value, 'result') === Object.hasOwn(value, 'error') ||
    Object.hasOwn(value, 'method')
  )
    throw new Error('Invalid response');
  if (message.method === 'initialize') {
    const session = res.headers['mcp-session-id'];
    endpoint.session =
      typeof session === 'string' && /^[a-f0-9-]{36}$/.test(session)
        ? session
        : undefined;
  }
  return value;
}

export async function runMcpStdio({
  input = process.stdin,
  output = process.stdout,
  env = process.env,
} = {}) {
  const endpoint = localEndpoint(env);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let version;
  async function handle(line) {
    if (!line) return failure(null, -32600, 'Message too large');
    let message;
    try {
      message = JSON.parse(decoder.decode(line));
    } catch {
      return failure(null, -32700, 'Invalid JSON');
    }
    const { id, method } = message || {};
    if (
      message?.jsonrpc !== '2.0' ||
      typeof method !== 'string' ||
      (id !== undefined &&
        !Number.isSafeInteger(id) &&
        !(typeof id === 'string' && id.length <= 128))
    )
      return failure(null, -32600, 'Invalid request');
    // MayPlane sends no server-initiated requests. JSON-RPC
    // notifications have no response, including on transport errors.
    if (id === undefined) return;
    try {
      const response = await post(endpoint, line, message, version);
      if (
        method === 'initialize' &&
        /^\d{4}-\d{2}-\d{2}$/.test(response.result?.protocolVersion)
      )
        version = response.result.protocolVersion;
      return response;
    } catch {
      return failure(
        id,
        -32000,
        'Cannot read a response from local MayPlane. Check its state before retrying.',
      );
    }
  }
  // Serialize requests: no automatic retries, backpressure on both streams.
  for await (const line of lines(input)) {
    const reply = await handle(line);
    if (!reply) continue;
    const json = JSON.stringify(reply).replaceAll(endpoint.token, '[REDACTED]');
    if (!output.write(json + '\n')) await once(output, 'drain');
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  process.stdout.on('error', () => process.exit(1));
  runMcpStdio().catch(() => {
    process.stderr.write(
      'Check MAYPLANE_MCP_TOKEN and MAYPLANE_MCP_URL. A loopback MayPlane endpoint is required.\n',
    );
    process.exitCode = 1;
  });
}
