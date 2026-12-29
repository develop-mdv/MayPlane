import { assert } from './security.mjs';
import { mcpAgentModes } from './mcp-catalog.mjs';

// Read public account metadata only. The hub resolves credentials after approval.
function generation(store, provider, id) {
  if (id === 'native') return 0;
  if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) return;
  const row = store.db
    .prepare(`SELECT coalesce(json_extract(data,'$.authGeneration'),0) AS generation
    FROM settings WHERE id=? AND json_extract(data,'$.recordType')='agent_account'
    AND json_extract(data,'$.provider')=? AND json_extract(data,'$.status')='connected'`)
    .get(id, provider);
  return row?.generation;
}

export function agentPolicies(store, machineIds, rows = []) {
  assert(Array.isArray(rows) && rows.length <= 64, 'Invalid agent policies');
  const seen = new Set();
  return rows.map((row) => {
    const { serverId, provider, accountId, models } = row || {};
    assert(
      machineIds.includes(serverId) && mcpAgentModes(provider).length,
      'Invalid agent target',
    );
    const authGeneration = generation(store, provider, accountId);
    const key = [serverId, provider, accountId].join(':');
    assert(
      authGeneration !== undefined && !seen.has(key),
      'Invalid or duplicate agent account',
    );
    seen.add(key);
    assert(
      Array.isArray(models) &&
        models.length <= 100 &&
        models.every(
          (v) =>
            typeof v === 'string' &&
            v &&
            v === v.trim() &&
            v.length <= 500 &&
            !/[\p{Cf}\p{Cc}]/u.test(v),
        ),
      'Invalid model list',
    );
    return {
      serverId,
      provider,
      accountId,
      models: [...new Set(models)],
      authGeneration,
    };
  });
}

export function permittedAccounts(store, connection, machine, provider) {
  const defaultId = machine.agentAccounts?.[provider] || 'native';
  const policies = connection.agentPolicies?.length
    ? connection.agentPolicies.filter(
        (p) => p.serverId === machine.id && p.provider === provider,
      )
    : [{ accountId: defaultId, models: [] }];
  return policies.flatMap(({ accountId, models, authGeneration }) => {
    const current = generation(store, provider, accountId);
    if (
      current === undefined ||
      (authGeneration !== undefined && current !== authGeneration)
    )
      return [];
    return [
      {
        accountId,
        models,
        authGeneration: current,
        isDefault: accountId === defaultId,
      },
    ];
  });
}

export function agentSelection(store, connection, machine, key, args, chat) {
  const { provider, model, reasoning, agentMode, mode } = chat || args;
  const id = chat ? chat.accountId || 'native' : args.accountId;
  const account = permittedAccounts(store, connection, machine, provider).find(
    (a) => (id ? a.accountId === id : a.isDefault),
  );
  assert(
    account &&
      (!account.models.length ||
        (key === 'list_models' && !model) ||
        account.models.includes(model)),
    'Account or model unavailable',
    403,
  );
  assert(
    !agentMode || mcpAgentModes(provider).includes(agentMode),
    'Unsupported agent mode',
    403,
  );
  return {
    account,
    parameters: {
      provider,
      accountId: account.accountId,
      model,
      reasoning,
      agentMode,
      mode,
    },
  };
}
