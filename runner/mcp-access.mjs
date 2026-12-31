import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { assert } from './security.mjs';
import { connectionRules, validateCall } from './mcp-catalog.mjs';
import { createMcpTools } from './mcp-tools.mjs';
import { agentPolicies } from './mcp-agents.mjs';

const minute = 60_000;
const iso = (ms) => new Date(ms).toISOString();
const hash = (text) => createHash('sha256').update(text).digest('hex');
const maxResult = 300_000;
const startsTurn = (item) =>
  item.category === 'delegate' &&
  ['create_task', 'send_message'].includes(item.tool);

function validateAutoApprovePolicy(delegate, allowAgentAutoApprove) {
  assert(
    typeof allowAgentAutoApprove === 'boolean' &&
      (!allowAgentAutoApprove || delegate === 'auto'),
    'Автоаппрув со стороны клиента доступен только при автоматическом запуске задач.',
  );
}

export function createMcpAccess({
  store,
  hub,
  ownerVersion,
  panelUrl,
  grantActive,
}) {
  const { db, encryptJson, decryptJson } = store;
  const tools = createMcpTools({ store, hub, panelUrl });
  const controllers = new Map();
  const temporary = new Map();
  let stopped = false;
  db.exec(`
    CREATE TABLE IF NOT EXISTS mcp_connections (
      id TEXT PRIMARY KEY, digest TEXT UNIQUE NOT NULL, version INTEGER NOT NULL,
      expires INTEGER NOT NULL, used INTEGER, config TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS mcp_requests (
      id TEXT PRIMARY KEY, connection TEXT NOT NULL, status TEXT NOT NULL,
      created INTEGER NOT NULL, expires INTEGER NOT NULL, payload TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS mcp_results (
      request TEXT PRIMARY KEY REFERENCES mcp_requests(id) ON DELETE CASCADE,
      expires INTEGER NOT NULL, result TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS mcp_status ON mcp_requests(status,created);
    UPDATE mcp_requests SET status='failed' WHERE status='running';
  `);
  function clean() {
    const now = Date.now();
    db.prepare(
      'DELETE FROM mcp_connections WHERE version!=? OR expires<=?',
    ).run(ownerVersion(), now);
    db.prepare(
      "UPDATE mcp_requests SET status='expired' WHERE status='pending' AND (expires<=? OR connection NOT IN (SELECT id FROM mcp_connections))",
    ).run(now);
    db.prepare(
      'DELETE FROM mcp_results WHERE expires<=? OR request IN (SELECT id FROM mcp_requests WHERE connection NOT IN (SELECT id FROM mcp_connections))',
    ).run(now);
    db.exec(
      "DELETE FROM mcp_requests WHERE id IN (SELECT id FROM mcp_requests WHERE status NOT IN ('running','pending') ORDER BY created DESC,rowid DESC LIMIT -1 OFFSET 200)",
    );
    for (const [key, { until }] of temporary)
      if (until <= now) temporary.delete(key);
  }
  clean();
  function connection(id) {
    if (stopped || typeof id !== 'string') return;
    const row = db
      .prepare(
        'SELECT config,used FROM mcp_connections WHERE id=? AND version=? AND expires>?',
      )
      .get(id, ownerVersion(), Date.now());
    if (row)
      return {
        ...JSON.parse(row.config),
        ...(row.used ? { lastUsedAt: iso(row.used) } : {}),
      };
  }
  function authenticate(token) {
    if (!/^mpc_[\w-]{43}$/.test(token)) return null;
    return db
      .prepare('SELECT id FROM mcp_connections WHERE digest=?')
      .get(hash(token))?.id;
  }
  function touch(id) {
    const now = Date.now();
    db.prepare(
      'UPDATE mcp_connections SET used=? WHERE id=? AND (used IS NULL OR used<?)',
    ).run(now, id, now - minute);
  }
  function create({
    name,
    mode,
    rules,
    machineIds,
    agentPolicies: policies,
    allowAgentAutoApprove = false,
    expiresIn = 0,
  }) {
    clean();
    assert(
      typeof name === 'string' &&
        name.trim() &&
        name.length <= 64 &&
        !/[\p{Cc}\p{Cf}]/u.test(name),
      'Укажите имя подключения до 64 символов',
    );
    assert(
      Number.isSafeInteger(expiresIn) && expiresIn >= 0 && expiresIn <= 525600,
      'Недопустимый срок доступа',
    );
    const ids = new Set(store.list('servers').map((m) => m.id));
    assert(
      Array.isArray(machineIds) &&
        machineIds.length &&
        machineIds.every((x) => ids.has(x)) &&
        new Set(machineIds).size === machineIds.length,
      'Выберите доступные машины',
    );
    assert(
      db.prepare('SELECT count(*) AS n FROM mcp_connections').get().n < 64,
      'Слишком много подключений',
      409,
    );
    const token = 'mpc_' + randomBytes(32).toString('base64url');
    const now = Date.now();
    const expires = expiresIn
      ? now + expiresIn * minute
      : Number.MAX_SAFE_INTEGER;
    const limits = agentPolicies(store, machineIds, policies);
    const permissions = connectionRules(mode, rules);
    validateAutoApprovePolicy(permissions.delegate, allowAgentAutoApprove);
    const config = {
      id: randomUUID(),
      name: name.trim(),
      mode,
      machineIds,
      ...(limits.length ? { agentPolicies: limits } : {}),
      rules: permissions,
      ...(permissions.delegate === 'auto'
        ? { delegationRevision: 1, allowAgentAutoApprove }
        : {}),
      createdAt: iso(now),
      ...(expiresIn ? { expiresAt: iso(expires) } : {}),
    };
    db.prepare('INSERT INTO mcp_connections VALUES(?,?,?,?,NULL,?)').run(
      config.id,
      hash(token),
      ownerVersion(),
      expires,
      JSON.stringify(config),
    );
    return { connection: config, token };
  }
  // Only the signed-in owner can change these two settings. Existing grants
  // keep their identity, expiry, server scope, accounts and model limits.
  function updateDelegation(id, body) {
    const current = connection(id);
    assert(current, 'Подключение не найдено', 404);
    assert(
      ['ask', 'auto'].includes(current.rules.delegate),
      'Для этого подключения делегирование запрещено.',
      403,
    );
    const { delegate, allowAgentAutoApprove, expectedRevision } = body ?? {};
    assert(
      body &&
        Object.keys(body).every((key) =>
          ['delegate', 'allowAgentAutoApprove', 'expectedRevision'].includes(
            key,
          ),
        ) &&
        ['ask', 'auto'].includes(delegate) &&
        Number.isSafeInteger(expectedRevision),
      'Проверьте параметры делегирования.',
    );
    validateAutoApprovePolicy(delegate, allowAgentAutoApprove);
    assert(
      expectedRevision === (current.delegationRevision ?? 0),
      'Правила подключения изменились. Обновите настройки.',
      409,
    );
    if (
      delegate === current.rules.delegate &&
      allowAgentAutoApprove === (current.allowAgentAutoApprove === true)
    )
      return current;
    const { lastUsedAt: _lastUsedAt, ...config } = current;
    config.mode = 'custom';
    config.rules.delegate = delegate;
    config.allowAgentAutoApprove = allowAgentAutoApprove;
    config.delegationRevision = expectedRevision + 1;
    assert(
      db
        .prepare(
          'UPDATE mcp_connections SET config=? WHERE id=? AND version=? AND expires>?',
        )
        .run(JSON.stringify(config), id, ownerVersion(), Date.now()).changes,
      'Подключение отозвано или истекло',
      409,
    );
    // Neither a queued request nor a live turn can inherit a new policy,
    // even if the owner switches back before the next agent event.
    cancelWhere(
      (request) =>
        request.connectionId === id && request.category === 'delegate',
    );
    store.events?.emit('change', 'hub');
    return connection(id);
  }
  function revoke(id) {
    assert(
      db.prepare('DELETE FROM mcp_connections WHERE id=?').run(id).changes,
      'Подключение не найдено',
      404,
    );
    for (const item of controllers.values())
      if (item.connectionId === id) item.abort();
    hub.revokeTurnAccess?.((turn) => turn.connectionId === id);
    clean();
  }
  function decode(row) {
    const payload = decryptJson(row.payload);
    return {
      ...payload,
      id: row.id,
      status: row.status,
      connectionId: row.connection,
      createdAt: iso(row.created),
      expiresAt: iso(row.expires),
    };
  }
  function ownerView(item) {
    const {
      args: _args,
      binding: _binding,
      result: _result,
      signature: _signature,
      relayResource: _relayResource,
      grantId: _grantId,
      ...view
    } = item;
    return {
      ...view,
      ...(item.status === 'pending' && startsTurn(item)
        ? { allowAutoApproveTurn: true }
        : {}),
      parameters: { ..._args, ...item.parameters },
    };
  }
  function externalView(item) {
    return {
      operationId: item.id,
      status: item.status,
      tool: item.tool,
      ...(item.status === 'pending'
        ? {
            approvalUrl: panelUrl() + '/#approval=' + item.id,
            expiresAt: item.expiresAt,
            instructions:
              'Waiting for the owner. Show this link, then call get_operation with operationId. Do not retry the action.',
          }
        : {}),
      ...(item.chatId
        ? {
            chatId: item.chatId,
            panelUrl: panelUrl() + '/#chat=' + item.chatId,
          }
        : {}),
      ...(item.status === 'completed' ? { result: item.result } : {}),
      ...(item.status === 'failed'
        ? {
            error:
              'Operation failed or target changed. Check MayPlane before retrying.',
          }
        : {}),
    };
  }
  function pendingCount() {
    return db
      .prepare(
        "SELECT count(*) AS n FROM mcp_requests r JOIN mcp_connections c ON c.id=r.connection WHERE status='pending' AND r.expires>? AND c.version=? AND c.expires>?",
      )
      .get(Date.now(), ownerVersion(), Date.now()).n;
  }
  function snapshot(settingsOnly = false) {
    clean();
    const connections = db
      .prepare('SELECT id FROM mcp_connections ORDER BY rowid DESC')
      .all()
      .map((row) => connection(row.id))
      .filter(Boolean);
    if (settingsOnly)
      return { connections, approvals: [], history: [], nativeApprovals: [] };
    const history = db
      .prepare(
        "SELECT * FROM mcp_requests WHERE status NOT IN ('pending','running') ORDER BY created DESC,rowid DESC LIMIT 50",
      )
      .all();
    const pending = db
      .prepare(
        "SELECT * FROM mcp_requests WHERE status IN ('pending','running') ORDER BY created DESC,rowid DESC",
      )
      .all();
    const nativeApprovals = db
      .prepare(
        "SELECT id FROM settings WHERE json_extract(data,'$.recordType')='session' AND json_extract(data,'$.status')='approval'",
      )
      .all()
      .map(({ id }) => ({
        sessionId: id,
        approvals: store.get('settings', id).secret.approvals,
      }));
    return {
      connections,
      approvals: pending.map((row) => ownerView(decode(row))),
      history: history.map((row) => ownerView(decode(row))),
      nativeApprovals,
    };
  }
  function checkActive(c, category) {
    const current = connection(c.id);
    assert(
      current && (c.grantId === undefined || grantActive?.(c.grantId, c.id)),
      'Подключение отозвано или истекло',
      403,
    );
    if (category === 'delegate')
      assert(
        (current.delegationRevision ?? 0) === (c.delegationRevision ?? 0) &&
          current.rules.delegate === c.rules.delegate &&
          (current.allowAgentAutoApprove === true) ===
            (c.allowAgentAutoApprove === true),
        'Правила делегирования изменились.',
        409,
      );
  }
  async function execute(c, item, initial) {
    const { tool, args, binding, id } = item;
    const controller = new AbortController();
    controller.connectionId = c.id;
    controller.category = item.category;
    controller.relayResource = item.relayResource;
    controller.grantId = c.grantId;
    controllers.set(id, controller);
    const checkGrant = () => {
      controller.signal.throwIfAborted();
      checkActive(c, item.category);
    };
    const ctx = {
      signal: controller.signal,
      // The agent can outlive this HTTP operation. Recheck the grant and
      // delegation policy on every automatic decision, including owner opt-ins.
      turn: startsTurn(item)
        ? {
            connectionId: c.id,
            category: item.category,
            grantId: c.grantId,
            relayResource: item.relayResource,
            autoApprove: item.autoApproveTurn === true,
            checkActive: checkGrant,
          }
        : undefined,
      check() {
        checkGrant();
        // The freshly validated target can be reused only on the synchronous
        // first call. Re-resolve it after any wait, including owner review.
        const current = initial || tools.prepare(c, tool, args);
        initial = undefined;
        assert(
          current.binding === binding,
          'Цель изменилась. Создайте новый запрос.',
          409,
        );
        return current;
      },
    };
    try {
      assert(
        controllers.size <= 12,
        'Слишком много одновременных запросов',
        429,
      );
      const result = await tools.run(c, tool, args, ctx);
      checkActive(c, item.category);
      if (
        ['discover_services', 'list_models'].includes(tool) ||
        item.category === 'logs'
      )
        ctx.check();
      assert(
        Buffer.byteLength(JSON.stringify(result)) <= maxResult,
        'Выберите меньше записей',
      );
      item.result = result;
      item.status = 'completed';
    } catch (error) {
      item.status = 'failed';
      item.error =
        error.status === 409
          ? 'Target changed or busy. Check the current state.'
          : 'Operation failed. Check the target in MayPlane.';
    } finally {
      controllers.delete(id);
      if (ctx.chatId) item.chatId = ctx.chatId;
      if (item.category && !stopped) {
        const { result, ...payload } = item;
        if (result)
          db.prepare('INSERT INTO mcp_results VALUES(?,?,?)').run(
            id,
            Date.now() + 15 * minute,
            encryptJson(result),
          );
        db.prepare('UPDATE mcp_requests SET status=?,payload=? WHERE id=?').run(
          item.status,
          encryptJson(payload),
          id,
        );
      }
    }
    checkActive(c, item.category);
    return item;
  }
  async function decide(id, { decision, minutes, autoApproveTurn }) {
    assert(['accept', 'decline'].includes(decision), 'Выберите решение');
    clean();
    const row = db
      .prepare("SELECT * FROM mcp_requests WHERE id=? AND status='pending'")
      .get(id);
    assert(row, 'Запрос уже закрыт или истёк', 409);
    const item = decode(row),
      c = connection(row.connection);
    assert(c, 'Подключение отозвано', 409);
    // Owner approval is asynchronous. Recreate the initiating OAuth session
    // from the sealed request, never from the owner's decision payload.
    if (item.grantId !== undefined) {
      if (!grantActive?.(item.grantId, c.id)) {
        cancelGrant(item.grantId);
        assert(false, 'Подключение отозвано или истекло', 409);
      }
      c.grantId = item.grantId;
    }
    assert(
      minutes === undefined ||
        (minutes === 30 && item.allowTemporary && decision === 'accept'),
      'Недопустимое временное разрешение',
    );
    assert(
      autoApproveTurn === undefined ||
        (typeof autoApproveTurn === 'boolean' &&
          decision === 'accept' &&
          startsTurn(item)),
      'Автоаппрув доступен только при подтверждении задачи или сообщения агенту.',
    );
    if (autoApproveTurn === true) item.autoApproveTurn = true;
    const status = decision === 'accept' ? 'running' : 'denied';
    // Claim exactly once, synchronously before starting any I/O. A crash
    // produces an indeterminate failure at startup and never replays a write.
    assert(
      db
        .prepare(
          "UPDATE mcp_requests SET status=?,payload=? WHERE id=? AND status='pending' AND expires>?",
        )
        .run(status, encryptJson(item), id, Date.now()).changes,
      'Запрос уже закрыт',
      409,
    );
    item.status = status;
    if (status === 'running') {
      await execute(c, item);
      if (minutes && item.status === 'completed')
        temporary.set(item.signature, {
          until: Date.now() + minutes * minute,
          grantId: item.grantId,
        });
    }
    return ownerView(item);
  }
  function cancelWhere(matches) {
    const expire = db.prepare(
      "UPDATE mcp_requests SET status='expired' WHERE id=? AND status='pending'",
    );
    for (const row of db
      .prepare("SELECT * FROM mcp_requests WHERE status='pending'")
      .all()) {
      if (matches(decode(row))) expire.run(row.id);
    }
    for (const controller of controllers.values())
      if (matches(controller)) controller.abort();
    hub.revokeTurnAccess?.(matches);
  }
  function cancelRelay(resource) {
    cancelWhere((request) => request.relayResource === resource);
  }
  function cancelGrant(grantId) {
    if (!grantId) return;
    cancelWhere((request) => request.grantId === grantId);
    for (const [key, entry] of temporary)
      if (entry.grantId === grantId) temporary.delete(key);
  }
  async function call(c, tool, args, relayResource = '') {
    const category = validateCall(c, tool, args);
    checkActive(c, category);
    if (tool === 'get_operation') {
      clean();
      const row = db
        .prepare('SELECT * FROM mcp_requests WHERE id=? AND connection=?')
        .get(args.operationId, c.id);
      assert(row, 'Unknown operation', 404);
      const item = decode(row);
      assert(item.grantId === c.grantId, 'Unknown operation', 404);
      if (item.status === 'completed') {
        const data = db
          .prepare(
            'SELECT result FROM mcp_results WHERE request=? AND expires>?',
          )
          .get(item.id, Date.now());
        if (!data) return { ...externalView(item), resultExpired: true };
        if (
          ['chats', 'logs'].includes(item.category) ||
          item.tool === 'list_models'
        ) {
          assert(
            tools.prepare(c, item.tool, item.args).binding === item.binding,
            'Target changed',
            409,
          );
        }
        item.result = decryptJson(data.result);
      }
      return externalView(item);
    }
    const initial = tools.prepare(c, tool, args);
    const { binding, summary, details, target } = initial;
    const item = {
      id: randomUUID(),
      connectionId: c.id,
      connectionName: c.name,
      ...(c.grantId && { grantId: c.grantId }),
      ...(relayResource && { relayResource }),
      tool,
      args,
      parameters: initial.references?.mentions.length
        ? {
            ...initial.selection.parameters,
            message: initial.references.message,
            mentions: initial.references.mentions.map(({ kind, id }) => ({
              kind,
              id,
            })),
          }
        : initial.selection?.parameters,
      labels: initial.labels,
      category,
      binding,
      summary,
      target,
      details,
      chatId: args.chatId,
    };
    if (!category) {
      await execute(c, item, initial);
      assert(item.status === 'completed', 'Operation failed', 409);
      return item.result;
    }
    clean();
    const signature = hash(
      JSON.stringify([
        c.id,
        ...(c.grantId ? [c.grantId] : []),
        ...(relayResource ? [relayResource] : []),
        tool,
        Object.keys(args)
          .sort()
          .map((k) => [k, args[k]]),
        binding,
      ]),
    );
    item.signature = signature;
    item.allowTemporary =
      ['logs', 'chats'].includes(category) || tool === 'control_service';
    const pending = db
      .prepare(
        "SELECT * FROM mcp_requests WHERE connection=? AND status IN ('pending','running')",
      )
      .all(c.id);
    for (const row of pending) {
      const other = decode(row);
      if (other.grantId === c.grantId && other.signature === signature)
        return externalView(other);
    }
    assert(
      pending.length < 16 && pendingCount() < 64,
      'Too many pending requests',
      429,
    );
    const ask =
      initial.requiresReview ||
      (c.rules[category] === 'ask' &&
        !(temporary.get(signature)?.until > Date.now()));
    if (!ask && category === 'delegate' && c.rules.delegate === 'auto') {
      item.automaticDelegation = true;
      if (
        startsTurn(item) &&
        c.allowAgentAutoApprove === true &&
        args.autoApproveTurn === true
      )
        item.autoApproveTurn = true;
    }
    item.status = ask ? 'pending' : 'running';
    const now = Date.now(),
      expires = Math.min(
        now + 15 * minute,
        c.expiresAt ? Date.parse(c.expiresAt) : Infinity,
      );
    item.expiresAt = iso(expires);
    db.prepare('INSERT INTO mcp_requests VALUES(?,?,?,?,?,?)').run(
      item.id,
      c.id,
      item.status,
      now,
      expires,
      encryptJson(item),
    );
    if (ask) void hub.notify?.(item.id).catch(() => {});
    else await execute(c, item, initial);
    return externalView(item);
  }
  return {
    connection,
    authenticate,
    create,
    touch,
    updateDelegation,
    revoke,
    decide,
    call,
    snapshot,
    pendingCount,
    cancelRelay,
    cancelGrant,
    close() {
      stopped = true;
      for (const controller of controllers.values()) controller.abort();
      hub.revokeTurnAccess?.(() => true);
    },
  };
}
