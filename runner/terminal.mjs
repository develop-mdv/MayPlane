import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, userInfo } from 'node:os';
import { delimiter, join } from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';
import { withoutPanelSecrets } from './config.mjs';
import { projectPath } from './machine-process.mjs';
import { connect } from './ssh.mjs';
import { assert, q, requestPath } from './security.mjs';

const terminalName = 'xterm-256color';
const supportsTerminal = (machine) =>
  !machine.transport || ['local', 'ssh'].includes(machine.transport);

function openLocalShell({ cols, rows, cwd }) {
  const { spawn } = createRequire(import.meta.url)('@lydell/node-pty');
  const home = homedir();
  const username = userInfo().username;
  const windows = process.platform === 'win32';
  const env = withoutPanelSecrets();
  delete env.HOST;
  delete env.PORT;
  delete env.NODE_ENV;
  const shell = windows
    ? join(env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh';
  if (!windows)
    env.PATH = [join(home, '.local', 'bin'), join(home, '.opencode', 'bin'), env.PATH || '/usr/bin:/bin'].join(delimiter);
  else Object.assign(env, { USERPROFILE: home, PATH: process.env.PATH || '' });
  return spawn(shell, windows ? ['-NoLogo'] : ['-i'], {
    cwd: cwd || home,
    env: { ...env, HOME: home, USER: username, LOGNAME: username, TERM: terminalName },
    name: terminalName,
    cols,
    rows,
  });
}

export function attachTerminals(
  server,
  {
    store,
    origins,
    openSsh = connect,
    openLocal = openLocalShell,
    now = Date.now,
    ticketTtl = 30000,
    idleMs = 30 * 60 * 1000,
    maxSessions = 8,
    authorizeOwner,
    ownerActive,
  },
) {
  const tickets = new Map();
  const sessions = new Set();
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 16384,
    perMessageDeflate: false,
    handleProtocols: () => 'mayplane-terminal',
  });
  const prune = () => {
    for (const [key, value] of tickets)
      if (value.expiresAt <= now()) tickets.delete(key);
    if (ownerActive)
      for (const session of sessions)
        if (!ownerActive(session.ownerId))
          session.close('Сессия MayPlane завершена.');
  };
  function issue(serverId, origin, owner = null, cwd) {
    prune();
    assert(
      origin && origins.includes(origin),
      'Откройте консоль из разрешённой веб-панели',
      403,
    );
    const target = store.get('servers', serverId);
    assert(target, 'Сервер не найден', 404);
    assert(supportsTerminal(target), 'Для этой машины консоль недоступна', 409);
    assert(
      tickets.size < 32 && sessions.size < maxSessions,
      'Слишком много сеансов консоли. Закройте лишние вкладки.',
      429,
    );
    const ticket = randomBytes(32).toString('base64url');
    assert(!authorizeOwner || owner?.id, 'Войдите в MayPlane', 401);
    tickets.set(ticket, {
      serverId,
      cwd: cwd ? projectPath(cwd, target.transport === 'local' ? process.platform : 'linux') : undefined,
      origin,
      ownerId: owner?.id,
      ownerExpires: owner?.expiresAt,
      expiresAt: now() + ticketTtl,
    });
    return { ticket, expiresIn: ticketTtl / 1000 };
  }
  const upgrade = (req, socket, head) => {
    if (socket.destroyed) return;
    const path = requestPath(req.url);
    if (!path) return;
    const match = path.match(/^\/api\/servers\/([a-f0-9-]+)\/terminal$/);
    const reject = (status) => {
      socket.end(
        `HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
      );
    };
    if (!match) return;
    let owner;
    if (authorizeOwner) {
      try {
        owner = authorizeOwner(req);
      } catch {
        return reject('401 Unauthorized');
      }
    }
    const protocols = String(req.headers['sec-websocket-protocol'] || '')
      .split(',')
      .map((v) => v.trim());
    const credential =
      protocols.length === 2 && protocols[0] === 'mayplane-terminal'
        ? protocols[1]
        : '';
    const entry = tickets.get(credential);
    if (
      !entry ||
      (authorizeOwner && entry.ownerId !== owner?.id) ||
      entry.expiresAt <= now() ||
      entry.serverId !== match[1] ||
      entry.origin !== req.headers.origin ||
      !origins.includes(req.headers.origin)
    )
      return reject('403 Forbidden');
    if (sessions.size >= maxSessions) return reject('429 Too Many Requests');
    const target = store.get('servers', entry.serverId);
    if (!target) return reject('404 Not Found');
    if (!supportsTerminal(target)) return reject('409 Conflict');
    tickets.delete(credential);
    wss.handleUpgrade(req, socket, head, (ws) => start(ws, target, entry));
  };
  function start(ws, target, ticket) {
    const local = target.transport === 'local';
    let client,
      channel,
      ended = false,
      lastInput = now(),
      alive = true,
      ptyStarted = false;
    const session = {
      serverId: target.id,
      ownerId: ticket.ownerId,
      close: (reason = 'Исполнитель остановлен') => close(1001, reason),
    };
    sessions.add(session);
    const ownerTimer = ticket.ownerExpires
      ? setTimeout(
          () => session.close('Сессия MayPlane истекла. Войдите снова.'),
          Math.max(0, ticket.ownerExpires - now()),
        )
      : null;
    ws.once('close', () => clearTimeout(ownerTimer));
    const control = (type, extra = {}) => {
      if (ws.readyState === WebSocket.OPEN)
        ws.send(JSON.stringify({ type, ...extra }));
    };
    const cleanup = () => {
      if (ended) return;
      ended = true;
      clearInterval(timer);
      clearTimeout(deadline);
      channel?.destroy();
      client?.destroy();
      sessions.delete(session);
    };
    const close = (code = 1000, reason = 'Сеанс завершён') => {
      cleanup();
      if (ws.readyState === WebSocket.OPEN) ws.close(code, reason);
    };
    const fail = (message) => {
      control('error', { message });
      close(1011, 'Ошибка консоли');
    };
    const output = (data) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (ws.bufferedAmount > 1024 * 1024)
        return fail('Вывод не успевает передаваться. Подключитесь повторно.');
      ws.send(data, { binary: true });
    };
    const finish = (code) => {
      control('exit', { code: code ?? null });
      close();
    };
    function input(data) {
      try {
        if (channel && !channel.write(data))
          fail('Слишком быстрый ввод. Подключитесь повторно.');
      } catch {
        fail('Не удалось передать ввод в консоль.');
      }
    }
    function startLocal({ cols, rows }) {
      try {
        const pty = openLocal({ cols, rows, ...(ticket.cwd && { cwd: ticket.cwd }) });
        let exited = false;
        const data = pty.onData(output);
        const exit = pty.onExit(({ exitCode }) => {
          exited = true;
          finish(exitCode);
        });
        channel = {
          write(bytes) {
            pty.write(bytes.toString());
            return true;
          },
          setWindow(rows, cols) { pty.resize(cols, rows); },
          destroy() {
            data.dispose();
            exit.dispose();
            // ConPTY releases its worker on kill, including after shell exit.
            if (!exited || process.platform === 'win32') {
              try { pty.kill(); } catch {}
            }
          },
        };
        control('ready');
      } catch {
        fail(ticket.cwd
          ? 'Не удалось открыть оболочку в рабочей папке чата. Проверьте путь и права доступа.'
          : 'Не удалось открыть оболочку на хосте панели.');
      }
    }
    function startSsh({ cols, rows }) {
      const pty = { term: terminalName, cols, rows };
      const opened = (err, stream) => {
        if (ended) {
          stream?.destroy();
          return;
        }
        if (err) {
          fail('Не удалось открыть оболочку на сервере.');
          return;
        }
        channel = stream;
        channel.on('data', output);
        channel.stderr.on('data', output);
        channel.on('error', () => fail('SSH-канал прерван.'));
        channel.on('close', finish);
        control('ready');
      };
      if (ticket.cwd) {
        const command = 'cd ' + q(ticket.cwd) + ' && exec "${SHELL:-/bin/sh}" -i';
        client.exec('sh -c ' + q(command), { pty }, opened);
      } else {
        client.shell(pty, opened);
      }
    }
    const timer = setInterval(
      () => {
        if (!alive) {
          cleanup();
          ws.terminate();
          return;
        }
        if (now() - lastInput > idleMs) {
          control('error', {
            message: 'Сеанс закрыт после 30 минут без ввода.',
          });
          close();
          return;
        }
        alive = false;
        if (ws.readyState === WebSocket.OPEN) ws.ping();
      },
      Math.min(15000, idleMs),
    );
    timer.unref();
    const deadline = setTimeout(
      () => {
        control('error', {
          message: 'Достигнут предел сеанса — 6 часов. Подключитесь снова.',
        });
        close();
      },
      6 * 60 * 60 * 1000,
    );
    deadline.unref();
    ws.on('pong', () => {
      alive = true;
    });
    ws.on('close', cleanup);
    ws.on('error', cleanup);
    ws.on('message', (bytes, binary) => {
      if (ended) return;
      lastInput = now();
      if (binary) {
        input(bytes);
        return;
      }
      let message;
      try {
        message = JSON.parse(bytes.toString());
      } catch {
        close(1008, 'Некорректное сообщение');
        return;
      }
      if (!message || typeof message !== 'object') {
        close(1008, 'Некорректное сообщение');
        return;
      }
      if (message.type === 'input' && typeof message.data === 'string') {
        input(message.data);
      } else if (
        message.type === 'resize' &&
        Number.isInteger(message.cols) &&
        Number.isInteger(message.rows) &&
        message.cols >= 2 &&
        message.cols <= 500 &&
        message.rows >= 2 &&
        message.rows <= 200
      ) {
        if (channel) {
          try {
            channel.setWindow(message.rows, message.cols, 0, 0);
          } catch {
            fail('Не удалось изменить размер консоли.');
          }
        } else if (local && !ptyStarted) {
          ptyStarted = true;
          startLocal(message);
        } else if (client && !ptyStarted) {
          ptyStarted = true;
          startSsh(message);
        }
      } else close(1008, 'Некорректное сообщение');
    });
    if (local) {
      control('connected');
      return;
    }
    void openSsh(target)
      .then((connection) => {
        if (ended) {
          connection.destroy();
          return;
        }
        client = connection;
        client.on('error', () => fail('SSH-соединение прервано.'));
        client.on('close', () => finish(null));
        control('connected');
      })
      .catch(() =>
        fail(
          'Не удалось подключиться по SSH. Проверьте доступы и ключ сервера.',
        ),
      );
  }
  server.on('upgrade', upgrade);
  const janitor = setInterval(prune, 30000);
  janitor.unref();
  let disposed = false;
  function close() {
    if (disposed) return;
    disposed = true;
    clearInterval(janitor);
    tickets.clear();
    for (const session of sessions) session.close();
    server.off('upgrade', upgrade);
    wss.close();
  }
  server.on('close', close);
  function invalidate(serverId) {
    for (const [key, ticket] of tickets)
      if (ticket.serverId === serverId) tickets.delete(key);
    for (const session of sessions)
      if (session.serverId === serverId)
        session.close('Подключение изменилось. Откройте консоль снова.');
  }
  return {
    issue,
    close,
    invalidate,
    revokeOwner(id) {
      for (const [key, ticket] of tickets)
        if (!id || ticket.ownerId === id) tickets.delete(key);
      for (const session of sessions)
        if (!id || session.ownerId === id)
          session.close('Вход в MayPlane завершён.');
    },
  };
}
