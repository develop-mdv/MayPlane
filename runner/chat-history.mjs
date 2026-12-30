import { createHmac, randomUUID } from 'node:crypto';
import { assert, seal, unseal } from './security.mjs';

// Each turn may edit several items out of order. Position is immutable, revision
// tracks edits, and replacing a native transcript invalidates all old cursors.
export function createChatHistory(db, key) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS chat_heads (
      session_id TEXT PRIMARY KEY REFERENCES settings(id) ON DELETE CASCADE,
      epoch TEXT NOT NULL, revision INTEGER NOT NULL, metadata_revision INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS chat_messages (
      position INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL REFERENCES chat_heads(session_id) ON DELETE CASCADE,
      lookup BLOB NOT NULL, revision INTEGER NOT NULL, replaced INTEGER NOT NULL, data TEXT NOT NULL, output TEXT,
      UNIQUE(session_id, lookup)
    );
    CREATE INDEX IF NOT EXISTS chat_page ON chat_messages(session_id, position);
    CREATE INDEX IF NOT EXISTS chat_changes ON chat_messages(session_id, revision);
  `);
  const lookup = (id, item) =>
    createHmac('sha256', key)
      .update(JSON.stringify(['chat-item', id, item]))
      .digest();
  const head = db.prepare(
    'SELECT epoch, revision, metadata_revision FROM chat_heads WHERE session_id=?',
  );
  const advance = db.prepare(`INSERT INTO chat_heads VALUES (?, ?, 1, 1)
    ON CONFLICT(session_id) DO UPDATE SET revision=revision+1,
    metadata_revision=CASE WHEN ? THEN metadata_revision ELSE revision+1 END RETURNING revision`);
  const upsert =
    db.prepare(`INSERT INTO chat_messages(session_id,lookup,revision,replaced,data,output)
    VALUES(?,?,?,?,?,?) ON CONFLICT(session_id,lookup) DO UPDATE SET
    replaced=CASE WHEN ? THEN replaced ELSE excluded.revision END,
    data=excluded.data, output=excluded.output, revision=excluded.revision`);
  const byId = db.prepare(
    'SELECT position,data,output FROM chat_messages WHERE session_id=? AND lookup=?',
  );
  const all = db.prepare(
    'SELECT data,output FROM chat_messages WHERE session_id=? ORDER BY position',
  );
  const page =
    db.prepare(`SELECT position,revision,replaced,data FROM chat_messages
    WHERE session_id=? AND position<? ORDER BY position DESC LIMIT ?`);
  const changes =
    db.prepare(`SELECT position,revision,replaced,data FROM chat_messages
    WHERE session_id=? AND revision>? ORDER BY revision LIMIT ?`);
  const output = db.prepare(
    'SELECT output FROM chat_messages WHERE session_id=? AND position=?',
  );
  const pending = new WeakMap();

  function read(row) {
    if (!row) return;
    const message = JSON.parse(unseal(row.data, key));
    if (row.output != null) message.content = unseal(row.output, key);
    return message;
  }

  function write(id, message, revision, append) {
    const tool = message.role === 'tool' && typeof message.content === 'string';
    const value = tool ? { ...message, content: '' } : message;
    upsert.run(
      id,
      lookup(id, message.id),
      revision,
      revision,
      seal(JSON.stringify(value), key),
      tool ? seal(message.content, key) : null,
      append ? 1 : 0,
    );
  }

  function remember(meta, message) {
    meta.hasMessages = true;
    if (['tool', 'assistant'].includes(message.role)) meta.hasAgent = true;
    if (message.role !== 'user') return;
    meta.lastUser = message.id;
    meta.hasUser = true;
    if (message.mentions?.some(({ kind }) => kind !== 'project'))
      meta.targets = message.mentions;
    if (message.mentions?.some(({ kind }) => kind === 'service'))
      meta.services = message.mentions;
  }

  // Keep the existing array interface for explicit full reads (native sync,
  // export and forks). Ordinary metadata reads never decode the transcript.
  function attach(id, secret) {
    const state = { edits: new Map() };
    pending.set(secret, state);
    Object.defineProperty(secret, 'messages', {
      enumerable: true,
      configurable: true,
      get() {
        if (!state.full) {
          state.full = Array.from(all.iterate(id), read);
          state.original = state.full.map((m) => JSON.stringify(m));
        }
        return state.full;
      },
      set(value) {
        state.full = value;
        state.original = undefined;
      },
    });
  }

  function edit(session, message) {
    const state = pending.get(session.secret);
    state.edits.set(message.id, message);
  }

  function find(id, item) {
    return read(byId.get(id, lookup(id, item)));
  }

  // Give turn post-processors just their own items, retaining mutations until
  // the session metadata and the edited items are committed together.
  function turn(session, ids) {
    const state = pending.get(session.secret);
    const rows = [];
    for (const item of ids) {
      const row = byId.get(session.id, lookup(session.id, item));
      if (!row) continue;
      const message = state.edits.get(item) || read(row);
      edit(session, message);
      rows.push({ position: row.position, message });
    }
    const messages = rows
      .sort((a, b) => a.position - b.position)
      .map((r) => r.message);
    const secret = new Proxy(session.secret, {
      get(target, prop) {
        return prop === 'messages' ? messages : target[prop];
      },
    });
    return { ...session, secret };
  }

  // Subsequent stream fragments need neither the session secret (which can
  // contain file reports) nor a sidebar reorder. The first item and terminal
  // event still go through the full session transaction.
  function updateText(id, message, append) {
    db.exec('SAVEPOINT stream_text');
    try {
      const { revision } = advance.get(id, randomUUID(), 1);
      write(id, message, revision, append);
      db.exec('RELEASE stream_text');
    } catch (error) {
      db.exec('ROLLBACK TO stream_text; RELEASE stream_text');
      throw error;
    }
  }

  function save(id, secret, saveMetadata, chatOnly = false) {
    const state = pending.get(secret);
    const full = state ? state.full : secret.messages;
    const edits = state?.edits || new Map();
    const meta = {};
    for (const k of Object.keys(secret))
      if (k !== 'messages') meta[k] = secret[k];
    const replace =
      Array.isArray(full) &&
      (!state?.original ||
        full.length < state.original.length ||
        state.original.some((old, i) => JSON.parse(old).id !== full[i].id));
    if (replace) {
      meta.historyHints = {};
      // Legacy records can have missing or duplicate IDs. Never lose a row
      // by accidentally treating one as an edit during the conversion.
      const seen = new Set();
      for (let message of full) {
        if (!message.id || seen.has(message.id))
          message = { ...message, id: randomUUID() };
        seen.add(message.id);
        edits.set(message.id, message);
      }
    } else if (full) {
      full.forEach((m, i) => {
        if (JSON.stringify(m) !== state.original[i]) edits.set(m.id, m);
      });
    }
    meta.historyHints ||= {};
    for (const message of edits.values()) remember(meta.historyHints, message);
    db.exec('SAVEPOINT save_chat');
    try {
      saveMetadata(meta);
      if (replace)
        db.prepare('DELETE FROM chat_heads WHERE session_id=?').run(id);
      const { revision } = advance.get(id, randomUUID(), chatOnly ? 1 : 0);
      for (const message of edits.values()) write(id, message, revision, false);
      db.exec('RELEASE save_chat');
    } catch (error) {
      db.exec('ROLLBACK TO save_chat; RELEASE save_chat');
      throw error;
    }
  }

  // A missing head marks pre-upgrade data. Migrate once in a transaction,
  // after key validation. Never rewrite a chat just because the store reopens.
  const legacy =
    db.prepare(`SELECT id FROM settings WHERE json_extract(data,'$.recordType')='session'
    AND NOT EXISTS (SELECT 1 FROM chat_heads WHERE session_id=settings.id)`);
  if (legacy.get()) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const get = db.prepare('SELECT secret FROM settings WHERE id=?');
      const set = db.prepare('UPDATE settings SET secret=? WHERE id=?');
      for (const { id } of legacy.all()) {
        const secret = JSON.parse(unseal(get.get(id).secret, key));
        if (!Array.isArray(secret.messages))
          throw new Error('Invalid chat history');
        save(id, secret, (meta) =>
          set.run(seal(JSON.stringify(meta), key), id),
        );
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function window(id, query) {
    const { epoch, revision, metadata_revision } = head.get(id);
    const limit = Number(query.get('limit') ?? 40);
    const before = Number(query.get('before') ?? Number.MAX_SAFE_INTEGER);
    const since = Number(query.get('since') ?? 0);
    assert(
      Number.isSafeInteger(limit) &&
        limit >= 1 &&
        limit <= 100 &&
        Number.isSafeInteger(before) &&
        before > 0 &&
        Number.isSafeInteger(since) &&
        since >= 0 &&
        !(query.has('before') && query.has('since')),
      'Invalid chat cursor',
    );
    const current = query.get('epoch') === epoch;
    if (query.has('before')) assert(current, 'Chat history changed', 409);
    if (current && since === revision)
      return { unchanged: true, id, epoch, revision };
    let rows =
      current && since > 0 && since < revision
        ? changes.all(id, since, limit + 1)
        : null;
    const delta = !!rows && rows.length <= limit;
    if (!delta) rows = page.all(id, before, limit + 1);
    const hasOlder = rows.length > limit;
    if (hasOlder) rows.pop();
    rows.sort((a, b) => a.position - b.position);
    return {
      epoch,
      revision,
      delta,
      hasOlder,
      messagesOnly: delta && since >= metadata_revision,
      messages: rows.map((row) => {
        const message = {
          ...read(row),
          position: row.position,
          revision: row.revision,
        };
        // A replaced/truncated answer must be sent in full, even if its ID
        // stayed the same across a native "item completed" notification.
        const offset = Number(query.get('offset'));
        if (
          delta &&
          row.position === Number(query.get('tail')) &&
          row.replaced <= since &&
          message.role === 'assistant' &&
          Number.isSafeInteger(offset) &&
          offset > 0 &&
          offset <= message.content.length
        ) {
          message.appendFrom = offset;
          message.content = message.content.slice(offset);
        }
        return message;
      }),
    };
  }
  function tool(id, position) {
    assert(
      Number.isSafeInteger(position) && position > 0,
      'Invalid chat cursor',
    );
    const row = output.get(id, position);
    assert(row?.output != null, 'Message not found', 404);
    return unseal(row.output, key);
  }
  const recent = db.prepare(`SELECT data,output FROM chat_messages
    WHERE session_id=? ORDER BY position DESC LIMIT 40`);
  const dialogue = db.prepare(`SELECT data FROM chat_messages
    WHERE session_id=? AND output IS NULL ORDER BY position DESC`);
  function recentMessages(id) {
    return recent.all(id).reverse().map(read);
  }
  function conversation(id, count) {
    const result = [];
    for (const row of dialogue.iterate(id)) {
      const m = read(row);
      if (
        ['user', 'assistant'].includes(m.role) &&
        typeof m.content === 'string'
      )
        result.push(m);
      if (result.length >= count) break;
    }
    return result.reverse();
  }
  return {
    attach,
    updateText,
    save,
    find,
    edit,
    turn,
    window,
    tool,
    recentMessages,
    conversation,
  };
}
