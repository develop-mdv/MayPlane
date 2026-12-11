'use client';

import { useLanguage } from '@/components/language';
import type { Translate } from '@/lib/i18n/translate.mjs';
import { WorkspaceSelect, type WorkspaceOption } from './workspace-select';
import { useEffect, useId, useState } from 'react';
import { Combobox } from '@base-ui/react/combobox';
import {
  ComboboxContent,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxList,
} from './ui/combobox';
import {
  ShieldCheck,
  ExternalLink,
  LoaderCircle,
  LogIn,
  Plus,
  ChevronDown,
  ChevronRight,
  Code2,
  Laptop,
  Monitor,
  MoreHorizontal,
  Pencil,
  Server,
  Sparkles,
  Terminal,
  Unplug,
  Trash2,
  UserRound,
} from 'lucide-react';
import type { AgentAccount, AgentProvider, AccountLogin, Hub } from '@/lib/hub';
import { providerNames, agentProviders } from '@/lib/hub';
import type { Workspace } from '@/lib/use-workspace';
import { Modal, Field, ErrorText, CopyButton, Submit } from './hub-ui';
import { ClaudeSubscription } from './claude-subscription';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from './ui/dropdown-menu';

type AuthField = {
  key: string;
  title: string;
  description?: string;
  type?: string;
  required?: boolean;
  hidden?: boolean;
  default?: string | boolean;
  placeholder?: string;
  options?: { value: string; label: string; description?: string }[];
  when?: { key: string; op: string; value: string }[];
};
type AuthMethod = {
  id: string;
  type: 'api' | 'oauth' | 'native';
  name: string;
  fields: AuthField[];
};
type AuthProvider = { id: string; name: string; methods: AuthMethod[] };
const labels = {
  connected: 'Connected',
  pending: 'Waiting for sign-in',
  disconnected: 'Disconnected',
  error: 'Sign-in required',
};

function accountChoices(
  t: Translate,
  accounts: AgentAccount[],
  provider: AgentProvider,
  value: string,
  defaultName?: string,
  allowNative = true,
): WorkspaceOption[] {
  const local =
    provider === 'claude'
      ? t('Subscription / machine profile')
      : t('Machine account');
  const choices: WorkspaceOption[] = [];
  if (defaultName !== undefined)
    choices.push({
      value: '__default',
      label: t('Machine default · {0}', defaultName || local),
    });
  if (allowNative) choices.push({ value: '', label: local });
  for (const account of accounts) {
    if (
      account.provider !== provider ||
      (account.status !== 'connected' && account.id !== value)
    )
      continue;
    choices.push({
      value: account.id,
      label: account.name,
      disabled: account.status !== 'connected',
      description: [
        account.email,
        account.status !== 'connected' && t(labels[account.status]),
      ]
        .filter(Boolean)
        .join(' · '),
    });
  }
  if (value && !choices.some((choice) => choice.value === value)) {
    choices.push({ value, label: t('Account unavailable'), disabled: true });
  }
  return choices;
}

export function AccountSelect({
  hub,
  provider,
  value,
  onChange,
  disabled = false,
  defaultName,
  allowNative = true,
}: {
  hub: Hub;
  provider: AgentProvider;
  value: string;
  onChange: (id: string) => void;
  disabled?: boolean;
  defaultName?: string;
  allowNative?: boolean;
}) {
  const { t } = useLanguage();
  const accounts = hub.data.accounts || [];
  const accountInputId = useId();
  return (
    <label htmlFor={accountInputId} className="hub-field account-select">
      <span>{t('Account')}</span>
      <WorkspaceSelect
        id={accountInputId}
        aria-label={t('Agent account')}
        value={value}
        disabled={disabled}
        onValueChange={onChange}
        options={accountChoices(
          t,
          accounts,
          provider,
          value,
          defaultName,
          allowNative,
        )}
      />
    </label>
  );
}

