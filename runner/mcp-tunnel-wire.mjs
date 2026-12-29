import { createHash } from 'node:crypto';
import { validateHeaderValue } from 'node:http';

export const requestLimit = 128 * 1024;
export const responseLimit = 1024 * 1024;
export const maxInflight = 12;
export const requestTimeout = 45000;
export const connectPath = '/.mayplane/mcp-tunnel/v1';
export const digest = (secret) =>
  createHash('sha256').update(secret).digest('hex');
export const instanceId = (hash) =>
  digest('mayplane-mcp-v1:' + hash).slice(0, 32);
export const keyPattern = /^[a-f0-9]{64}$/;

// HTTP is reserved for loopback development. Production TLS terminates at the
// operator's reverse proxy, on a dedicated origin separate from the panel.
export function safeUrl(url) {
  return (
    !url.username &&
    !url.password &&
    (url.protocol === 'https:' ||
      (url.protocol === 'http:' &&
        ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
  );
}

export function relayOrigin(value) {
  if (typeof value !== 'string' || !URL.canParse(value)) return '';
  const url = new URL(value);
  return url.origin === value && safeUrl(url) ? value : '';
}

const resource = '/.well-known/oauth-protected-resource';
const issuer = '/.well-known/oauth-authorization-server';
// A public relay constructs these documents itself. A tenant must never be
// able to substitute another issuer, token endpoint or registration URL.
export function oauthDiscovery(path, baseUrl) {
  if (path === resource + '/mcp')
    return {
      resource: baseUrl + '/mcp',
      authorization_servers: [baseUrl],
      scopes_supported: ['mcp'],
      bearer_methods_supported: ['header'],
      resource_name: 'MayPlane',
    };
  if (path === issuer)
    return {
      issuer: baseUrl,
      authorization_endpoint: baseUrl + '/oauth/authorize',
      token_endpoint: baseUrl + '/oauth/token',
      registration_endpoint: baseUrl + '/oauth/register',
      scopes_supported: ['mcp', 'offline_access'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      response_types_supported: ['code'],
      token_endpoint_auth_methods_supported: ['none'],
      code_challenge_methods_supported: ['S256'],
      authorization_response_iss_parameter_supported: true,
    };
}

const routes = new Set([
  'GET /mcp',
  'POST /mcp',
  'GET ' + resource + '/mcp',
  'GET ' + issuer,
  'POST /oauth/register',
  'POST /oauth/token',
]);

// Match the raw request target on both ends. Never URL-resolve a target
// supplied by a peer or pass it to the panel's HTTP router.
export function allowedRoute(method, url) {
  return (
    typeof method === 'string' &&
    typeof url === 'string' &&
    url.length <= 8192 &&
    (routes.has(method + ' ' + url) ||
      (method === 'GET' && /^\/oauth\/authorize(?:\?[^#\s]*)?$/.test(url)))
  );
}

export function publicRoute(method, target) {
  const match =
    /^\/(?:\.well-known\/(oauth-protected-resource|oauth-authorization-server)\/)?([a-f0-9]{32})(\/.*|)$/.exec(
      target,
    );
  if (!match) return;
  const [, discovery, id, suffix] = match;
  const url = discovery ? '/.well-known/' + discovery + suffix : suffix;
  if (allowedRoute(method, url)) return { id, url };
}

const forwarded = [
  'accept',
  'authorization',
  'content-type',
  'mcp-method',
  'mcp-name',
  'mcp-protocol-version',
  'mcp-session-id',
  'origin',
];

export function requestHeaders(source) {
  const headers = {};
  for (const name of forwarded) {
    if (!Object.hasOwn(source, name)) continue;
    const value = source[name];
    if (typeof value !== 'string') throw new Error('Invalid header');
    validateHeaderValue(name, value);
    headers[name] = value;
  }
  return headers;
}

export function responseHeaders(source, status, url) {
  const headers = {};
  for (const [key, value] of Object.entries(source)) {
    const name = key.toLowerCase();
    if (typeof value !== 'string') continue;
    if (name === 'content-type') {
      headers[name] = /^application\/json(?:;|$)/i.test(value)
        ? 'application/json; charset=utf-8'
        : 'text/plain; charset=utf-8';
    } else if (
      (name === 'www-authenticate' && /^Bearer /i.test(value)) ||
      name === 'mcp-protocol-version' ||
      name === 'mcp-session-id' ||
      name === 'allow' ||
      name === 'retry-after'
    ) {
      validateHeaderValue(name, value);
      headers[name] = value;
    } else if (
      name === 'location' &&
      [302, 303, 307].includes(status) &&
      url.split('?')[0] === '/oauth/authorize'
    ) {
      const redirect = new URL(value);
      // The public relay never redirects directly to a client-supplied callback.
      // It can only open the owner's single-use consent page in the panel.
      if (
        !safeUrl(redirect) ||
        redirect.pathname !== '/' ||
        redirect.search ||
        !/^#mcp-authorize=[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(
          redirect.hash,
        )
      )
        throw new Error('Invalid OAuth redirect');
      headers.location = redirect.href;
    }
  }
  return headers;
}

export function decodeBody(body, limit) {
  if (typeof body !== 'string' || body.length > 4 * Math.ceil(limit / 3))
    throw new Error('Invalid frame body');
  const bytes = Buffer.from(body, 'base64');
  if (bytes.length > limit || body !== bytes.toString('base64'))
    throw new Error('Invalid frame body');
  return bytes;
}
