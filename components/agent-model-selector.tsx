'use client';

import { useLanguage } from '@/components/language';
import { WorkspaceSelect } from './workspace-select';
import { AgentLimitsControl } from './agent-limits';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  LoaderCircle,
  RefreshCw,
} from 'lucide-react';
import type {
  AgentProvider,
  AgentSession,
  Hub,
  ModelCatalog,
  ModelChoice,
} from '@/lib/hub';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover';
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
} from './ui/command';
import { ErrorText } from './hub-ui';
import { AccountSelect } from './account-select';

const effortNames: Record<string, string> = {
  none: 'No reasoning',
  minimal: 'Minimum',
  low: 'Low',
  medium: 'Medium',
  high: 'Highly',
  xhigh: 'Very high',
  max: 'Maximum',
  ultra: 'Ultra',
  default: 'Default',
};
const effortName = (value: string) => effortNames[value] || value;

function ModelList({
  choices,
  value,
  disabled,
  onChange,
}: {
  choices: ModelChoice[];
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const { t } = useLanguage();
  const [open, setOpen] = useState(false);
  const selected = choices.find((c) => c.id === value);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        type="button"
        className="model-select-button"
        aria-label={t('Model')}
        aria-expanded={open}
        disabled={disabled}
        title={selected?.name || value || t('Agent settings')}
      >
        <span>{selected?.name || value || t('Agent settings')}</span>
        <ChevronDown size={14} />
      </PopoverTrigger>
      <PopoverContent align="start" className="model-list-popup">
        <Command>
          <CommandInput
            aria-label={t('Search models')}
            placeholder={t('Search models or providers…')}
          />
          <CommandList aria-label={t('Available models')}>
            <CommandEmpty>{t('There are no models for this request')}</CommandEmpty>
            {[
              {
                id: '',
                name: t('Agent settings'),
                description: t('Use a model from an agent configuration'),
              },
              ...choices,
            ].map((c) => (
              <CommandItem
                key={c.id}
                title={c.description || c.name}
                value={c.id || '__agent_default'}
                keywords={[c.name, c.id]}
                onSelect={() => {
                  onChange(c.id);
                  setOpen(false);
                }}
              >
                <span className="model-option-text">
                  <strong>{c.name}</strong>
                  {c.id && <small>{c.id}</small>}
                </span>
                {value === c.id && <Check size={14} />}
              </CommandItem>
            ))}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

const catalogs = new WeakMap<Hub['api'], Map<string, { expires: number; value: ModelCatalog }>>();

export function AgentModelSelector({
  hub,
  machineId,
  provider,
  projectId,
  serviceId,
  sessionId,
  cwd,
  accountId,
  model,
  reasoning,
  onChange,
  disabled = false,
  onLoading,
}: {
  hub: Hub;
  machineId: string;
  provider: AgentProvider;
  projectId?: string;
  serviceId?: string;
  sessionId?: string;
  cwd?: string;
  accountId?: string | null;
  model: string;
  reasoning: string;
  onChange: (model: string, reasoning: string) => void;
  disabled?: boolean;
  onLoading?: (loading: boolean) => void;
}) {
  const { t } = useLanguage();
  const reasoningId = useId();
  const [catalog, setCatalog] = useState<ModelCatalog | null>(null),
    [loading, setLoading] = useState(false),
    [error, setError] = useState('');
  const generation = useRef(0),
    pending = useRef<AbortController | null>(null),
    modelRef = useRef(model),
    loadCallback = useRef(onLoading);
  useEffect(() => {
    modelRef.current = model;
    loadCallback.current = onLoading;
  }, [model, onLoading]);
  const invalidate = useCallback(() => {
    generation.current++;
    pending.current?.abort();
    pending.current = null;
  }, []);
  const api = hub.api;
  const load = useCallback(
    async (refresh = false) => {
      if (!machineId || pending.current) return;
      const request = ++generation.current;
      const key = JSON.stringify([machineId, provider, projectId, serviceId, sessionId, cwd, accountId, modelRef.current]);
      const cache = catalogs.get(api) || new Map();
      catalogs.set(api, cache);
      const cached = cache.get(key);
      if (!refresh && cached && cached.expires > Date.now()) {
        setCatalog(cached.value);
        setError('');
        setLoading(false);
        loadCallback.current?.(false);
        return;
      }
      pending.current = new AbortController();
      setLoading(true);
      loadCallback.current?.(true);
      setError('');
      try {
        const next = await api<ModelCatalog>(
          `/hub/machines/${machineId}/agents/${provider}/models`,
          'POST',
          { projectId, serviceId, sessionId, cwd, accountId, model: modelRef.current, refresh },
          pending.current.signal,
        );
        if (request === generation.current) {
          if (cache.size >= 24) cache.delete(cache.keys().next().value);
          cache.set(key, { value: next, expires: Date.now() + 30000 });
          setCatalog(next);
        }
      } catch (e) {
        if (request === generation.current) setError((e as Error).message);
      } finally {
        if (request === generation.current) {
          pending.current = null;
          setLoading(false);
          loadCallback.current?.(false);
        }
      }
    },
    [api, machineId, provider, projectId, serviceId, sessionId, cwd, accountId],
  );
  useEffect(() => {
    invalidate();
    void load();
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void load(true);
    }, 60000);
    const focus = () => {
      void load();
    };
    window.addEventListener('focus', focus);
    return () => {
      invalidate();
      clearInterval(timer);
      window.removeEventListener('focus', focus);
    };
  }, [load, invalidate]);
  useEffect(() => {
    void load();
  }, [model, load]);
  const selected = catalog?.models.find((m) => m.id === model);
  const efforts = selected?.reasoning || [];
  const levels = efforts.filter((e) => e.id !== 'default');
  return (
    <div className="agent-model-selector" aria-busy={loading}>
      <div className="model-field-label">
        <span>{t('Model')}</span>
        <button
          type="button"
          className="text-button"
          disabled={!machineId || loading || disabled}
          onClick={() => void load(true)}
          aria-label={t('Update models')}
        >
          {loading ? (
            <LoaderCircle size={13} className="spin" />
          ) : (
            <RefreshCw size={13} />
          )}{' '}
          {loading ? t('Loading…') : t('Refresh')}
        </button>
      </div>
      <ModelList
        choices={catalog?.models || []}
        value={model}
        disabled={disabled || loading || !machineId}
        onChange={(value) => onChange(value, '')}
      />
      {!!levels.length && (
        <label htmlFor={reasoningId} className="hub-field reasoning-field">
          <span>{t('Level of reasoning')}</span>
          <WorkspaceSelect
            id={reasoningId}
            aria-label={t('Level of reasoning')}
            disabled={disabled || loading}
            value={reasoning === 'default' ? '' : reasoning}
            onValueChange={(choice) => onChange(model, choice)}
            options={[
              {
                value: '',
                label:
                  t('Default') +
                  (selected?.defaultReasoning &&
                  selected.defaultReasoning !== 'default'
                    ? ` · ${t(effortName(selected.defaultReasoning))}`
                    : ''),
              },
              ...levels.map((level) => ({
                value: level.id,
                label: effortNames[level.id] ? t(effortNames[level.id]) : level.name,
                description: level.description,
              })),
            ]}
          />
        </label>
      )}
      {reasoning && !loading && !efforts.some((e) => e.id === reasoning) && (
        <p className="hub-error" role="alert">{t('Level') + ' '}{reasoning}{' ' + t('no longer available. Choose the model again.')}</p>
      )}
      {model && catalog && !selected && !loading && (
        <p className="hub-error" role="alert">{t('This model is no longer in the agent\'s catalog. Choose another one.')}</p>
      )}
      <ErrorText error={error} />
      <small className="model-catalog-note">
        {catalog
          ? t('{0} models · Updated automatically from the selected machine', catalog.models.length)
          : t('Models and reasoning from the selected agent configuration')}
      </small>
    </div>
  );
}

