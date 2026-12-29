import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { constants } from 'node:sqlite';
import { openStore } from '../runner/store.mjs';

test('session titles reuse reads and saves without fetching chat history', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'mayplane-titles-'));
  const key = randomBytes(32);
  const store = openStore(directory, key);
  t.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const chat = {
    id: 'chat',
    machineId: 'host',
    recordType: 'session',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  const title = () => store.sessionTitle(chat.id, chat.machineId);
  const save = (name) =>
    store.save('settings', chat, {
      title: name,
      messages: [{ content: 'x'.repeat(100_000) }],
    });
  save('Private name');
  const row = store.db
    .prepare('SELECT * FROM settings WHERE id=?')
    .get(chat.id);
  assert.ok(!row.data.includes('Private name'));
  assert.ok(!row.secret.includes('Private name'));

  function checkWarmTitle(expected) {
    // Older Node 24 builds do not yet expose the SQLite authorizer.
    store.db.setAuthorizer?.((action, table, column) =>
      action === constants.SQLITE_READ &&
      table === 'settings' &&
      column === 'secret'
        ? constants.SQLITE_DENY
        : constants.SQLITE_OK,
    );
    try {
      assert.equal(title(), expected);
      assert.equal(store.sessionTitle(chat.id, 'other'), '');
    } finally {
      store.db.setAuthorizer?.(null);
    }
  }
  checkWarmTitle('Private name');
  save('Renamed');
  checkWarmTitle('Renamed');
  store.db.exec('BEGIN');
  save('Rolled back');
  assert.equal(title(), 'Rolled back');
  store.db.exec('ROLLBACK');
  assert.equal(title(), 'Renamed');
  checkWarmTitle('Renamed');

  const writer = openStore(directory, key);
  try {
    writer.save('settings', chat, { title: 'Updated elsewhere' });
  } finally {
    writer.close();
  }
  assert.equal(title(), 'Updated elsewhere');
  store.db.prepare('DELETE FROM settings WHERE id=?').run(chat.id);
  assert.equal(title(), '');
  store.save(
    'settings',
    { ...chat, recordType: 'workspace' },
    { title: 'Project' },
  );
  assert.equal(title(), '');
});