function AccountForm({
  hub,
  ws,
  initialProvider,
  account,
  onClose,
  onStarted,
}: {
  hub: Hub;
  ws: Workspace;
  initialProvider?: AgentProvider;
  account?: AgentAccount;
  onClose: () => void;
  onStarted: (a: AccountLogin) => void;
}) {
  const { t } = useLanguage();
  const [provider, setProvider] = useState<AgentProvider>(
      account?.provider || initialProvider || 'codex',
    ),
    [name, setName] = useState(account?.name || ''),
    [list, setList] = useState<AuthProvider[]>([]),
    [vendor, setVendor] = useState(account?.vendor || 'chatgpt'),
    [method, setMethod] = useState(''),
    [inputs, setInputs] = useState<Record<string, string | boolean>>({}),
    [key, setKey] = useState(''),
    [busy, setBusy] = useState(false),
    [loading, setLoading] = useState(true),
    [error, setError] = useState('');
  const vendorInputId = useId();
  const api = hub.api;
  const selected = list.find((v) => v.id === vendor),
    auth = selected?.methods.find((m) => m.id === method);
  const subscription = provider === 'claude' && method === 'subscription';
  function selectMethod(value: AuthMethod | undefined) {
    setMethod(value?.id || '');
    setInputs(
      Object.fromEntries(
        (value?.fields || [])
          .filter((f) => f.default !== undefined)
          .map((f) => [f.key, f.default!]),
      ),
    );
    setKey('');
  }
  useEffect(() => {
    let active = true;
    void api<{ providers: AuthProvider[] }>(
      `/hub/accounts/providers/${provider}`,
    )
      .then((result) => {
        if (!active) return;
        setList(result.providers);
        const chosen =
          result.providers.find(
            (v) =>
              v.id ===
              (account?.vendor ||
                (provider === 'codex' ? 'chatgpt' : 'openai')),
          ) || result.providers[0];
        setVendor(chosen?.id || '');
        selectMethod(
          chosen?.methods.find((m) => m.name === account?.methodName) ||
            (provider === 'claude'
              ? chosen?.methods.find((m) => m.id === 'subscription')
              : undefined) ||
            chosen?.methods.find(
              (m) => m.type === 'oauth' && /device|headless/.test(m.id),
            ) ||
            chosen?.methods.find((m) => m.type === 'oauth') ||
            chosen?.methods[0],
        );
        setLoading(false);
      })
      .catch((e) => {
        if (active) {
          setError(e.message);
          setLoading(false);
        }
      });
    return () => {
      active = false;
    };
  }, [api, provider, account?.vendor, account?.methodName]);
  const visible = (f: AuthField) =>
    !f.hidden &&
    (!f.when ||
      f.when.every((w) =>
        w.op === 'eq'
          ? inputs[w.key] === w.value
          : w.op === 'neq'
            ? inputs[w.key] !== w.value
            : true,
      ));
  return (
    <Modal
      title={account ? t('Re-entry') : t('Add an account')}
      description={
        provider === 'claude'
          ? t('Connect your subscription to the machine or save an API account.')
          : t('Connect a personal or work account once and choose it for your machines and chats.')
      }
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <form
        className="hub-form"
        onSubmit={async (e) => {
          e.preventDefault();
          if (subscription) return;
          setBusy(true);
          setError('');
          try {
            const result = await hub.mutate<AccountLogin>(
              account ? `/accounts/${account.id}/login` : '/accounts',
              {
                provider,
                name: name.trim(),
                vendor,
                method,
                inputs,
                ...(auth?.type === 'api' ? { apiKey: key } : {}),
              },
            );
            setKey('');
            onStarted(result);
          } catch (e) {
            setError((e as Error).message);
            setKey('');
          } finally {
            setBusy(false);
          }
        }}
      >
        {!account && !subscription && (
          <Field label={t('Account name')}>
            <input
              aria-label={t('Account name')}
              placeholder={t('Personal/Working')}
              required
              maxLength={80}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </Field>
        )}
        <Field label={t('Agent')}>
          <WorkspaceSelect
            aria-label={t('Account agent')}
            disabled={!!account || busy}
            value={provider}
            onValueChange={(choice) => {
              setProvider(choice as AgentProvider);
              setList([]);
              setLoading(true);
              setError('');
              setKey('');
            }}
            options={agentProviders.map((agent) => ({
              value: agent,
              label: providerNames[agent],
            }))}
          />
        </Field>
        {loading ? (
          <p className="hub-note">
            <LoaderCircle size={15} className="spin" />{' ' + t('Download the authorization methods from the agent.')}</p>
        ) : (
          <>
            {provider === 'claude' && (
              <p className="hub-note">{t('Sign in with your Claude subscription or add an Anthropic API key. You don\'t need a separate API balance to subscribe.')}</p>
            )}
            {provider === 'opencode' && (
              <div className="hub-field">
                <label htmlFor={vendorInputId}>{t('Provider')}</label>
                <Combobox.Root
                  items={list}
                  value={selected || null}
                  itemToStringLabel={(item) => item.name}
                  itemToStringValue={(item) => item.id}
                  filter={(item, query) =>
                    `${item.name} ${item.id}`
                      .toLowerCase()
                      .includes(query.trim().toLowerCase())
                  }
                  required
                  disabled={!!account || busy}
                  onValueChange={(item) => {
                    setVendor(item?.id || '');
                    selectMethod(
                      item?.methods.find(
                        (m) =>
                          m.type === 'oauth' && /device|headless/.test(m.id),
                      ) ||
                        item?.methods.find((m) => m.type === 'oauth') ||
                        item?.methods[0],
                    );
                  }}
                >
                  <div className="workspace-provider-input">
                    <Combobox.Input
                      id={vendorInputId}
                      placeholder={t('Find a provider…')}
                    />
                    <Combobox.Trigger aria-label={t('Show the providers')}>
                      <ChevronDown size={15} />
                    </Combobox.Trigger>
                  </div>
                  <ComboboxContent className="workspace-select-popup">
                    <ComboboxEmpty>{t('Providers not found')}</ComboboxEmpty>
                    <ComboboxList>
                      {(item: AuthProvider) => (
                        <ComboboxItem key={item.id} value={item}>
                          {item.name}
                        </ComboboxItem>
                      )}
                    </ComboboxList>
                  </ComboboxContent>
                </Combobox.Root>
              </div>
            )}
            <Field label={t('Connection method')}>
              <WorkspaceSelect
                aria-label={t('Connection method')}
                required
                disabled={busy || !selected}
                value={method}
                onValueChange={(choice) =>
                  selectMethod(selected?.methods.find((m) => m.id === choice))
                }
                options={[
                  { value: '', label: t('Choose a method'), disabled: true },
                  ...(selected?.methods || []).map((m) => ({
                    value: m.id,
                    label: m.name,
                  })),
                ]}
              />
            </Field>
            {subscription && (
              <ClaudeSubscription
                hub={hub}
                machines={ws.data.servers}
                onUse={async (machineId) => {
                  await ws.action(
                    `/hub/machines/${machineId}/agents/claude/subscription`,
                    { confirm: true },
                  );
                  await hub.refresh();
                  onClose();
                }}
              />
            )}
            {auth?.fields.filter(visible).map((f) => (
              <Field key={f.key} label={f.title} hint={f.description}>
                {f.options?.length ? (
                  <WorkspaceSelect
                    aria-label={f.title}
                    required={f.required}
                    disabled={busy}
                    value={String(inputs[f.key] || '')}
                    onValueChange={(choice) =>
                      setInputs((x) => ({ ...x, [f.key]: choice }))
                    }
                    options={[
                      { value: '', label: t('Select a value'), disabled: true },
                      ...f.options,
                    ]}
                  />
                ) : (
                  <input
                    aria-label={f.title}
                    required={f.required}
                    disabled={busy}
                    placeholder={f.placeholder}
                    value={String(inputs[f.key] || '')}
                    onChange={(e) =>
                      setInputs((x) => ({ ...x, [f.key]: e.target.value }))
                    }
                  />
                )}
              </Field>
            ))}
            {auth?.type === 'api' && (
              <Field
                label={t('API key')}
                hint={t('The key is stored in encrypted storage and is not returned to the browser.')}
              >
                <input
                  aria-label={t('account API key')}
                  type="password"
                  autoComplete="off"
                  required
                  value={key}
                  onChange={(e) => setKey(e.target.value)}
                  disabled={busy}
                />
              </Field>
            )}
          </>
        )}
        {!subscription && (
          <p className="hub-note">
            <ShieldCheck size={16} />{' ' + t('Sign in to a separate profile. Your Codex or OpenCode account outside the panel is unchanged.')}</p>
        )}
        <ErrorText error={error} />
        <div className="form-actions">
          <button
            className="hub-button"
            type="button"
            onClick={onClose}
            disabled={busy}
          >{t('Cancel')}</button>
          {!subscription && (
            <Submit busy={busy || loading || !method}>
              {auth?.type === 'api'
                ? t('Save your account')
                : t('Go to authorization')}
            </Submit>
          )}
        </div>
      </form>
    </Modal>
  );
}

