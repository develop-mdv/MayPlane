import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { assert, equal } from './security.mjs';

const scopes = ['mcp', 'offline_access'];
const grantTypes = ['authorization_code', 'refresh_token'];
const resourcePath = '/.well-known/oauth-protected-resource/mcp';
const issuerPath = '/.well-known/oauth-authorization-server';
const minute = 60_000;
const hour = 60 * minute;
const maxBody = 16_384;
const registrationLifetime = 30 * 24 * hour;
const maxRegistrations = 256;
const registrationsPerMinute = 16;
const digest = (value) =>
  createHash('sha256').update(value).digest('base64url');
const secret = (prefix) => prefix + randomBytes(32).toString('base64url');
const noControls = (value) => !/[\p{Cc}\p{Cf}]/u.test(value);

class OAuthError extends Error {
  constructor(error, status = 400) {
    super(error);
    this.status = status;
  }
}
function check(condition, error = 'invalid_request', status) {
  if (!condition) throw new OAuthError(error, status);
}
function paramsOf(query) {
  const parsed = Object.create(null);
  for (const [key, value] of query) {
    check(!Object.hasOwn(parsed, key));
    parsed[key] = value;
  }
  return parsed;
}
async function bodyOf(req, type) {
  check(
    req.headers['content-type']?.split(';')[0].trim().toLowerCase() === type,
    'invalid_request',
    415,
  );
  check(
    !(Number(req.headers['content-length']) > maxBody),
    'invalid_request',
    413,
  );
  const buffers = [];
  let size = 0;
  for await (const part of req.iterator?.({ destroyOnReturn: false }) ?? req) {
    size += Buffer.byteLength(part);
    check(size <= maxBody, 'invalid_request', 413);
    buffers.push(Buffer.from(part));
  }
  return Buffer.concat(buffers, size).toString('utf8');
}
function validCallback(uri) {
  if (
    typeof uri !== 'string' ||
    uri.length > 2048 ||
    !noControls(uri) ||
    !/^https?:\/\/[^/?#@%]+(?:[/?]|$)/i.test(uri) ||
    /[\s#\\]/.test(uri)
  )
    return false;
  try {
    const url = new URL(uri);
    return (
      (url.protocol === 'https:' ||
        ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)) &&
      !url.username &&
      !url.password &&
      !Array.from(url.searchParams.keys()).some((key) =>
        /^(?:code|state|iss|error|token|access_token|refresh_token|id_token|client_secret|password|api_key)$/i.test(
          key,
        ),
      )
    );
  } catch {
    return false;
  }
}
// Compare the raw strings (including the path and query). Only native
// loopback redirect URIs may differ in their ephemeral port, per RFC 8252.
const loopback =
  /^http:\/\/(127\.0\.0\.1|\[::1\]|localhost)(?::\d+)?(?=\/|\?|$)/;
function matchesCallback(uris, uri) {
  if (!validCallback(uri)) return false;
  if (uris.includes(uri)) return true;
  return (
    loopback.test(uri) &&
    uris.some(
      (registered) =>
        registered.replace(loopback, '$1') === uri.replace(loopback, '$1'),
    )
  );
}
function sameScopes(scope, approved) {
  return (
    scope === undefined ||
    scope.split(' ').sort().join(' ') === approved.split(' ').sort().join(' ')
  );
}
function clientMetadata(input) {
  let meta;
  try {
    meta = JSON.parse(input);
  } catch {
    throw new OAuthError('invalid_client_metadata');
  }
  const name = meta?.client_name ?? 'MCP client';
  const uris = meta?.redirect_uris;
  const grants = meta?.grant_types ?? grantTypes;
  check(
    Array.isArray(uris) &&
      uris.length > 0 &&
      uris.length <= 8 &&
      uris.every(validCallback),
    'invalid_redirect_uri',
  );
  check(
    typeof name === 'string' &&
      name.trim() &&
      name.length <= 100 &&
      noControls(name) &&
      (meta.token_endpoint_auth_method === undefined ||
        meta.token_endpoint_auth_method === 'none') &&
      Array.isArray(grants) &&
      grants.includes('authorization_code') &&
      grants.every((g) => grantTypes.includes(g)) &&
      (meta.response_types === undefined ||
        (Array.isArray(meta.response_types) &&
          meta.response_types.length === 1 &&
          meta.response_types[0] === 'code')),
    'invalid_client_metadata',
  );
  return {
    client_id: randomUUID(),
    client_name: name.trim(),
    redirect_uris: uris,
    token_endpoint_auth_method: 'none',
    response_types: ['code'],
    grant_types: [...new Set(grants)],
    client_id_issued_at: Math.floor(Date.now() / 1000),
  };
}

// Public client identifiers carry no permissions. Clients such as ChatGPT
// may register once, then initiate the first login much later. Keep unused
// registrations in a bounded queue separate from confirmed clients. Consent
// and authorization codes remain short-lived and in memory only.
export function createMcpOAuth({ db, ownerVersion, panelUrl, active }) {
  db.exec(`CREATE TABLE IF NOT EXISTS mcp_oauth_registrations (
    id TEXT PRIMARY KEY, resource TEXT NOT NULL, metadata TEXT NOT NULL, created INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_mcp_oauth_registrations_created ON mcp_oauth_registrations(created);
    CREATE TABLE IF NOT EXISTS mcp_oauth_clients (
    id TEXT PRIMARY KEY, version INTEGER NOT NULL, resource TEXT NOT NULL, metadata TEXT NOT NULL,
    last_used INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS mcp_oauth_grants (
    id TEXT PRIMARY KEY, client_id TEXT NOT NULL, version INTEGER NOT NULL, resource TEXT NOT NULL,
    connection_id TEXT NOT NULL UNIQUE, redirect_uri TEXT NOT NULL,
    scope TEXT NOT NULL, access_hash TEXT NOT NULL UNIQUE,
    access_expiry INTEGER NOT NULL, refresh_hash TEXT UNIQUE, expiry INTEGER NOT NULL, rotations INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS mcp_oauth_spent (
    hash TEXT PRIMARY KEY, grant_id TEXT NOT NULL REFERENCES mcp_oauth_grants(id) ON DELETE CASCADE);
    CREATE INDEX IF NOT EXISTS idx_mcp_oauth_spent_grant ON mcp_oauth_spent(grant_id);`);
  const expireRegistrations = db.prepare(
    'DELETE FROM mcp_oauth_registrations WHERE created<=?',
  );
  expireRegistrations.run(Date.now() - registrationLifetime);
  const pending = new Map(),
    codes = new Map();
  function prune() {
    const now = Date.now();
    for (const map of [pending, codes])
      for (const [id, value] of map) if (value.expiry <= now) map.delete(id);
  }
  function version() {
    const value = ownerVersion();
    check(
      Number.isSafeInteger(value) && value > 0,
      'temporarily_unavailable',
      503,
    );
    return value;
  }
  function register(meta, resource) {
    version();
    const now = Date.now();
    // Bound public writes across all ingress paths, including relay restarts.
    // The total cap evicts only registrations never used to obtain a grant.
    db.exec('BEGIN IMMEDIATE');
    try {
      check(
        db
          .prepare(
            'SELECT count(*) AS n FROM mcp_oauth_registrations WHERE created>?',
          )
          .get(now - minute).n < registrationsPerMinute,
        'temporarily_unavailable',
        429,
      );
      expireRegistrations.run(now - registrationLifetime);
      db.prepare('INSERT INTO mcp_oauth_registrations VALUES(?,?,?,?)').run(
        meta.client_id,
        resource,
        JSON.stringify(meta),
        now,
      );
      db.prepare(`DELETE FROM mcp_oauth_registrations WHERE id IN (
          SELECT id FROM mcp_oauth_registrations ORDER BY created DESC, rowid DESC
          LIMIT -1 OFFSET ?)`).run(maxRegistrations);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return meta;
  }
  function authorize(params, resource) {
    prune();
    const v = version();
    check(params.response_type === 'code', 'unsupported_response_type');
    check(params.resource === resource, 'invalid_target');
    check(
      params.client_id &&
        params.code_challenge_method === 'S256' &&
        /^[\w-]{43}$/.test(params.code_challenge || '') &&
        (params.state?.length ?? 0) <= 2048,
    );
    const metadata = db
      .prepare(`
      SELECT metadata FROM mcp_oauth_clients WHERE id=? AND resource=?
      UNION ALL
      SELECT metadata FROM mcp_oauth_registrations WHERE id=? AND resource=? AND created>?
      LIMIT 1`)
      .get(
        params.client_id,
        resource,
        params.client_id,
        resource,
        Date.now() - registrationLifetime,
      );
    check(metadata, 'invalid_client');
    const registered = JSON.parse(metadata.metadata);
    const redirectUri =
      params.redirect_uri ??
      (registered.redirect_uris.length === 1
        ? registered.redirect_uris[0]
        : null);
    check(
      matchesCallback(registered.redirect_uris, redirectUri),
      'invalid_client',
    );
    const requested = (params.scope ?? 'mcp').split(' ');
    check(
      requested.includes('mcp') && requested.every((s) => scopes.includes(s)),
      'invalid_scope',
    );
    const offlineAccess = requested.includes('offline_access');
    check(
      !offlineAccess || registered.grant_types.includes('refresh_token'),
      'invalid_scope',
    );
    check(pending.size < 128, 'temporarily_unavailable', 429);
    const id = randomUUID();
    const consent = new URL('/#mcp-authorize=' + id, panelUrl());
    pending.set(id, {
      id,
      version: v,
      resource,
      client: registered,
      state: params.state,
      redirectUri,
      challenge: params.code_challenge,
      offlineAccess,
      scope: [...new Set(requested)].join(' '),
      expiry: Date.now() + 10 * minute,
    });
    return consent.href;
  }
  function request(id) {
    const row = pending.get(id);
    assert(
      row && row.expiry > Date.now() && row.version === ownerVersion(),
      'Запрос подключения закрыт или истёк. Начните подключение заново.',
      409,
    );
    return row;
  }
  function info(id) {
    const { client, redirectUri, resource, offlineAccess } = request(id);
    return {
      id,
      name: client.client_name,
      redirectUri: new URL(redirectUri).href,
      resource,
      offlineAccess,
    };
  }
  function decide({ id, connectionId, allow }) {
    const row = request(id);
    assert(typeof allow === 'boolean', 'Подтвердите или отклоните подключение');
    const callback = new URL(row.redirectUri);
    if (allow) {
      assert(
        typeof connectionId === 'string' &&
          connectionId &&
          active(connectionId),
        'Подключение больше недоступно',
        409,
      );
      prune();
      assert(codes.size < 128, 'Слишком много запросов подключения', 429);
      const code = secret('mpoc_');
      // Consent replaces the client's previous grant immediately, even
      // if the new callback is interrupted before the token exchange.
      revoke(connectionId);
      codes.set(digest(code), {
        ...row,
        connectionId,
        expiry: Date.now() + 2 * minute,
      });
      callback.searchParams.set('code', code);
    } else callback.searchParams.set('error', 'access_denied');
    pending.delete(id);
    if (row.state !== undefined) callback.searchParams.set('state', row.state);
    callback.searchParams.set('iss', row.resource.slice(0, -4));
    return { redirectUri: callback.href };
  }

  function response(access, refresh, scope, expiry) {
    return {
      access_token: access,
      token_type: 'Bearer',
      scope,
      expires_in: Math.max(1, Math.ceil((expiry - Date.now()) / 1000)),
      ...(refresh ? { refresh_token: refresh } : {}),
    };
  }
  function exchange(params, resource) {
    const v = version(),
      now = Date.now();
    const key = digest(params.code || '');
    const row = codes.get(key);
    check(
      row &&
        row.expiry > now &&
        row.version === v &&
        row.resource === resource &&
        row.client.client_id === params.client_id &&
        (params.redirect_uri === undefined ||
          row.redirectUri === params.redirect_uri) &&
        /^[a-zA-Z0-9._~-]{43,128}$/.test(params.code_verifier || '') &&
        equal(digest(params.code_verifier), row.challenge) &&
        active(row.connectionId),
      'invalid_grant',
    );
    check(sameScopes(params.scope, row.scope), 'invalid_scope');
    if (row.grantId) {
      db.prepare('DELETE FROM mcp_oauth_grants WHERE id=?').run(row.grantId);
      throw new OAuthError('invalid_grant');
    }
    const grantId = randomUUID();
    const access = secret('mpoa_');
    const refresh = row.offlineAccess ? secret('mpor_') : null;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(
        'DELETE FROM mcp_oauth_grants WHERE expiry<=? OR version!=?',
      ).run(now, v);
      check(
        db.prepare('SELECT count(*) AS n FROM mcp_oauth_grants').get().n <
          512 &&
          db
            .prepare('SELECT count(*) AS n FROM mcp_oauth_clients WHERE id!=?')
            .get(params.client_id).n < 512,
        'temporarily_unavailable',
        429,
      );
      db.prepare(`INSERT INTO mcp_oauth_clients VALUES(?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET version=excluded.version, last_used=excluded.last_used`).run(
        params.client_id,
        v,
        resource,
        JSON.stringify(row.client),
        now,
      );
      db.prepare('DELETE FROM mcp_oauth_registrations WHERE id=?').run(
        params.client_id,
      );
      db.prepare(
        'INSERT INTO mcp_oauth_grants VALUES(?,?,?,?,?,?,?,?,?,?,?,0)',
      ).run(
        grantId,
        params.client_id,
        v,
        resource,
        row.connectionId,
        new URL(row.redirectUri).href,
        row.scope,
        digest(access),
        now + hour,
        refresh && digest(refresh),
        now + (refresh ? 30 * 24 * hour : hour),
      );
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    // Keep only the existing hash lookup until the code expires. Reuse
    // with the same verifier can then invalidate its token family.
    row.grantId = grantId;
    return response(access, refresh, row.scope, now + hour);
  }
  function rotate(params, resource) {
    const now = Date.now(),
      v = version();
    check(/^mpor_[\w-]{43}$/.test(params.refresh_token || ''), 'invalid_grant');
    const hash = digest(params.refresh_token);
    const grant = db
      .prepare('SELECT * FROM mcp_oauth_grants WHERE refresh_hash=?')
      .get(hash);
    if (!grant) {
      // Reusing a rotated refresh token revokes this family, including its access token.
      db.prepare(`DELETE FROM mcp_oauth_grants WHERE id=(SELECT grant_id FROM mcp_oauth_spent WHERE hash=?)
        AND resource=? AND client_id=?`).run(hash, resource, params.client_id);
      throw new OAuthError('invalid_grant');
    }
    check(
      grant.client_id === params.client_id &&
        grant.version === v &&
        grant.expiry > now &&
        grant.resource === resource &&
        grant.rotations < 4096 &&
        active(grant.connection_id),
      'invalid_grant',
    );
    check(sameScopes(params.scope, grant.scope), 'invalid_scope');
    const access = secret('mpoa_'),
      refresh = secret('mpor_');
    const expiry = Math.min(now + hour, grant.expiry);
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = db
        .prepare(`UPDATE mcp_oauth_grants SET access_hash=?, access_expiry=?,
        refresh_hash=?, rotations=rotations+1 WHERE id=? AND refresh_hash=?`)
        .run(digest(access), expiry, digest(refresh), grant.id, hash);
      check(result.changes === 1, 'invalid_grant');
      db.prepare('INSERT INTO mcp_oauth_spent VALUES(?,?)').run(hash, grant.id);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return response(access, refresh, grant.scope, expiry);
  }
  function authenticate(token, baseUrl) {
    if (typeof token !== 'string' || !/^mpoa_[\w-]{43}$/.test(token))
      return null;
    const grant = db
      .prepare(`SELECT connection_id, version FROM mcp_oauth_grants
      WHERE access_hash=? AND resource=? AND access_expiry>?`)
      .get(digest(token), baseUrl + '/mcp', Date.now());
    return grant &&
      grant.version === ownerVersion() &&
      active(grant.connection_id)
      ? grant.connection_id
      : null;
  }
  function revoke(connectionId) {
    db.prepare('DELETE FROM mcp_oauth_grants WHERE connection_id=?').run(
      connectionId,
    );
    for (const [hash, code] of codes)
      if (code.connectionId === connectionId) codes.delete(hash);
  }
  function clientsByConnection() {
    const records = db
      .prepare(`SELECT g.connection_id, g.redirect_uri, g.resource, g.scope, c.metadata
      FROM mcp_oauth_grants g JOIN mcp_oauth_clients c ON g.client_id=c.id
      WHERE g.expiry>? AND g.version=?`)
      .all(Date.now(), ownerVersion());
    const clients = new Map();
    for (const grant of records) {
      if (!active(grant.connection_id)) continue;
      clients.set(grant.connection_id, {
        name: JSON.parse(grant.metadata).client_name,
        redirectUri: grant.redirect_uri,
        resource: grant.resource,
        offlineAccess: grant.scope.split(' ').includes('offline_access'),
      });
    }
    return clients;
  }
  async function handle(req, res, baseUrl) {
    const resource = baseUrl + '/mcp';
    const send = (status, data, headers = {}) => {
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        Pragma: 'no-cache',
        'Referrer-Policy': 'no-referrer',
        ...headers,
      });
      res.end(data ? JSON.stringify(data) : '');
    };
    try {
      check(
        req.url?.startsWith('/') &&
          !req.url.startsWith('//') &&
          req.url.length <= maxBody,
      );
      const url = new URL(req.url, 'http://localhost');
      const path = url.pathname;
      check(
        [
          resourcePath,
          issuerPath,
          '/oauth/authorize',
          '/oauth/register',
          '/oauth/token',
        ].includes(path),
        'not_found',
        404,
      );
      const method = ['/oauth/register', '/oauth/token'].includes(path)
        ? 'POST'
        : 'GET';
      if (req.method !== method)
        return send(405, { error: 'invalid_request' }, { Allow: method });
      if (path === resourcePath)
        return send(200, {
          resource,
          authorization_servers: [baseUrl],
          scopes_supported: ['mcp'],
          bearer_methods_supported: ['header'],
          resource_name: 'MayPlane',
        });
      if (path === issuerPath)
        return send(200, {
          issuer: baseUrl,
          authorization_endpoint: baseUrl + '/oauth/authorize',
          token_endpoint: baseUrl + '/oauth/token',
          registration_endpoint: baseUrl + '/oauth/register',
          scopes_supported: scopes,
          grant_types_supported: grantTypes,
          response_types_supported: ['code'],
          token_endpoint_auth_methods_supported: ['none'],
          code_challenge_methods_supported: ['S256'],
          authorization_response_iss_parameter_supported: true,
        });
      if (path === '/oauth/authorize')
        return send(302, null, {
          Location: authorize(paramsOf(url.searchParams), resource),
        });
      check(!url.search);
      if (path === '/oauth/register')
        return send(
          201,
          register(
            clientMetadata(await bodyOf(req, 'application/json')),
            resource,
          ),
        );
      const form = await bodyOf(req, 'application/x-www-form-urlencoded');
      const params = paramsOf(new URLSearchParams(form));
      check(
        params.client_id && !req.headers.authorization && !params.client_secret,
        'invalid_client',
      );
      check(params.resource === resource, 'invalid_target');
      check(grantTypes.includes(params.grant_type), 'unsupported_grant_type');
      return send(
        200,
        params.grant_type === 'authorization_code'
          ? exchange(params, resource)
          : rotate(params, resource),
      );
    } catch (error) {
      if (error instanceof OAuthError)
        return send(
          error.status,
          { error: error.message },
          error.status === 429 ? { 'Retry-After': '60' } : {},
        );
      return send(500, { error: 'server_error' });
    }
  }
  return { handle, info, decide, authenticate, revoke, clientsByConnection };
}
