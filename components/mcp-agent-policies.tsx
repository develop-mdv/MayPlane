'use client';

import { useState } from 'react';
import { LoaderCircle, Plus, X } from 'lucide-react';
import type { Server as Machine } from '@/lib/domain';
import {
  agentProviders,
  providerNames,
  type AgentAccount,
  type Hub,
  type ModelCatalog,
} from '@/lib/hub';
import type { McpAgentPolicy } from '@/lib/mcp';
import { AccountSelect } from './account-select';
import { ErrorText, Field } from './hub-ui';
import { useLanguage } from './language';
import { WorkspaceSelect } from './workspace-select';

const defaults =
  'The client can use each agent’s default account on the selected servers and any model available to that account.';
const limited =
  'Only the combinations listed here are allowed. Other servers, agents and accounts are blocked for agent tasks.';

export function AgentPolicySummary({
  policies,
  machines,
  accounts,
}: {
  policies?: McpAgentPolicy[];
  machines: Machine[];
  accounts: AgentAccount[];
}) {
  const { t } = useLanguage();
  if (!policies?.length) return <p>{t(defaults)}</p>;
  return (
    <div className="mcp-policy-summary">
      <p>{t(limited)}</p>
      {policies.map(({ serverId, provider, accountId, models }) => (
        <div key={[serverId, provider, accountId].join(':')}>
          <bdi>
            {machines.find((m) => m.id === serverId)?.name ||
              t('Removed server')}
          </bdi>
          {' · '}
          {providerNames[provider]}
          {' · '}
          <bdi>
            {accountId === 'native'
              ? t('Machine account')
              : accounts.find((a) => a.id === accountId)?.name ||
                t('Account unavailable')}
          </bdi>
          <p>
            <bdi>{models.length ? models.join(', ') : t('All models')}</bdi>
          </p>
        </div>
      ))}
    </div>
  );
}

type Draft = Omit<McpAgentPolicy, 'models'> & {
  allModels: boolean;
  modelIds: string;
};
type Settings = { restricted: boolean; rows: Draft[] };

export function initialAgentPolicies(
  policies: McpAgentPolicy[] = [],
): Settings {
  return {
    restricted: !!policies.length,
    rows: policies.map(({ serverId, provider, accountId, models }) => ({
      serverId,
      provider,
      accountId,
      allModels: !models.length,
      modelIds: models.join('\n'),
    })),
  };
}

function newPolicy(machine?: Machine): Draft {
  return {
    serverId: machine?.id || '',
    provider: 'codex',
    accountId: machine?.agentAccounts?.codex || 'native',
    modelIds: '',
    allModels: false,
  };
}

function parseIds(value: string) {
  return [
    ...new Set(
      value
        .split('\n')
        .map((id) => id.trim())
        .filter(Boolean),
    ),
  ];
}

// An empty list means all defaults. Never silently drop an invalid row or submit an
// empty list when the owner switched to explicit access.
export function readAgentPolicies(
  settings: Settings,
  machines: Machine[],
  accounts: AgentAccount[],
) {
  const policies: McpAgentPolicy[] = [];
  if (!settings.restricted) return { policies };
  if (!settings.rows.length)
    return { error: 'Add an account to allow agent tasks.' };
  for (const {
    serverId,
    provider,
    accountId,
    allModels,
    modelIds,
  } of settings.rows) {
    if (!machines.some((m) => m.id === serverId))
      return { error: 'Select an allowed server for each account.' };
    if (
      accountId !== 'native' &&
      !accounts.some(
        (a) =>
          a.provider === provider &&
          a.id === accountId &&
          a.status === 'connected',
      )
    )
      return { error: 'Account unavailable' };
    if (
      policies.some(
        (p) =>
          p.serverId === serverId &&
          p.provider === provider &&
          p.accountId === accountId,
      )
    )
      return { error: 'Use one rule per server, agent and account.' };
    const models = allModels ? [] : parseIds(modelIds);
    if (!allModels && !models.length)
      return { error: 'Choose at least one model or allow all models.' };
    if (models.length > 100 || models.some((id) => id.length > 500))
      return { error: 'Enter up to 100 model IDs, each up to 500 characters.' };
    policies.push({ serverId, provider, accountId, models });
  }
  return { policies };
}

