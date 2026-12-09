import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign,
  X509Certificate,
} from 'node:crypto';
import { createServer } from 'node:https';
import { networkInterfaces } from 'node:os';
import { assert, requestPath } from './security.mjs';
import { serveConnectorInstaller } from './connector-download.mjs';

const setting = 'connector-lan';
const hex = (value) => Buffer.from(value, 'hex');

function der(tag, ...fields) {
  const body = Buffer.concat(fields);
  const length =
    body.length < 128
      ? [body.length]
      : body.length < 256
        ? [0x81, body.length]
        : [0x82, body.length >> 8, body.length & 255];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
}

// The LAN listener is trusted by this connector only. Its certificate is never added to OS trust.
function lanCertificate(address) {
  const { privateKey, publicKey } = generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });
  const algorithm = der(0x30, hex('06082a8648ce3d040302')); // ecdsa-with-SHA256
  const subject = der(
    0x30,
    der(
      0x31,
      der(0x30, hex('0603550403'), der(0x0c, Buffer.from('MayPlane LAN'))),
    ),
  );
  const time = (date) =>
    der(
      0x18,
      Buffer.from(date.toISOString().slice(0, 19).replace(/[-:T]/g, '') + 'Z'),
    );
  const serial = randomBytes(16);
  serial[0] = serial[0] & 0x7f || 1;
  const validity = der(
    0x30,
    time(new Date(Date.now() - 86400000)),
    time(new Date(Date.now() + 10 * 365 * 86400000)),
  );
  const san = der(
    0x30,
    hex('0603551d11'),
    der(4, der(0x30, der(0x87, Buffer.from(address.split('.').map(Number))))),
  );
  const tbs = der(
    0x30,
    hex('a003020102'),
    der(2, serial),
    algorithm,
    subject,
    validity,
    subject,
    publicKey.export({ type: 'spki', format: 'der' }),
    der(0xa3, der(0x30, san)),
  );
  const cert = der(
    0x30,
    tbs,
    algorithm,
    der(3, Buffer.from([0]), sign('sha256', tbs, privateKey)),
  );
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    cert:
      '-----BEGIN CERTIFICATE-----\n' +
      cert
        .toString('base64')
        .match(/.{1,64}/g)
        .join('\n') +
      '\n-----END CERTIFICATE-----\n',
  };
}

function privateAddress(address) {
  const [a, b] = address.split('.').map(Number);
  return (
    a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
  );
}

function interfacePriority(name, mac) {
  if (
    mac === '00:00:00:00:00:00' ||
    /^(?:tun|tap|tailscale|docker|br-|veth)|virtual|vmware|vpn/i.test(name)
  )
    return 2;
  return /wi-?fi|wireless|^wl|беспровод/i.test(name) ? 0 : 1;
}

export function createConnectorLan(
  store,
  connectors,
  { port = 8790, interfaces = networkInterfaces } = {},
) {
  let server,
    active,
    sockets,
    starting,
    failure = '';
  const addresses = () =>
    Object.entries(interfaces())
      .flatMap(([name, entries]) =>
        (entries || [])
          .filter(
            ({ address, family, internal }) =>
              family === 'IPv4' && !internal && privateAddress(address),
          )
          .map(({ address, mac }) => ({
            name,
            address,
            priority: interfacePriority(name, mac),
          })),
      )
      .sort((a, b) => a.priority - b.priority)
      .map(({ name, address }) => ({ name, address }));
  const state = () => ({
    addresses: addresses(),
    active: active || null,
    error: failure,
    port,
  });

  function close() {
    const listener = server;
    server = undefined;
    active = undefined;
    if (listener?.listening) listener.close();
    for (const socket of sockets || []) socket.destroy();
  }

  async function listen(address) {
    const saved = store.get('settings', setting);
    const credentials =
      saved?.address === address ? saved.secret : lanCertificate(address);
    const { cert, key } = credentials;
    const pin = createHash('sha256')
      .update(
        new X509Certificate(cert).publicKey.export({
          format: 'der',
          type: 'spki',
        }),
      )
      .digest('base64');
    const listener = createServer(
      { cert, key, minVersion: 'TLSv1.2' },
      (req, res) => {
        try {
          if (serveConnectorInstaller(req, res, requestPath(req.url), cert))
            return;
          res.writeHead(404).end();
        } catch {
          res.writeHead(503).end();
        }
      },
    );
    listener.headersTimeout = 10000;
    listener.requestTimeout = 15000;
    const connections = new Set();
    listener.on('connection', (socket) => {
      connections.add(socket);
      socket.once('close', () => connections.delete(socket));
    });
    listener.on('upgrade', (req, socket, head) => {
      if (requestPath(req.url) === '/api/connector')
        connectors.upgrade(req, socket, head);
      else socket.destroy();
    });
    await new Promise((resolve, reject) => {
      listener.once('error', reject);
      listener.listen(port, address, () => {
        listener.off('error', reject);
        resolve();
      });
    });
    server = listener;
    sockets = connections;
    try {
      store.save(
        'settings',
        { id: setting, address, enabled: true },
        credentials,
      );
    } catch (error) {
      close();
      throw error;
    }
    active = {
      address,
      url: `wss://${address}:${listener.address().port}/api/connector`,
      pin,
    };
  }

  async function enable(address) {
    assert(
      addresses().some((candidate) => candidate.address === address),
      'Выберите доступный IP-адрес локальной сети',
    );
    assert(!starting, 'Сетевое подключение уже настраивается', 409);
    assert(
      !active || active.address === address,
      'Сначала отключите прежний адрес локальной сети',
      409,
    );
    if (active) return state();
    failure = '';
    try {
      starting = listen(address);
      await starting;
    } catch {
      failure = `Не удалось открыть TCP-порт ${port} на ${address}. Проверьте, что адрес доступен и порт свободен.`;
      assert(false, failure, 409);
    } finally {
      starting = undefined;
    }
    return state();
  }

  return {
    state,
    enable,
    async restore() {
      const saved = store.get('settings', setting);
      if (!saved?.enabled) return;
      await enable(saved.address).catch((error) => {
        failure = error.message;
      });
    },
    disable() {
      assert(!starting, 'Дождитесь окончания настройки сети', 409);
      const saved = store.get('settings', setting);
      if (saved) store.save('settings', { ...saved, enabled: false });
      failure = '';
      close();
      return state();
    },
    async close() {
      await starting?.catch(() => {});
      close();
    },
  };
}
