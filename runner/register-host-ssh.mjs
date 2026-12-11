import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';
import {
  panelHostSshUser,
  sameSshConnectionSlot,
} from '../lib/machine-connection.mjs';
import { runtimeConfig } from './config.mjs';
import { assert, serverInput } from './security.mjs';
import { connect, metrics } from './ssh.mjs';
import { openStore } from './store.mjs';

const config = runtimeConfig();
const [port, fingerprint] = process.argv.slice(2);
const server = {
  ...serverInput({
    name: 'Хост панели - mayplane',
    host: '127.0.0.1',
    port,
    username: 'mayplane',
    region: 'Хост панели',
  }),
  id: randomUUID(),
  transport: 'ssh',
  fingerprint,
  secret: { privateKey: readFileSync(0, 'utf8') },
};
assert(
  /^SHA256:[A-Za-z0-9+/]{43}$/.test(fingerprint || ''),
  'Некорректный отпечаток ключа хоста',
);

const store = openStore(config.dataDir, config.key);
const registered = () =>
  store
    .list('servers')
    .some((record) => panelHostSshUser(record) === 'mayplane');
async function connectToHost() {
  for (let attempt = 1; ; attempt++) {
    try {
      return await connect(server);
    } catch (error) {
      if (attempt === 10 || error.code !== 'ECONNREFUSED') throw error;
      await setTimeout(200);
    }
  }
}
try {
  const client = await connectToHost();
  try {
    if (!registered()) {
      Object.assign(server, await metrics(client));
      store.db.exec('BEGIN IMMEDIATE');
      try {
        if (!registered()) {
          assert(
            !store
              .list('servers')
              .some((record) => sameSshConnectionSlot(record, server)),
            'Этот адрес и SSH-порт уже используются другим сервером',
          );
          store.save('servers', server);
        }
        store.db.exec('COMMIT');
      } catch (error) {
        store.db.exec('ROLLBACK');
        throw error;
      }
    }
  } finally {
    client.end();
  }
} finally {
  store.close();
}