function ModelPicker({
  hub,
  row,
  onChange,
}: {
  hub: Hub;
  row: Draft;
  onChange: (patch: Partial<Draft>) => void;
}) {
  const { t } = useLanguage();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [catalog, setCatalog] = useState<ModelCatalog>();
  const { serverId, provider, accountId, modelIds } = row;
  const ids = parseIds(modelIds);
  async function load() {
    setBusy(true);
    setError('');
    try {
      const result = await hub.api<ModelCatalog>(
        `/hub/machines/${encodeURIComponent(serverId)}/agents/${provider}/models`,
        'POST',
        { accountId: accountId === 'native' ? null : accountId },
      );
      // Each selection must append exactly one ID to the line-based allowlist.
      const models = result.models.filter(
        ({ id }) =>
          id && id === id.trim() && id.length <= 500 && !/[\r\n]/.test(id),
      );
      setCatalog({ ...result, models });
      if (!models.length) setError('There are no models for this request');
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <div className="mcp-line">
        <label className="mcp-check">
          <input
            type="checkbox"
            checked={row.allModels}
            onChange={(event) => onChange({ allModels: event.target.checked })}
          />
          {t('Allow all models')}
        </label>
        {!row.allModels && (
          <button
            type="button"
            className="text-button"
            disabled={busy || !serverId}
            onClick={() => void load()}
          >
            {busy && <LoaderCircle className="spin" size={14} />}
            {t('Load models')}
          </button>
        )}
      </div>
      {!row.allModels && <ErrorText error={error} />}
      {!row.allModels && !!catalog?.models.length && (
        <WorkspaceSelect
          aria-label={t('Available models')}
          value=""
          placeholder={t('Add a model')}
          options={catalog.models.map(({ id, name }) => ({
            value: id,
            label: name,
            description: name !== id ? id : undefined,
            disabled: ids.includes(id),
          }))}
          onValueChange={(id) =>
            onChange({ modelIds: [...ids, id].join('\n') })
          }
        />
      )}
      {!row.allModels && (
        <Field label={t('Allowed model IDs, one per line')}>
          <textarea
            rows={2}
            spellCheck={false}
            autoComplete="off"
            dir="ltr"
            value={modelIds}
            onChange={(event) => onChange({ modelIds: event.target.value })}
          />
        </Field>
      )}
    </>
  );
}

export function AgentPolicies({
  hub,
  machines,
  settings,
  onChange,
}: {
  hub: Hub;
  machines: Machine[];
  settings: Settings;
  onChange: (next: Settings) => void;
}) {
  const { t } = useLanguage();
  const { restricted, rows } = settings;
  const updateRows = (rows: Draft[]) => onChange({ restricted, rows });
  return (
    <div className="mcp-policies">
      <label className="mcp-check">
        <input
          type="checkbox"
          checked={restricted}
          onChange={(event) =>
            onChange({
              restricted: event.target.checked,
              rows: rows.length ? rows : [newPolicy(machines[0])],
            })
          }
        />
        {t('Restrict agent accounts and models')}
      </label>
      <p>{t(restricted ? limited : defaults)}</p>
      {restricted && (
        <>
          {rows.map((row, index) => {
            const machine = machines.find((m) => m.id === row.serverId);
            const patch = (change: Partial<Draft>) =>
              updateRows(
                rows.map((r, i) => (i === index ? { ...r, ...change } : r)),
              );
            return (
              <fieldset key={index} className="mcp-policy">
                <div className="mcp-line">
                  <strong>{t('Rule {0}', String(index + 1))}</strong>
                  <button
                    type="button"
                    className="text-button"
                    onClick={() =>
                      updateRows(rows.filter((_, i) => i !== index))
                    }
                  >
                    <X size={14} />
                    {t('Remove from the list')}
                  </button>
                </div>
                <div className="mcp-rules">
                  <Field label={t('Server')}>
                    <WorkspaceSelect
                      aria-label={t('Server')}
                      value={row.serverId}
                      options={machines.map((m) => ({
                        value: m.id,
                        label: m.name,
                      }))}
                      onValueChange={(serverId) =>
                        patch({
                          serverId,
                          accountId:
                            machines.find((m) => m.id === serverId)
                              ?.agentAccounts?.[row.provider] || 'native',
                        })
                      }
                    />
                  </Field>
                  <Field label={t('Agent')}>
                    <WorkspaceSelect
                      aria-label={t('Agent')}
                      value={row.provider}
                      options={agentProviders.map((value) => ({
                        value,
                        label: providerNames[value],
                      }))}
                      onValueChange={(value) => {
                        const provider = value as Draft['provider'];
                        patch({
                          provider,
                          accountId:
                            machine?.agentAccounts?.[provider] || 'native',
                        });
                      }}
                    />
                  </Field>
                  <AccountSelect
                    hub={hub}
                    provider={row.provider}
                    value={row.accountId === 'native' ? '' : row.accountId}
                    onChange={(id) => patch({ accountId: id || 'native' })}
                  />
                </div>
                {row.accountId !== 'native' && (
                  <p className="mcp-warning">
                    {t(
                      'Loading models or starting a task may copy this account’s credentials to the selected server.',
                    )}
                  </p>
                )}
                {machine && (
                  <ModelPicker
                    key={[row.serverId, row.provider, row.accountId].join(':')}
                    hub={hub}
                    row={row}
                    onChange={patch}
                  />
                )}
              </fieldset>
            );
          })}
          <button
            type="button"
            className="hub-button"
            disabled={!machines.length || rows.length >= 64}
            onClick={() => updateRows([...rows, newPolicy(machines[0])])}
          >
            <Plus size={14} />
            {t('Add a rule')}
          </button>
        </>
      )}
    </div>
  );
}
