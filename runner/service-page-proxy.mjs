import { randomBytes, createHash } from 'node:crypto';
import { Agent, request } from 'node:http';
import { pipeline } from 'node:stream';
import { connect } from './ssh.mjs';
import { assert } from './security.mjs';
import { findService } from './service-model.mjs';
import { normalizeServicePage } from './service-page.mjs';
import { loopback } from './owner-auth.mjs';

const launchPath = '/.mayplane/open';
const cookieName = '__Host-mayplane_page';
const opaque = /^[\w-]{43}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const privateCookies = new Set([
  cookieName,
  '__Host-mayplane_session',
  'mayplane_session',
]);
const hopHeaders = [
  'connection',
  'upgrade',
  'transfer-encoding',
  'trailer',
  'te',
  'keep-alive',
  'proxy-connection',
  'proxy-authorization',
  'proxy-authenticate',
];
const failure = (message, status = 502) =>
  Object.assign(new Error(message), { status });
const newToken = () => randomBytes(32).toString('base64url');

function headersWithoutHop(headers) {
  const clean = { ...headers };
  for (const name of [
    ...hopHeaders,
    ...String(headers.connection || '')
      .toLowerCase()
      .split(',')
      .map((part) => part.trim()),
  ])
    delete clean[name];
  return clean;
}

function pageAgent(target, signal, connectSsh) {
  const agent = new Agent({ keepAlive: false });
  let client;
  const destroyAgent = agent.destroy.bind(agent);
  agent.destroy = () => {
    destroyAgent();
    client?.destroy();
  };
  agent.createConnection = (_options, done) => {
    void (async () => {
      try {
        client = await connectSsh(target.machine, { signal });
        signal.throwIfAborted();
      } catch {
        client?.destroy();
        return done(
          failure(
            'Не удалось подключиться по SSH. Проверьте доступ и отпечаток ключа.',
          ),
        );
      }
      let connecting = true;
      const finish = (error, stream) => {
        if (!connecting) {
          stream?.destroy();
          return;
        }
        connecting = false;
        signal.removeEventListener('abort', abort);
        client.off('close', disconnected);
        if (error) client.destroy();
        done(error, stream);
      };
      const abort = () =>
        finish(failure('Истекло время ожидания приватного порта по SSH.'));
      const disconnected = () =>
        finish(failure('SSH-соединение закрылось до открытия порта.'));
      const cannotForward = () =>
        failure(
          'Не удалось открыть порт на 127.0.0.1. Проверьте порт и разрешение SSH-перенаправления.',
        );
      signal.addEventListener('abort', abort, { once: true });
      client.once('close', disconnected);
      try {
        client.forwardOut(
          '127.0.0.1',
          0,
          '127.0.0.1',
          target.page.port,
          (error, stream) => finish(error ? cannotForward() : null, stream),
        );
      } catch {
        finish(cannotForward());
      }
    })();
  };
  return agent;
}

