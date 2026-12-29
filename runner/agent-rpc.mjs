import { EventEmitter } from 'node:events';
import { StringDecoder } from 'node:string_decoder';

// Only combine ordinary text notifications. Extra fields may carry information
// about the individual delta, so forward unfamiliar shapes unchanged.
function plainCodexText(message) {
  const p = message?.params;
  return (
    message?.method === 'item/agentMessage/delta' &&
    Object.keys(message).every((key) => ['jsonrpc', 'method', 'params'].includes(key)) &&
    typeof p?.threadId === 'string' && p.threadId &&
    typeof p.turnId === 'string' && p.turnId &&
    typeof p.itemId === 'string' && p.itemId &&
    typeof p.delta === 'string' &&
    Object.keys(p).length === 4
  );
}

// Both Codex app-server and ACP use newline-delimited JSON-RPC over stdio.
export class AgentRpc extends EventEmitter {
  constructor(process, { timeout = 30000, coalesceCodexText = false } = {}) {
    super();
    this.process = process;
    this.pending = new Map();
    this.sequence = 0;
    this.buffer = '';
    this.timeout = timeout;
    this.dead = false;
    const decoder = new StringDecoder('utf8');
    process.stdout.on('data', (chunk) => {
      if (this.dead) return;
      this.buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk);
      if (this.buffer.length > 8 * 1024 * 1024)
        return this.close(new Error('Превышен размер события агента'));
      // Flush before the next distinct event and before returning from this
      // stdout callback. No timers or text pending across reads or RPC replies.
      let end, text;
      const flush = () => {
        if (text && !this.dead) this.emit('message', text);
        text = undefined;
      };
      while (!this.dead && (end = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, end);
        this.buffer = this.buffer.slice(end + 1);
        if (!line.trim()) {
          flush();
          continue;
        }
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          flush();
          continue;
        }
        if (coalesceCodexText && plainCodexText(message)) {
          const next = message.params;
          if (text && text.jsonrpc === message.jsonrpc &&
              text.params.threadId === next.threadId &&
              text.params.turnId === next.turnId &&
              text.params.itemId === next.itemId) {
            text.params.delta += next.delta;
          } else {
            flush();
            text = message;
          }
          continue;
        }
        flush();
        if (this.dead) break;
        if (!message) continue;
        if (message.id !== undefined && !message.method) {
          const request = this.pending.get(message.id);
          if (!request) continue;
          clearTimeout(request.timer);
          this.pending.delete(message.id);
          if (message.error) {
            request.reject(new Error(message.error.message || 'Ошибка агента'));
          } else {
            request.resolve(message.result);
          }
        } else this.emit('message', message);
      }
      flush();
    });
    process.events.on('error', (error) => this.close(error));
    process.events.on('close', () =>
      this.close(new Error('Соединение с агентом закрыто')),
    );
    process.input.on('error', (error) => this.close(error));
    process.stderr.on('data', () => {}); // Never log arbitrary agent stderr or tokens.
  }
  send(message) {
    if (this.dead) throw new Error('Агент отключён');
    this.process.input.write(
      JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n',
    );
  }
  request(method, params = {}, timeout = this.timeout) {
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      // A caller can manage a streaming request's lifetime instead.
      const timer = timeout === null
        ? null
        : setTimeout(() => {
            this.pending.delete(id);
            reject(new Error(`Агент не ответил: ${method}`));
          }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.send({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }
  notify(method, params = {}) {
    this.send({ method, params });
  }
  respond(id, result) {
    this.send({ id, result });
  }
  reject(id) {
    this.send({
      id,
      error: { code: -32601, message: 'Client method not supported' },
    });
  }
  close(error = new Error('Агент отключён')) {
    if (this.dead) return;
    this.dead = true;
    this.buffer = '';
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(error);
    }
    this.pending.clear();
    this.process.close();
    this.emit('disconnected', error);
  }
}