export function ChatModelSettings({
  hub,
  session,
  disabled,
  onAccounts,
}: {
  hub: Hub;
  session: AgentSession;
  disabled: boolean;
  onAccounts: () => void;
}) {
  const { t } = useLanguage();
  const [open, setOpen] = useState(false),
    [accountId, setAccountId] = useState(session.accountId || ''),
    [model, setModel] = useState(session.model),
    [reasoning, setReasoning] = useState(session.reasoning || ''),
    [busy, setBusy] = useState(false),
    [loading, setLoading] = useState(false),
    [error, setError] = useState('');
  return (
    <Popover
      open={open}
      onOpenChange={(value) => {
        if (busy) return;
        setOpen(value);
        if (value) {
          setAccountId(session.accountId || '');
          setModel(session.model);
          setReasoning(session.reasoning || '');
          setError('');
        }
      }}
    >
      <PopoverTrigger
        type="button"
        className="chat-model-trigger"
        aria-label={t('Model and reasoning')}
        disabled={disabled || busy}
        title={`${session.model || t('Agent settings')}${session.reasoning ? ` · ${t(effortName(session.reasoning))}` : ''}`}
      >
        <span>{session.model || t('Agent model')}</span>
        {session.reasoning && <small>{t(effortName(session.reasoning))}</small>}
        <ChevronDown size={12} />
      </PopoverTrigger>
      <PopoverContent align="start" side="top" className="chat-model-popup">
        <AccountSelect
          hub={hub}
          provider={session.provider}
          value={accountId}
          allowNative={!session.profileId}
          disabled={busy || disabled}
          onChange={(id) => {
            setAccountId(id);
            setModel('');
            setReasoning('');
            setError('');
          }}
        />
        <button
          className="text-button"
          type="button"
          onClick={() => {
            setOpen(false);
            onAccounts();
          }}
        >{t('Account management')}</button>
        {accountId !== (session.accountId || '') && (
          <small className="model-catalog-note">{t('The selected account will receive the context of this chat, the history of the correspondence is saved.')}</small>
        )}
        {open && (
          <AgentLimitsControl
            key={`limits:${accountId}`}
            hub={hub}
            machineId={session.machineId}
            provider={session.provider}
            accountId={accountId || null}
            sessionId={session.id}
          />
        )}
        {open && (
          <AgentModelSelector
            key={accountId}
            hub={hub}
            machineId={session.machineId}
            provider={session.provider}
            sessionId={session.id}
            accountId={accountId || null}
            model={model}
            reasoning={reasoning}
            disabled={busy || disabled}
            onLoading={setLoading}
            onChange={(m, r) => {
              setModel(m);
              setReasoning(r);
              setError('');
            }}
          />
        )}
        <ErrorText error={error} />
        <button
          type="button"
          className="hub-button primary"
          disabled={busy || loading || disabled}
          onClick={async () => {
            setBusy(true);
            setError('');
            try {
              await hub.mutate(
                `/sessions/${session.id}`,
                {
                  model,
                  reasoning,
                  ...(accountId !== (session.accountId || '')
                    ? { accountId: accountId || null }
                    : {}),
                },
                'PATCH',
              );
              setOpen(false);
            } catch (e) {
              setError((e as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy ? t('Saving…') : t('Apply')}
        </button>
        <small className="model-catalog-note">{t('The selection applies to the following messages of this chat.')}</small>
      </PopoverContent>
    </Popover>
  );
}