export function createServicePageProxy({
  store,
  auth,
  origins,
  domain,
  trustProxy,
  connectSsh = connect,
}) {
  const tickets = new Map(),
    sessions = new Map();
  let closed = false;
  function closeSession(key, entry) {
    sessions.delete(key);
    clearTimeout(entry.timeout);
    for (const response of entry.responses) response.destroy();
  }

  function prune() {
    const now = Date.now();
    for (const [key, entry] of tickets)
      if (entry.expires <= now) tickets.delete(key);
    for (const [key, entry] of sessions)
      if (entry.expires <= now) closeSession(key, entry);
  }

  function saved(id) {
    assert(uuid.test(id), 'Сервис не найден', 404);
    const service = findService(store, id);
    assert(service, 'Сервис не найден', 404);
    const machine = store.get('servers', service.machineId);
    assert(machine, 'Машина сервиса не найдена', 404);
    const page = normalizeServicePage(service.page, machine);
    assert(page?.type === 'ssh', 'Приватная страница не настроена', 404);
    const binding = createHash('sha256')
      .update(
        JSON.stringify([
          machine.id,
          machine.host,
          machine.port,
          machine.username,
          machine.fingerprint,
          page.port,
          page.path,
          service.pageRevision,
        ]),
      )
      .digest('hex')
      .slice(0, 20);
    const host = `${id}-${binding}.${domain}`;
    return { machine, page, host, origin: 'https://' + host };
  }

  function requireDomain() {
    assert(!closed, 'MayPlane завершает работу', 503);
    assert(
      domain && auth && trustProxy,
      'Настройте HTTPS-домен приватных страниц MayPlane.',
      503,
    );
  }

  function launch(id, owner) {
    requireDomain();
    const target = saved(id);
    prune();
    assert(
      tickets.size < 256 && sessions.size < 1024,
      'Слишком много открытий. Повторите позже.',
      429,
    );
    const token = newToken();
    tickets.set(token, {
      host: target.host,
      owner: owner.id,
      expires: Date.now() + 30000,
      ownerExpiry: owner.expiresAt,
    });
    return { url: target.origin + launchPath, token };
  }

  function revoke(id) {
    for (const [key, entry] of tickets)
      if (!id || id === entry.owner) tickets.delete(key);
    for (const [key, entry] of sessions)
      if (!id || id === entry.owner) closeSession(key, entry);
  }

  async function check(id) {
    assert(!closed, 'MayPlane завершает работу', 503);
    const target = saved(id);
    const signal = AbortSignal.timeout(18000);
    const agent = pageAgent(target, signal, connectSsh);
    try {
      return await new Promise((resolve, reject) => {
        const upstream = request(
          {
            host: '127.0.0.1',
            port: target.page.port,
            path: target.page.path,
            agent,
            signal,
          },
          (response) => {
            response.destroy();
            resolve({
              status: response.statusCode,
              available: !!(domain && trustProxy),
            });
          },
        );
        upstream.once('error', (error) =>
          reject(
            error.status
              ? error
              : failure(
                  'HTTP-интерфейс не ответил. Проверьте порт и начальный путь.',
                ),
          ),
        );
        upstream.end();
      });
    } finally {
      agent.destroy();
    }
  }

  async function redeem(req, res, target) {
    assert(
      req.method === 'POST' && origins.includes(req.headers.origin),
      'Откройте страницу из карточки MayPlane',
      403,
    );
    assert(
      /^application\/x-www-form-urlencoded(?:;|$)/i.test(
        req.headers['content-type'] || '',
      ),
      'Некорректный запрос',
      415,
    );
    let body = '';
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      body += chunk.toString();
      assert(body.length <= 256, 'Некорректный запрос', 400);
    }
    const token = new URLSearchParams(body).get('ticket');
    const entry = tickets.get(token);
    assert(
      entry?.host === target.host &&
        entry.expires > Date.now() &&
        auth.active(entry.owner),
      'Ссылка истекла. Откройте страницу снова из карточки MayPlane.',
      401,
    );
    tickets.delete(token);
    const key = newToken();
    const remaining = Math.max(0, entry.ownerExpiry - Date.now());
    const session = {
      owner: entry.owner,
      host: entry.host,
      expires: entry.ownerExpiry,
      responses: new Set(),
    };
    session.timeout = setTimeout(() => closeSession(key, session), remaining);
    session.timeout.unref();
    sessions.set(key, session);
    const age = Math.max(0, Math.floor(remaining / 1000));
    const nonce = newToken();
    const path = JSON.stringify(target.page.path).replaceAll('<', '\\u003c');
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Set-Cookie': `${cookieName}=${key}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${age}`,
      'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; frame-ancestors 'none'`,
    });
    res.end(
      `<!doctype html><meta charset="utf-8"><script nonce="${nonce}">location.replace(${path})</script>`,
    );
  }

  function proxy(req, res, target) {
    const controller = new AbortController();
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(18000),
    ]);
    const agent = pageAgent(target, signal, connectSsh);
    const localOrigin = new URL('http://127.0.0.1:' + target.page.port).origin;
    const headers = headersWithoutHop(req.headers);
    for (const name of Object.keys(headers))
      if (
        name.startsWith('x-mayplane-') ||
        name.startsWith('x-forwarded-') ||
        ['forwarded', 'referer', 'origin', 'host', 'expect'].includes(name)
      )
        delete headers[name];
    const cookies = String(headers.cookie || '')
      .split(';')
      .map((part) => part.trim())
      .filter((part) => part && !privateCookies.has(part.split('=')[0].trim()));
    delete headers.cookie;
    if (cookies.length) headers.cookie = cookies.join('; ');
    if (req.headers.origin === target.origin) headers.origin = localOrigin;
    const upstream = request(
      {
        host: '127.0.0.1',
        port: target.page.port,
        method: req.method,
        path: req.url,
        headers,
        agent,
      },
      (response) => {
        clearTimeout(responseTimeout);
        try {
          const outgoing = headersWithoutHop(response.headers);
          for (const name of [
            'alt-svc',
            'clear-site-data',
            'refresh',
            'server',
            'x-powered-by',
          ])
            delete outgoing[name];
          if (outgoing['set-cookie']) {
            outgoing['set-cookie'] = outgoing['set-cookie']
              .filter((line) => !privateCookies.has(line.split('=')[0].trim()))
              .map((line) => line.replace(/;\s*Domain=[^;]*/gi, ''));
          }
          if (outgoing.location) {
            const location = new URL(outgoing.location, localOrigin + req.url);
            if (
              location.origin === localOrigin ||
              (location.hostname === 'localhost' &&
                location.protocol === 'http:' &&
                Number(location.port || 80) === target.page.port)
            )
              outgoing.location =
                target.origin +
                location.pathname +
                location.search +
                location.hash;
            else
              assert(
                ['http:', 'https:'].includes(location.protocol),
                'Недопустимый адрес перенаправления',
                502,
              );
          }
          res.writeHead(response.statusCode, {
            ...outgoing,
            'Cache-Control': 'no-store',
            'Referrer-Policy': 'same-origin',
            'Cross-Origin-Opener-Policy': 'same-origin',
            'X-Frame-Options': 'DENY',
            'Content-Security-Policy': [
              outgoing['content-security-policy'],
              "frame-ancestors 'none'",
            ]
              .filter(Boolean)
              .join(', '),
          });
          pipeline(response, res, () => agent.destroy());
        } catch {
          response.destroy();
          upstream.destroy(
            failure('Некорректный ответ приватного приложения.'),
          );
        }
      },
    );
    const responseTimeout = setTimeout(() => {
      controller.abort();
      upstream.destroy(failure('Истекло время ожидания ответа приложения.'));
    }, 30000);
    responseTimeout.unref();
    upstream.once('error', (error) => {
      agent.destroy();
      if (res.destroyed) return;
      if (res.headersSent) return res.destroy();
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(
        error.status
          ? error.message
          : 'Не удалось получить ответ от приватного приложения.',
      );
    });
    res.once('close', () => {
      clearTimeout(responseTimeout);
      controller.abort();
      agent.destroy();
    });
    req.pipe(upstream);
  }

  const isHost = (req) =>
    !!domain &&
    String(req.headers.host || '')
      .toLowerCase()
      .replace(/:\d+$/, '')
      .replace(/\.$/, '')
      .endsWith('.' + domain);

  async function handle(req, res) {
    if (!isHost(req)) return false;
    const host = req.headers.host;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('X-Frame-Options', 'DENY');
    try {
      requireDomain();
      assert(
        loopback(req.socket.remoteAddress) &&
          req.headers['x-forwarded-proto'] === 'https',
        'Для приватной страницы требуется HTTPS',
        403,
      );
      assert(
        req.url?.startsWith('/') &&
          !req.url.startsWith('//') &&
          !req.url.includes('\\'),
        'Некорректный адрес',
        400,
      );
      assert(
        /^[a-f0-9-]{36}-[a-f0-9]{20}\./.test(host),
        'Страница не найдена',
        404,
      );
      const target = saved(host.slice(0, 36));
      assert(host === target.host, 'Страница не найдена', 404);
      const path = new URL(req.url, target.origin).pathname;
      if (path === launchPath) {
        await redeem(req, res, target);
        return true;
      }
      const values = String(req.headers.cookie || '')
        .split(';')
        .map((part) => part.trim())
        .filter((part) => part.startsWith(cookieName + '='));
      const key =
        values.length === 1 ? values[0].slice(cookieName.length + 1) : '';
      const entry = opaque.test(key) && sessions.get(key);
      assert(
        entry?.host === host &&
          entry.expires > Date.now() &&
          auth.active(entry.owner),
        'Откройте страницу из карточки MayPlane',
        401,
      );
      assert(
        (!req.headers.origin || req.headers.origin === target.origin) &&
          (!req.headers['sec-fetch-site'] ||
            ['same-origin', 'none'].includes(req.headers['sec-fetch-site'])),
        'Недопустимый источник запроса',
        403,
      );
      assert(
        !['CONNECT', 'TRACE'].includes(req.method),
        'Метод не поддерживается',
        405,
      );
      assert(
        req.headers['sec-fetch-dest'] !== 'serviceworker' &&
          req.headers['service-worker'] !== 'script',
        'Эта страница не регистрирует service worker',
        403,
      );
      proxy(req, res, target);
      entry.responses.add(res);
      res.once('close', () => entry.responses.delete(res));
    } catch (error) {
      res.writeHead(error.status || 500, {
        'Content-Type': 'text/plain; charset=utf-8',
      });
      res.end(error.status ? error.message : 'Не удалось открыть страницу.');
    }
    return true;
  }
  return {
    handle,
    launch,
    check,
    revoke,
    close() {
      closed = true;
      revoke();
    },
  };
}
