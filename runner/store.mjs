import { EventEmitter } from 'node:events';
import { createChatHistory } from './chat-history.mjs';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { seal, sealBytes, unseal, unsealBytes } from './security.mjs';
export function openStore(directory, key) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const databasePath = join(directory, 'mayplane.sqlite');
  if (
    !existsSync(databasePath) &&
    readdirSync(directory).some((name) => /\.sqlite(?:3)?$/i.test(name))
  )
    throw new Error(
      'В каталоге данных найдена база с другим именем. Остановите панель, создайте резервную копию и переименуйте основную базу в mayplane.sqlite. Новая пустая база не создана.',
    );
  const db = new DatabaseSync(databasePath);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
 CREATE TABLE IF NOT EXISTS servers (id TEXT PRIMARY KEY, data TEXT NOT NULL, secret TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS settings (id TEXT PRIMARY KEY, data TEXT NOT NULL, secret TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS chat_attachments (
   id TEXT PRIMARY KEY,
   session_id TEXT NOT NULL REFERENCES settings(id) ON DELETE CASCADE,
   data TEXT NOT NULL,
   payload BLOB NOT NULL
 );
 CREATE INDEX IF NOT EXISTS idx_chat_attachments_session ON chat_attachments(session_id);
 CREATE TABLE IF NOT EXISTS git_connections (id TEXT PRIMARY KEY, data TEXT NOT NULL, secret TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, server_id TEXT NOT NULL REFERENCES servers(id), name TEXT NOT NULL, data TEXT NOT NULL, secret TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS idx_projects_server ON projects(server_id);
 CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, data TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS idx_jobs_created ON jobs(created_at);
 CREATE TABLE IF NOT EXISTS deliveries (id TEXT PRIMARY KEY, created_at TEXT NOT NULL);
 PRAGMA optimize;`);
  // Fail before any credential changes if an existing encrypted store has the wrong key.
  try {
    for (const table of [
      'servers',
      'settings',
      'git_connections',
      'projects',
    ]) {
      const row = db
        .prepare(`SELECT secret FROM ${table} WHERE secret != '' LIMIT 1`)
        .get();
      if (row) {
        JSON.parse(unseal(row.secret, key));
        break;
      }
    }
  } catch {
    db.close();
    throw new Error(
      'Ключ шифрования не подходит к существующей базе или её секреты повреждены. Восстановите прежний ключ и резервную копию; данные не перезаписаны.',
    );
  }
  // Names are display labels. Every deployment is addressed by its immutable ID.
  const hasUniqueName = () =>
    db
      .prepare('PRAGMA index_list(projects)')
      .all()
      .some((index) => {
        if (!index.unique) return false;
        const columns = db
          .prepare('SELECT name FROM pragma_index_info(?)')
          .all(index.name);
        return columns.length === 1 && columns[0].name === 'name';
      });
  if (hasUniqueName()) {
    db.exec('BEGIN IMMEDIATE');
    try {
      if (hasUniqueName())
        db.exec(
          'CREATE TABLE projects_instances (id TEXT PRIMARY KEY, server_id TEXT NOT NULL REFERENCES servers(id), name TEXT NOT NULL, data TEXT NOT NULL, secret TEXT NOT NULL);' +
            'INSERT INTO projects_instances (id, server_id, name, data, secret) SELECT id, server_id, name, data, secret FROM projects;' +
            'DROP TABLE projects;' +
            'ALTER TABLE projects_instances RENAME TO projects;' +
            'CREATE INDEX idx_projects_server ON projects(server_id);',
        );
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      db.close();
      throw error;
    }
  }
  // Both registered services and legacy deployments can own fields.
  db.exec(`
    CREATE TABLE IF NOT EXISTS service_input_fields (
      id TEXT PRIMARY KEY NOT NULL,
      service_id TEXT NOT NULL,
      label TEXT NOT NULL,
      type TEXT NOT NULL CHECK (type IN ('text', 'secret')),
      revision TEXT NOT NULL,
      secret TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_service_input_fields_service
      ON service_input_fields(service_id);
    CREATE TRIGGER IF NOT EXISTS delete_service_input_fields_on_setting
      AFTER DELETE ON settings
      WHEN json_extract(OLD.data, '$.recordType') = 'service'
        AND NOT EXISTS (SELECT 1 FROM projects WHERE id=json_extract(OLD.data, '$.serviceId'))
      BEGIN
        DELETE FROM service_input_fields WHERE service_id=json_extract(OLD.data, '$.serviceId');
      END;
    CREATE TRIGGER IF NOT EXISTS delete_service_input_fields_on_project
      AFTER DELETE ON projects
      WHEN NOT EXISTS (SELECT 1 FROM settings WHERE id='service:' || OLD.id)
      BEGIN
        DELETE FROM service_input_fields WHERE service_id=OLD.id;
      END;
  `);
  const fieldColumns = "id, label, type, revision, secret != '' AS hasValue";
  const fieldSummary = (row) => row && { ...row, hasValue: !!row.hasValue };
  const fieldSecret = (value) =>
    value === '' ? '' : seal(JSON.stringify(value), key);
  const serviceInputFields = {
    list(serviceId) {
      return db.prepare(`SELECT ${fieldColumns} FROM service_input_fields WHERE service_id=? ORDER BY rowid`)
        .all(serviceId).map(fieldSummary);
    },
    get(serviceId, id) {
      return fieldSummary(db.prepare(`SELECT ${fieldColumns} FROM service_input_fields WHERE service_id=? AND id=?`)
        .get(serviceId, id));
    },
    value(serviceId, id) {
      const row = db.prepare('SELECT revision, secret FROM service_input_fields WHERE service_id=? AND id=?')
        .get(serviceId, id);
      if (!row) return null;
      return { revision: row.revision, value: row.secret ? JSON.parse(unseal(row.secret, key)) : '' };
    },
    insert(serviceId, { id, label, type, revision }, value) {
      return fieldSummary(db.prepare(`INSERT INTO service_input_fields (service_id, id, label, type, revision, secret)
        VALUES (?, ?, ?, ?, ?, ?) RETURNING ${fieldColumns}`)
        .get(serviceId, id, label, type, revision, fieldSecret(value)));
    },
    update(serviceId, { id, label, revision }, value) {
      return fieldSummary(db.prepare(`UPDATE service_input_fields SET label=?, revision=?, secret=COALESCE(?, secret)
        WHERE service_id=? AND id=? RETURNING ${fieldColumns}`)
        .get(label, revision, value === undefined ? null : fieldSecret(value), serviceId, id));
    },
    remove(serviceId, id) {
      db.prepare('DELETE FROM service_input_fields WHERE service_id=? AND id=?').run(serviceId, id);
    },
  };
  const events = new EventEmitter();
  let history;
  try {
    history = createChatHistory(db, key);
  } catch (error) {
    db.close();
    throw error;
  }
  // The title lives inside encrypted session metadata. Reuse it after normal
  // reads and saves without retaining the transcript or writing a new index.
  const sessionTitles = new Map();
  const sessionMeta = db.prepare(`
    SELECT json_extract(data, '$.updatedAt') AS updatedAt,
           (SELECT data_version FROM pragma_data_version) AS revision
    FROM settings WHERE id=? AND json_extract(data, '$.recordType')='session'
      AND json_extract(data, '$.machineId')=?
  `);
  let revision = db.prepare('PRAGMA data_version').get().data_version;
  function rememberTitle(data, secret) {
    sessionTitles.delete(data.id);
    if (
      data.recordType !== 'session' ||
      db.isTransaction ||
      typeof secret?.title !== 'string' ||
      secret.title.length > 1024
    )
      return;
    if (sessionTitles.size >= 4096)
      sessionTitles.delete(sessionTitles.keys().next().value);
    sessionTitles.set(data.id, {
      machineId: data.machineId,
      updatedAt: data.updatedAt ?? null,
      title: seal(secret.title, key),
    });
  }
  const get = (table, id) => {
    const row = db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id);
    const record = row
      ? {
          ...JSON.parse(row.data),
          ...(row.secret
            ? { secret: JSON.parse(unseal(row.secret, key)) }
            : {}),
        }
      : null;
    if (table === 'settings' && record?.recordType === 'session' && record.secret)
      history.attach(id, record.secret);
    if (table === 'settings' && record) rememberTitle(record, record.secret);
    return record;
  };
  const list = (table) =>
    db
      .prepare(
        `SELECT data FROM ${table} ${table === 'jobs' ? 'ORDER BY created_at DESC LIMIT 100' : ''}`,
      )
      .all()
      .map((row) => JSON.parse(row.data));
  function orderedServers() {
    const servers = list('servers');
    const ids = get('settings', 'machine-order')?.ids;
    if (!ids?.length) return servers;
    const positions = new Map(ids.map((id, index) => [id, index]));
    return servers.sort((a, b) =>
      (positions.get(a.id) ?? ids.length) - (positions.get(b.id) ?? ids.length));
  }
  return {
    db,
    events,
    history,
    get,
    sessionTitle(id, machineId) {
      if (!id || !machineId) return '';
      const meta = sessionMeta.get(id, machineId);
      if (!meta) return '';
      // Another SQLite connection may have written a title with the same timestamp.
      if (revision !== meta.revision) {
        sessionTitles.clear();
        revision = meta.revision;
      }
      const cached = sessionTitles.get(id);
      if (
        cached &&
        !db.isTransaction &&
        cached.machineId === machineId &&
        cached.updatedAt === meta.updatedAt
      )
        return unseal(cached.title, key);
      const session = get('settings', id);
      return session?.recordType === 'session' &&
        session.machineId === machineId &&
        typeof session.secret?.title === 'string'
        ? session.secret.title
        : '';
    },
    list,
    orderedServers,
    encryptJson: (value) => seal(JSON.stringify(value), key),
    decryptJson: (value) => JSON.parse(unseal(value, key)),
    serviceInputFields,
    saveChatAttachment(sessionId, { bytes, ...metadata }) {
      db.prepare('INSERT INTO chat_attachments VALUES (?, ?, ?, ?)')
        .run(metadata.id, sessionId, seal(JSON.stringify(metadata), key), sealBytes(bytes, key));
    },
    chatAttachment(sessionId, id) {
      const row = db.prepare('SELECT data, payload FROM chat_attachments WHERE session_id=? AND id=?')
        .get(sessionId, id);
      if (!row) return null;
      return { ...JSON.parse(unseal(row.data, key)), bytes: unsealBytes(row.payload, key) };
    },
    deleteChatAttachment(sessionId, id) {
      db.prepare('DELETE FROM chat_attachments WHERE session_id=? AND id=?').run(sessionId, id);
    },
    save(table, obj, secret, chatOnly = false) {
      const data = { ...obj };
      delete data.secret;
      const json = JSON.stringify(data);
      if (
        table === 'servers' ||
        table === 'git_connections' ||
        table === 'settings'
      ) {
        const persist = (value) => db.prepare(
          `INSERT INTO ${table} VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data,secret=excluded.secret`,
        ).run(obj.id, json, seal(JSON.stringify(value), key));
        const value = secret || obj.secret;
        if (table === 'settings' && data.recordType === 'session') {
          history.save(obj.id, value, persist, chatOnly);
          events.emit('change', 'chat', obj.id);
        } else persist(value);
        if (table === 'settings') rememberTitle(data, value);
      } else if (table === 'projects')
        db.prepare(
          'INSERT INTO projects VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET server_id=excluded.server_id,name=excluded.name,data=excluded.data,secret=excluded.secret',
        ).run(
          obj.id,
          obj.serverId,
          obj.name,
          json,
          seal(JSON.stringify(secret || obj.secret), key),
        );
      else
        db.prepare(
          'INSERT INTO jobs VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data',
        ).run(obj.id, obj.createdAt, json);
      if (!chatOnly) events.emit('change', table === 'servers' || table === 'jobs' ? 'state' : 'hub');
    },
    snapshot() {
      return {
        servers: orderedServers(),
        gitConnections: list('git_connections'),
        projects: list('projects'),
        jobs: list('jobs'),
      };
    },
    close() {
      db.close();
    },
  };
}