function LoginDialog({
  hub,
  initial,
  onClose,
  onRetry,
}: {
  hub: Hub;
  initial: AccountLogin;
  onClose: () => void;
  onRetry: (a: AgentAccount) => void;
}) {
  const { t } = useLanguage();
  const [data, setData] = useState(initial),
    [error, setError] = useState(''),
    [code, setCode] = useState(''),
    [busy, setBusy] = useState(false);
  const api = hub.api;
  const refresh = hub.refresh;
  useEffect(() => {
    let active = true,
      inFlight = false;
    const poll = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const a = await api<AccountLogin>(`/hub/accounts/${initial.id}`);
        if (active) {
          setData(a);
          setError('');
          if (a.status === 'connected') {
            await refresh();
            onClose();
          }
        }
      } catch (e) {
        if (active) setError((e as Error).message);
      } finally {
        inFlight = false;
      }
    };
    void poll();
    const timer = setInterval(poll, 2000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [api, initial.id, refresh, onClose]);
  return (
    <Modal
      title={t('Sign in · {0}', data.name)}
      description={`${providerNames[data.provider]}${data.provider === 'opencode' ? ` · ${data.vendor}` : ''}`}
      onClose={onClose}
    >
      <div className="account-login-content">
        {data.status === 'pending' && data.login ? (
          <>
            <p>{t('Open the provider’s page and complete the login to the desired personal or work account.')}</p>
            {data.login.userCode && (
              <div className="account-device-code">
                <code>{data.login.userCode}</code>
                <CopyButton value={data.login.userCode} />
              </div>
            )}
            {data.login.instructions && (
              <div className="account-login-instructions">
                <p>{data.login.instructions}</p>
                <CopyButton
                  value={data.login.instructions}
                  label={t('Copy the instructions')}
                />
              </div>
            )}
            <a
              className="hub-button primary"
              href={data.login.url}
              target="_blank"
              rel="noreferrer"
            >{t('Open authorization') + ' '}<ExternalLink size={15} />
            </a>
            {data.login.mode === 'code' && (
              <form
                className="hub-form"
                onSubmit={async (e) => {
                  e.preventDefault();
                  setBusy(true);
                  try {
                    const next = await hub.mutate<AccountLogin>(
                      `/accounts/${data.id}/complete`,
                      { code },
                    );
                    setCode('');
                    setData(next);
                  } catch (e) {
                    setError((e as Error).message);
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                <Field label={t('Authorization code')}>
                  <input
                    aria-label={t('Authorization code')}
                    value={code}
                    onChange={(e) => setCode(e.target.value)}
                    required
                    autoComplete="off"
                  />
                </Field>
                <Submit busy={busy}>{t('Finish sign-in')}</Submit>
              </form>
            )}
            <p className="hub-note">
              <LoaderCircle size={14} className="spin" />{' ' + t('We are waiting for confirmation. The account will appear automatically.')}</p>
            <button
              type="button"
              className="text-button"
              onClick={async () => {
                await hub.mutate(`/accounts/${data.id}/cancel`);
                onClose();
              }}
            >{t('Cancel sign-in')}</button>
          </>
        ) : (
          <>
            <ErrorText
              error={data.error || t('Authorization completed or revoked.')}
            />
            <button className="hub-button" onClick={() => onRetry(data)}>{t('Retry sign-in')}</button>
          </>
        )}
        <ErrorText error={error} />
      </div>
    </Modal>
  );
}

const providerIcons = { codex: Terminal, opencode: Code2, claude: Sparkles };

function MachineDefaults({ hub, ws }: { hub: Hub; ws: Workspace }) {
  const { t } = useLanguage();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const accounts = hub.data.accounts || [];
  async function save(
    machineId: string,
    machineName: string,
    provider: AgentProvider,
    accountId: string,
  ) {
    setSaving(true);
    setError('');
    setNotice('');
    try {
      await ws.action(`/hub/machines/${machineId}/agents/${provider}/account`, {
        accountId: accountId || null,
      });
      setNotice(t('Saved {1} for {0}', machineName, providerNames[provider]));
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setSaving(false);
    }
  }
  return (
    <section className="settings-section">
      <header className="settings-section-heading">
        <div>
          <h2>{t('Machine accounts')}</h2>
          <p>{t('Default accounts for new chats. Open chats save choice.')}</p>
        </div>
      </header>
      <div className="settings-surface">
        <table
          className="settings-machine-table"
          aria-label={t('Default accounts on machines')}
        >
          <thead>
            <tr>
              <th scope="col">{t('Machine')}</th>
              {agentProviders.map((p) => (
                <th scope="col" key={p}>
                  {providerNames[p]}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {ws.data.servers.map((m) => {
              const Icon =
                m.transport === 'local'
                  ? Monitor
                  : m.transport === 'connector'
                    ? Laptop
                    : Server;
              return (
                <tr key={m.id}>
                  <th scope="row">
                    <div className="machine-default-name">
                      <Icon size={18} aria-hidden="true" />
                      <div>
                        <strong>{m.name}</strong>
                        <small>
                          {m.transport === 'local'
                            ? t('Panel host')
                            : m.transport === 'connector'
                              ? t('Connector')
                              : 'SSH'}
                        </small>
                      </div>
                    </div>
                  </th>
                  {agentProviders.map((p) => {
                    const value = m.agentAccounts?.[p] || '';
                    const options = accountChoices(t, accounts, p, value);
                    return (
                      <td key={p}>
                        <span
                          className="mobile-provider-name"
                          aria-hidden="true"
                        >
                          {providerNames[p]}
                        </span>
                        {options.length > 1 ? (
                          <WorkspaceSelect
                            aria-label={`${providerNames[p]} · ${m.name}`}
                            value={value}
                            options={options}
                            disabled={saving || !ws.connection}
                            onValueChange={(id) => save(m.id, m.name, p, id)}
                          />
                        ) : (
                          <span
                            className="machine-profile"
                            title={options[0].label}
                          >
                            {p === 'claude'
                              ? t('Claude profile on this machine')
                              : options[0].label}
                          </span>
                        )}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <ErrorText error={error} />
      <output className="settings-feedback">
        {saving ? t('Save the choice…') : notice}
      </output>
    </section>
  );
}

export function AccountsSettings({ hub, ws }: { hub: Hub; ws: Workspace }) {
  const { t } = useLanguage();
  const [form, setForm] = useState<AgentAccount | 'new' | 'claude' | null>(
      null,
    ),
    [login, setLogin] = useState<AccountLogin | null>(null),
    [renaming, setRenaming] = useState<AgentAccount | null>(null),
    [deleting, setDeleting] = useState<AgentAccount | null>(null),
    [dialogError, setDialogError] = useState(''),
    [notice, setNotice] = useState(''),
    [name, setName] = useState(''),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const accounts = hub.data.accounts || [];
  const linkedChats = deleting
    ? hub.data.sessions.filter((s) => s.accountId === deleting.id)
    : [];
  const linkedMachines = deleting
    ? ws.data.servers.filter(
        (m) => m.agentAccounts?.[deleting.provider] === deleting.id,
      )
    : [];
  const hasActiveChats = linkedChats.some((s) =>
    ['connecting', 'running', 'approval'].includes(s.status),
  );
  async function openLogin(account: AgentAccount) {
    setError('');
    if (account.status !== 'pending') {
      setForm(account);
      return;
    }
    try {
      setLogin(await hub.api<AccountLogin>(`/hub/accounts/${account.id}`));
    } catch (reason) {
      setError((reason as Error).message);
    }
  }
  async function disconnect(account: AgentAccount) {
    setBusy(true);
    setError('');
    try {
      await hub.mutate(`/accounts/${account.id}`, {}, 'DELETE');
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const hasAssignments = ws.data.servers.some((machine) =>
    agentProviders.some((provider) => machine.agentAccounts?.[provider]),
  );
  return (
    <>
      <section className="settings-section">
        <header className="settings-section-heading">
          <h2>{t('Saved accounts')}</h2>
          <button
            type="button"
            className="hub-button primary"
            disabled={!ws.connection}
            aria-label={t('Add an account')}
            onClick={() => setForm('new')}
          >
            <Plus size={16} />
            <span>{t('Add')}<span className="settings-add-object">{' ' + t('account')}</span>
            </span>
          </button>
        </header>
        <div className="settings-surface">
          {!hub.ready && hub.error ? (
            <div className="settings-empty">
              <ErrorText error={hub.error} />
            </div>
          ) : !hub.ready && ws.connection ? (
            <output className="settings-empty">{t('Loading accounts…')}</output>
          ) : !accounts.length ? (
            <div className="settings-empty">
              <span className="settings-row-icon">
                <UserRound size={20} />
              </span>
              <div>
                <h3>{t('No saved accounts yet')}</h3>
                <p>{t('Add an agent account to select it in chat rooms and on machines.')}</p>
              </div>
            </div>
          ) : (
            accounts.map((a) => {
              const Icon = providerIcons[a.provider];
              return (
                <article key={a.id} className="settings-account">
                  <div className="settings-account-row">
                    <span
                      className={`settings-row-icon provider-${a.provider}`}
                    >
                      <Icon size={19} />
                    </span>
                    <div className="settings-account-identity">
                      <h3>{a.name}</h3>
                      <p>
                        {[
                          providerNames[a.provider],
                          a.provider === 'opencode' && a.vendor,
                          a.email,
                          a.planType,
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </p>
                    </div>
                    <span className={`account-state ${a.status}`}>
                      <i aria-hidden="true" />
                      {t(labels[a.status])}
                    </span>
                    {a.status !== 'connected' && (
                      <button
                        className="hub-button account-login-action"
                        disabled={busy || !ws.connection}
                        onClick={() => void openLogin(a)}
                      >
                        {a.status === 'pending'
                          ? t('Continue signing in')
                          : t('Connect')}
                      </button>
                    )}
                    <DropdownMenu>
                      <DropdownMenuTrigger
                        className="icon-button account-menu-trigger"
                        aria-label={t('Actions for {0}', a.name)}
                        title={t('Account actions')}
                      >
                        <MoreHorizontal size={18} />
                      </DropdownMenuTrigger>
                      <DropdownMenuContent
                        className="workspace-menu"
                        align="end"
                      >
                        {a.status === 'connected' && (
                          <DropdownMenuItem
                            disabled={busy}
                            onClick={() => void openLogin(a)}
                          >
                            <LogIn />{t('Sign in again')}</DropdownMenuItem>
                        )}
                        <DropdownMenuItem
                          disabled={busy}
                          onClick={() => {
                            setDialogError('');
                            setName(a.name);
                            setRenaming(a);
                          }}
                        >
                          <Pencil />{t('Rename')}</DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem
                          disabled={busy || a.status === 'disconnected'}
                          onClick={() => void disconnect(a)}
                        >
                          <Unplug />{t('Disconnect')}</DropdownMenuItem>
                        <DropdownMenuItem
                          variant="destructive"
                          disabled={busy}
                          onClick={() => {
                            setDialogError('');
                            setDeleting(a);
                          }}
                        >
                          <Trash2 />{t('Delete the account')}</DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>
                  <ErrorText error={a.error || ''} />
                  {!!a.pendingCleanup && (
                    <p className="model-catalog-note">{t('Removal of access from') + ' '}{a.pendingCleanup}{' ' + t('the profiles of the machines will be completed after they are connected.')}</p>
                  )}
                </article>
              );
            })
          )}
          <div className="settings-subscription">
            <span className="settings-row-icon provider-claude">
              <Sparkles size={19} />
            </span>
            <div>
              <h3>{t('Subscription by Claude')}</h3>
              <p>{t('Entrance to Claude on the selected machine without an API key.')}</p>
            </div>
            <button
              type="button"
              className="hub-button"
              aria-label={t('Connect to a Claude subscription')}
              disabled={!ws.connection}
              onClick={() => setForm('claude')}
            >{t('Connect') + ' '}<ChevronRight size={15} />
            </button>
          </div>
        </div>
        <ErrorText error={error} />
        {notice && <output className="settings-feedback">{notice}</output>}
      </section>
      {ws.data.servers.length > 0 &&
        (hasAssignments || accounts.some((a) => a.status === 'connected')) && (
          <MachineDefaults hub={hub} ws={ws} />
        )}
      {form && (
        <AccountForm
          hub={hub}
          ws={ws}
          initialProvider={form === 'claude' ? 'claude' : undefined}
          account={typeof form === 'object' ? form : undefined}
          onClose={() => setForm(null)}
          onStarted={(a) => {
            setForm(null);
            void hub.refresh();
            if (a.status === 'pending') setLogin(a);
          }}
        />
      )}
      {login && (
        <LoginDialog
          hub={hub}
          initial={login}
          onClose={() => setLogin(null)}
          onRetry={(a) => {
            setLogin(null);
            setForm(a);
          }}
        />
      )}
      {renaming && (
        <Modal
          title={t('Account name')}
          onClose={() => {
            if (!busy) setRenaming(null);
          }}
        >
          <form
            className="hub-form"
            onSubmit={async (e) => {
              e.preventDefault();
              setBusy(true);
              setDialogError('');
              try {
                await hub.mutate(`/accounts/${renaming.id}`, { name }, 'PATCH');
                setRenaming(null);
              } catch (e) {
                setDialogError((e as Error).message);
              } finally {
                setBusy(false);
              }
            }}
          >
            <Field label={t('Name')}>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                maxLength={80}
                required
              />
            </Field>
            <ErrorText error={dialogError} />
            <div className="form-actions">
              <button
                type="button"
                className="hub-button"
                disabled={busy}
                onClick={() => setRenaming(null)}
              >{t('Cancel')}</button>
              <Submit
                busy={busy}
                disabled={!name.trim() || name.trim() === renaming.name}
              >{t('Save')}</Submit>
            </div>
          </form>
        </Modal>
      )}
      {deleting && (
        <Modal
          title={t('Delete the account?')}
          description={t('“{0}” will be removed from MayPlane.', deleting.name)}
          onClose={() => {
            if (!busy) setDeleting(null);
          }}
        >
          <p className="hub-note">{t('The account record and the stored keys or tokens will be removed from the panel, and you will need to add the account again to reuse.')}</p>
          <p className="hub-note">{t('Chats and their history will be preserved')}{linkedChats.length ? ` (${linkedChats.length})` : ''}{t('In the linked chat rooms, you will need to select another account, projects, files and an account with the provider will be saved.')}</p>
          {linkedMachines.length > 0 && (
            <p className="hub-note">{t('Nana') + ' '}{linkedMachines.length}{' ' + t('in the case of machines, this account will no longer be selected by default. New chats will use the profile of the machine.')}</p>
          )}
          <p className="hub-note">{t('Copies of access in individual chat profiles will be cleared in the background. For inaccessible machines, cleaning will continue once connected.')}</p>
          {hasActiveChats && (
            <p className="model-catalog-note">{t('First, terminate or stop the active chats of this account.')}</p>
          )}
          <ErrorText error={dialogError} />
          <div className="form-actions">
            <button
              type="button"
              className="hub-button"
              disabled={busy}
              onClick={() => setDeleting(null)}
            >{t('Cancel')}</button>
            <button
              type="button"
              className="hub-button danger"
              disabled={busy || hasActiveChats}
              onClick={async () => {
                setBusy(true);
                setDialogError('');
                try {
                  const result = await ws.action<{ pendingCleanup: number }>(
                    `/hub/accounts/${deleting.id}/remove`,
                    { confirm: true },
                    'DELETE',
                  );
                  setDeleting(null);
                  setNotice(
                    result.pendingCleanup
                      ? t('Account deleted. MayPlane is still removing credential copies from machines in the background.')
                      : t('Account deleted. Chat history saved.'),
                  );
                  await hub.refresh();
                } catch (e) {
                  setDialogError((e as Error).message);
                } finally {
                  setBusy(false);
                }
              }}
            >
              <Trash2 size={14} /> {busy ? t('Removal…') : t('Delete the account')}
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}
