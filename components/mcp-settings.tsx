'use client';

import { useState } from 'react';
import { ArrowRight, Check, Globe, KeyRound, LoaderCircle, Plug, Plus, Server, ShieldCheck } from 'lucide-react';
import type { Server as Machine } from '@/lib/domain';
import type { Hub } from '@/lib/hub';
import {
  activeRelayUrl,
  useMcp,
  type McpCategory,
  type McpConnection,
  type McpMode,
  type McpOAuthSession,
  type McpRule,
  type McpSnapshot,
} from '@/lib/mcp';
import { CopyButton, ErrorText, Field, Modal, Submit } from './hub-ui';
import { useLanguage } from './language';
import { AgentPolicies, AgentPolicySummary, initialAgentPolicies, readAgentPolicies } from './mcp-agent-policies';
import { WorkspaceSelect } from './workspace-select';

const modes = {
  read: 'Read only',
  ask: 'Ask for approval',
  safe: 'Allow project registration',
  custom: 'Custom rules',
};
const descriptions = {
  read: 'Changes are blocked. Logs and chat content require your approval.',
  ask: 'Review changes, agent tasks, logs and chat content before they are shared or executed.',
  safe: 'Register and rename project folders in the panel automatically. All other changes, logs and chat content require approval.',
  custom: 'Choose a rule for each operation. Server edits and SSH commands always require approval if enabled.',
};
const categories: Record<McpCategory, string> = {
  logs: 'Read service logs',
  chats: 'Read chat content',
  projects: 'Register and rename projects',
  services: 'Manage services',
  machines: 'Edit servers and run SSH commands',
  delegate: 'Delegate tasks to agents',
};
const rules = { deny: 'Blocked', ask: 'Ask me', auto: 'Allow automatically' };
const categoryIds = Object.keys(categories) as McpCategory[];
const modeIds = Object.keys(modes) as McpMode[];
const ruleIds = Object.keys(rules) as McpRule[];
const expires = [
  ['30', '30 minutes'],
  ['1440', '24 hours'],
  ['43200', '30 days'],
  ['0', 'No expiration'],
];

function DelegationOptions({ allow, onChange, busy }: {
  allow: boolean;
  onChange?: (allow: boolean) => void;
  busy?: boolean;
}) {
  const { t } = useLanguage();
  return (
    <div className="mcp-delegation">
      <p className="mcp-warning">{t('Clients can list models, start, continue and stop their tasks without asking. Tasks can incur costs and change files. MayPlane may copy agent credentials to the selected servers.')}</p>
      {onChange && (
        <label className="mcp-check">
          <input type="checkbox" checked={allow} disabled={busy}
            onChange={(event) => onChange(event.target.checked)} />
          {t('Let the MCP client enable auto-approve for one agent turn')}
        </label>
      )}
      {allow && (
        <>
          <p>{t('The client must send autoApproveTurn: true with each task or message. Otherwise the agent asks as usual.')}</p>
          <p className="mcp-warning">{t('One-time approvals can include external tools. Even in read-only mode, commands can run outside the sandbox with the machine user’s permissions. MayPlane SSH tools still require approval.')}</p>
        </>
      )}
    </div>
  );
}

function AccessSummary({ connection, machines, hub }: { connection: McpConnection; machines: Machine[]; hub: Hub }) {
  const { t, locale } = useLanguage();
  const automatic = connection.rules.delegate === 'auto';
  return (
    <div className="mcp-access">
      <p><Server size={15} />{connection.machineIds.map((id) =>
        machines.find((machine) => machine.id === id)?.name || t('Removed server')).join(', ')}</p>
      <p>{t('Server metrics, projects and service cards on these servers are visible to the client.')}</p>
      {!connection.oauthClients && connection.oauthClient && (
        <div className="mcp-uri">
          <span>OAuth · <bdi>{connection.oauthClient.name}</bdi></span>
          <code dir="ltr">{connection.oauthClient.redirectUri}</code>
        </div>
      )}
      <dl>
        {categoryIds.map((key) => (
          <div key={key}>
            <dt>{t(categories[key])}</dt>
            <dd className={'mcp-rule ' + connection.rules[key]}>{t(rules[connection.rules[key]])}</dd>
          </div>
        ))}
        {automatic && (
          <div>
            <dt>{t('Who can enable auto-approve')}</dt>
            <dd className={'mcp-rule ' + (connection.allowAgentAutoApprove ? 'auto' : 'ask')}>
              {t(connection.allowAgentAutoApprove ? 'Owner and client' : 'Owner only')}
            </dd>
          </div>
        )}
      </dl>
      {automatic && <DelegationOptions allow={!!connection.allowAgentAutoApprove} />}
      {connection.rules.delegate !== 'deny' && (
        <AgentPolicySummary policies={connection.agentPolicies} machines={machines} accounts={hub.data.accounts || []} />
      )}
      <p>{connection.expiresAt ? t('Expires {0}', new Date(connection.expiresAt).toLocaleString(locale)) : t('No expiration')}</p>
    </div>
  );
}

function OAuthSessions({ connection, date, onRevoke }: {
  connection: McpConnection;
  date: (value: string) => string;
  onRevoke: (session: McpOAuthSession) => void;
}) {
  const { t } = useLanguage();
  const sessions = connection.oauthClients;
  if (!sessions?.length) return null;
  return (
    <div className="mcp-sessions">
      <h3>{t('OAuth sessions')} <span className="heading-count">{sessions.length}</span></h3>
      {sessions.map((session) => {
        const expiresAt = session.expiresAt || (session.offlineAccess ? connection.expiresAt : session.accessExpiresAt);
        return (
          <div className="mcp-session" key={session.id}>
            <div className="mcp-line">
              <strong><bdi>{session.name}</bdi></strong>
              <span className={'mcp-status ' + (session.offlineAccess ? 'completed' : 'pending')}>
                {session.offlineAccess ? t('Automatic renewal') : t('No automatic renewal')}
              </span>
            </div>
            <p><bdi dir="ltr">{new URL(session.redirectUri).origin}</bdi> · <bdi dir="ltr">{session.id.slice(0, 8)}</bdi></p>
            <p>{expiresAt ? t('Expires {0}', date(expiresAt)) : t('Until revoked')}</p>
            <p>{session.lastUsedAt ? t('Last used {0}', date(session.lastUsedAt)) : t('No activity recorded')}</p>
            <details>
              <summary>{t('Session details')}</summary>
              {session.createdAt && <p>{t('Authorized {0}', date(session.createdAt))}</p>}
              <div className="mcp-uri"><span>{t('Return address')}</span><code dir="ltr">{session.redirectUri}</code></div>
              <div className="mcp-uri"><span>{t('MCP server')}</span><code dir="ltr">{session.resource}</code></div>
            </details>
            <button type="button" className="hub-button danger" onClick={() => onRevoke(session)}>
              {t('Revoke session')}
            </button>
          </div>
        );
      })}
    </div>
  );
}

function CopyValue({ value, label, secret = false }: { value: string; label: string; secret?: boolean }) {
  const [visible, setVisible] = useState(!secret);
  const { t } = useLanguage();
  return (
    <div className="mcp-copy">
      <input type={visible ? 'text' : 'password'} readOnly value={value}
        aria-label={label} spellCheck={false} autoComplete="off" onFocus={(event) => event.target.select()} />
      {secret && (
        <button type="button" className="text-button" onClick={() => setVisible(!visible)}>
          {visible ? t('Hide') : t('Show')}
        </button>
      )}
      <CopyButton value={value} label={t('Copy {0}', label)} />
    </div>
  );
}

type NewConnection = { connection: McpConnection; token: string };

function DelegationForm({ connection, hub, machines, onClose, onSaved }: {
  connection: McpConnection;
  hub: Hub;
  machines: Machine[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t } = useLanguage();
  const [delegate, setDelegate] = useState(connection.rules.delegate);
  const [allow, setAllow] = useState(!!connection.allowAgentAutoApprove);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const changed = delegate !== connection.rules.delegate || allow !== !!connection.allowAgentAutoApprove;
  return (
    <Modal title={t('Agent task settings')} onClose={() => { if (!busy) onClose(); }}
      description={t('Changes apply immediately to this connection’s token and every linked OAuth session.')}>
      <form className="hub-form mcp-form" onSubmit={async (event) => {
        event.preventDefault();
        if (busy || !changed) return;
        setBusy(true);
        setError('');
        try {
          await hub.api('/hub/mcp/connections/' + encodeURIComponent(connection.id) + '/delegation', 'POST', {
            delegate,
            allowAgentAutoApprove: delegate === 'auto' && allow,
            expectedRevision: connection.delegationRevision ?? 0,
          });
          onSaved();
        } catch (reason) {
          setError((reason as Error).message);
          setBusy(false);
        }
      }}>
        <div className="mcp-policy-summary">
          <strong><bdi>{connection.name}</bdi></strong>
          <p><bdi>{connection.machineIds.map((id) =>
            machines.find((machine) => machine.id === id)?.name || t('Removed server')).join(', ')}</bdi></p>
          <AgentPolicySummary policies={connection.agentPolicies} machines={machines} accounts={hub.data.accounts || []} />
        </div>
        <Field label={t(categories.delegate)}>
          <WorkspaceSelect value={delegate} aria-label={t(categories.delegate)} disabled={busy}
            options={ruleIds.filter((rule) => rule !== 'deny').map((value) => ({ value, label: t(rules[value]) }))}
            onValueChange={(rule) => { setDelegate(rule as McpRule); setAllow(false); }} />
        </Field>
        {delegate === 'auto' && <DelegationOptions allow={allow} onChange={setAllow} busy={busy} />}
        {changed && <p className="mcp-warning">{t('Saving closes pending agent task requests and turns off auto-approve for active turns on this connection.')}</p>}
        <ErrorText error={error} />
        <div className="form-actions">
          <button type="button" className="hub-button" disabled={busy} onClick={onClose}>{t('Cancel')}</button>
          <Submit busy={busy} disabled={!changed}>{t('Save changes')}</Submit>
        </div>
      </form>
    </Modal>
  );
}

function ConnectionForm({
  initial, hub, machines, onClose, onCreated,
}: {
  initial?: McpConnection;
  hub: Hub;
  machines: Machine[];
  onClose: () => void;
  onCreated: (result: NewConnection) => void;
}) {
  const { t } = useLanguage();
  const [name, setName] = useState('');
  const [selected, setSelected] = useState(initial?.machineIds || []);
  const [mode, setMode] = useState<McpMode>(initial?.mode || 'read');
  const [access, setAccess] = useState<McpConnection['rules']>(initial?.rules || {
    logs: 'ask', chats: 'ask', projects: 'ask', services: 'ask', machines: 'ask', delegate: 'ask',
  });
  const [ttl, setTtl] = useState('0');
  // Copying rules to another client must not silently grant command approval.
  const [allow, setAllow] = useState(false);
  const [policies, setPolicies] = useState(() => initialAgentPolicies(initial?.agentPolicies));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const ids = machines.map((machine) => machine.id).filter((id) => selected.includes(id));
  const all = ids.length === machines.length;
  const autoContent = mode === 'custom' && (access.logs === 'auto' || access.chats === 'auto');
  const delegate = mode !== 'read' && (mode !== 'custom' || access.delegate !== 'deny');
  const allowedMachines = machines.filter((m) => ids.includes(m.id));
  const agentAccess = delegate ? readAgentPolicies(policies, allowedMachines, hub.data.accounts || []) : undefined;
  return (
    <Modal title={t('New MCP connection')} onClose={() => { if (!busy) onClose(); }}
      description={t('OAuth clients can share a connection. Create separate connections to give them different permissions.')}>
      <form className="hub-form mcp-form" onSubmit={async (event) => {
        event.preventDefault();
        if (busy || !ids.length || !name.trim() || agentAccess?.error) return;
        setBusy(true);
        setError('');
        try {
          const result = await hub.api<NewConnection>('/hub/mcp/connections', 'POST', {
            name: name.trim(), mode, machineIds: ids, rules: access, expiresIn: Number(ttl),
            agentPolicies: agentAccess?.policies || [],
            allowAgentAutoApprove: mode === 'custom' && access.delegate === 'auto' && allow,
          });
          onCreated(result);
        } catch (reason) {
          setError((reason as Error).message);
          setBusy(false);
        }
      }}>
        <Field label={t('Connection name')}>
          <input required autoComplete="off" value={name} onChange={(event) => setName(event.target.value)}
            maxLength={64} placeholder={t('For example, Claude Desktop')} />
        </Field>
        <fieldset className="mcp-machines">
          <legend>{t('Servers')}</legend>
          {!!machines.length && (
            <button type="button" className="text-button" onClick={() =>
              setSelected(all ? [] : machines.map((machine) => machine.id))}>
              {all ? t('Clear selection') : t('Select all')}
            </button>
          )}
          <div>
            {machines.map((machine) => (
              <label className="mcp-check" key={machine.id}>
                <input type="checkbox" checked={ids.includes(machine.id)} onChange={(event) =>
                  setSelected(event.target.checked ? [...ids, machine.id] : ids.filter((id) => id !== machine.id))} />
                <span>{machine.name} <small>{machine.transport === 'local' ? t('Local') :
                  machine.transport === 'connector' ? t('Connector') : machine.host}</small></span>
              </label>
            ))}
          </div>
          <p>{machines.length ? t('Server metrics, projects and service cards on these servers are visible to the client.')
            : t('Add a server before creating a connection.')}</p>
        </fieldset>
        <Field label={t('Autonomy')} hint={t(descriptions[mode])}>
          <WorkspaceSelect value={mode} aria-label={t('Autonomy')}
            options={modeIds.map((value) => ({ value, label: t(modes[value]) }))}
            onValueChange={(value) => { setMode(value as McpMode); setAllow(false); }} />
        </Field>
        {mode === 'custom' && (
          <div className="mcp-rules">
            {categoryIds.map((key) => (
              <Field key={key} label={t(categories[key])}>
                <WorkspaceSelect aria-label={t(categories[key])} value={access[key]}
                  options={ruleIds.filter((rule) => rule !== 'auto' || key !== 'machines')
                    .map((value) => ({ value, label: t(rules[value]) }))}
                  onValueChange={(rule) => {
                    if (key === 'delegate') setAllow(false);
                    setAccess({ ...access, [key]: rule });
                  }} />
              </Field>
            ))}
            {access.delegate === 'auto' && <DelegationOptions allow={allow} onChange={setAllow} busy={busy} />}
            {autoContent && <p className="mcp-warning">{t('Logs or chats may contain sensitive data. Automatic access shares it with the external client and its AI provider without another prompt.')}</p>}
            {access.services === 'auto' && <p className="mcp-warning">{t('The client can interrupt services without another prompt.')}</p>}
          </div>
        )}
        {delegate && (
          <>
            <AgentPolicies hub={hub} machines={allowedMachines} settings={policies} onChange={setPolicies} />
            <ErrorText error={agentAccess?.error || ''} />
          </>
        )}
        <Field label={t('Access duration')}
          hint={ttl === '0' ? t('This connection stays active until you revoke it. You can turn on automatic renewal when signing in with OAuth.') : undefined}>
          <WorkspaceSelect value={ttl} aria-label={t('Access duration')}
            options={expires.map(([value, label]) => ({ value, label: t(label) }))} onValueChange={setTtl} />
        </Field>
        <ErrorText error={error} />
        <div className="form-actions">
          <button type="button" disabled={busy} className="hub-button" onClick={onClose}>{t('Cancel')}</button>
          <Submit busy={busy} disabled={!ids.length || !name.trim() || !!agentAccess?.error}>{t('Create connection')}</Submit>
        </div>
      </form>
    </Modal>
  );
}

// Polling must invalidate the selection if another tab changes delegation
// while the owner is reading the OAuth consent screen.
const consentKey = (connection: McpConnection) =>
  connection.id + ':' + (connection.delegationRevision ?? 0);

function Consent({
  hub, oauth, connections, machines, onDismiss, onNew, selected, onSelect,
}: {
  hub: Hub;
  oauth: NonNullable<McpSnapshot['oauth']>;
  connections: McpConnection[];
  machines: Machine[];
  onDismiss: () => void;
  onNew: () => void;
  selected: string;
  onSelect: (id: string) => void;
}) {
  const { t, locale } = useLanguage();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [renew, setRenew] = useState(true);
  const allowRefresh = oauth.canRefresh === true && renew;
  const connection = connections.find((entry) => consentKey(entry) === selected);
  const client = new URL(oauth.redirectUri);
  async function decide(allow: boolean) {
    if (busy || (allow && !connection)) return;
    setBusy(true);
    setError('');
    try {
      const result = await hub.api<{redirectUri: string}>('/hub/mcp/authorize', 'POST', {
        id: oauth.id, connectionId: connection?.id, allow, allowRefresh: allow && allowRefresh,
        delegationRevision: connection?.delegationRevision ?? 0,
      });
      if (!allow) return onDismiss();
      const redirect = new URL(result.redirectUri);
      if (redirect.origin !== client.origin || redirect.pathname !== client.pathname ||
        !['http:', 'https:'].includes(redirect.protocol)) throw new Error(t('The return address changed.'));
      window.location.assign(redirect.href);
    } catch (reason) {
      setError((reason as Error).message);
      setBusy(false);
    }
  }
  return (
    <section className="settings-section">
      <header className="settings-section-heading">
        <h2>{t('Authorize an MCP client')}</h2>
      </header>
      <div className="settings-surface mcp-consent">
        <h3><bdi>{oauth.name}</bdi></h3>
        <p>{t('The client supplied this name. Only continue if you started this request and recognize the return address.')}</p>
        <div className="mcp-uri"><span>{t('Return address')}</span><code dir="ltr">{oauth.redirectUri}</code></div>
        <div className="mcp-uri"><span>{t('MCP server')}</span><code dir="ltr">{oauth.resource}</code></div>
        {!!connections.length && (
          <Field label={t('Permissions to grant')}>
            <WorkspaceSelect value={connection ? selected : ''} aria-label={t('Permissions to grant')}
              placeholder={t('Select a connection')} onValueChange={onSelect}
              options={connections.map((row) => ({value: consentKey(row), label: row.name, description: t(modes[row.mode])}))} />
          </Field>
        )}
        {selected && !connection && <p className="mcp-warning">{t('The connection changed. Select it again to review the current permissions.')}</p>}
        <button type="button" className="hub-button" onClick={onNew} disabled={busy}>
          <Plus size={15} />{t('New connection')}
        </button>
        <div className="mcp-renewal">
          {oauth.canRefresh && (
            <label className="mcp-check">
              <input type="checkbox" checked={allowRefresh} disabled={busy} onChange={(event) => setRenew(event.target.checked)} />
              {t('Allow automatic renewal')}
            </label>
          )}
          <p>
            {!allowRefresh
              ? t('This session lasts up to one hour and cannot renew automatically. It ends sooner if the connection expires.')
              : !connection
                ? t('The client can renew access in the background. Choose a connection to review the access duration.')
                : connection.expiresAt
                  ? t('This client can renew access in the background until {0}. You can revoke the session earlier.', new Date(connection.expiresAt).toLocaleString(locale))
                  : t('This client can renew access in the background until you revoke the session or the connection.')}
          </p>
        </div>
        {connection && (
          <>
            <AccessSummary connection={connection} machines={machines} hub={hub} />
            <p>{t('The connection’s approval rules still apply. You can revoke individual OAuth sessions in MCP settings.')}</p>
          </>
        )}
        <ErrorText error={error} />
        <div className="form-actions">
          <button type="button" disabled={busy} className="hub-button" onClick={() => void decide(false)}>{t('Decline')}</button>
          <button type="button" disabled={busy || !connection} className="hub-button primary" onClick={() => void decide(true)}>
            {t('Authorize and return')} <ArrowRight size={15} />
          </button>
        </div>
      </div>
    </section>
  );
}

function ChatGptInstructions() {
  const { t } = useLanguage();
  return (
    <details className="mcp-chatgpt">
      <summary>{t('Connect ChatGPT')}</summary>
      <ol>
        <li>
          <a href="https://chatgpt.com/plugins" target="_blank" rel="noopener noreferrer">
            {t('Open ChatGPT Plugins')}
          </a>
          {' · '}{t('Choose + → Add custom MCP server.')}
        </li>
        <li>{t('Paste the MCP URL above. Choose OAuth with dynamic registration (DCR). Leave the client ID and secret blank.')}</li>
        <li>{t('Select Create as a plugin and install it. When MayPlane opens, verify the return address and choose the servers and permissions to grant.')}</li>
      </ol>
    </details>
  );
}

function RelayEndpoint({ hub, tunnel, refresh, stale }: {
  hub: Hub;
  tunnel: McpSnapshot['tunnel'];
  refresh: () => Promise<void>;
  stale: boolean;
}) {
  const { t } = useLanguage();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { configured, enabled, connected, managed, origin } = tunnel;
  const url = stale ? '' : activeRelayUrl(tunnel);
  const fault = tunnel.error || (connected && !stale && !url ? 'Invalid MCP relay configuration.' : '');
  async function toggle() {
    if (busy) return;
    setError('');
    setBusy(true);
    try {
      await hub.api('/hub/mcp/tunnel', 'POST', managed && !enabled
        ? { enabled: true, acceptRelay: true }
        : { enabled: !enabled });
      setConfirm(false);
      await refresh();
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const action = enabled ? t('Disable tunnel') : t('Enable tunnel');
  return (
    <div className="mcp-endpoint mcp-relay">
      <div className="mcp-line">
        <h3><Globe size={17} />{managed ? 'MayPlane Relay' : t('Remote access')}</h3>
        {enabled && !stale ? (
          <output className={'mcp-status ' + (fault ? 'failed' : connected ? 'completed' : 'pending')}>
            {fault ? t('Connection failed') : connected ? t('Connected') : t('Connecting…')}
          </output>
        ) : managed && !enabled && <span className="mcp-status">{t('Free')}</span>}
        {configured && (
          <button type="button" className={'hub-button' + (enabled ? '' : ' primary')} disabled={busy || (stale && !enabled)}
            onClick={() => {
              setError('');
              if (managed) setConfirm(true);
              else void toggle();
            }}>
            {busy && !confirm && <LoaderCircle className="spin" size={15} />}
            {action}
          </button>
        )}
      </div>
      {!confirm && <ErrorText error={error} />}
      <ErrorText error={fault} />
      {configured ? (
        <>
          {managed ? (
            <p>{enabled
              ? t('Use OAuth. Relay will ask you to verify your panel address before sign-in. Continue only if you recognize it and can open it in this browser.')
              : t('Connect ChatGPT and other cloud clients to a private panel without opening ports. No Relay account needed.')}</p>
          ) : (
            <p>{t('The relay handles MCP and OAuth traffic and can see the data sent through it. Only use a trusted relay.')}</p>
          )}
          {enabled && !connected && (
            <p>{tunnel.error
              ? t('MayPlane will retry automatically. Check that the host can reach the Relay service.')
              : t('Your MCP URL will appear when the tunnel connects.')}</p>
          )}
          {url && (
            <>
              <CopyValue value={url} label={t('Tunnel URL')} />
              {url.startsWith('https:') && <ChatGptInstructions />}
            </>
          )}
        </>
      ) : fault ? (
        <details>
          <summary>{t('How to set up a tunnel')}</summary>
          <p>{t('Configure a trusted MayPlane relay, set these variables on the panel host and restart MayPlane.')}</p>
          <code>MAYPLANE_MCP_RELAY_URL<br />MAYPLANE_MCP_RELAY_TOKEN</code>
        </details>
      ) : <p>{t('Relay is disabled by the operator.')}</p>}
      {confirm && managed && (
        <Modal title={enabled ? t('Disable MayPlane Relay?') : t('Enable MayPlane Relay?')}
          onClose={() => { if (!busy) { setConfirm(false); setError(''); } }}>
          <div className="hub-form mcp-relay-confirm">
            {enabled ? (
              <>
                <p>{t('The tunnel URL will stop working and OAuth access through this tunnel will be revoked.')}</p>
                <p>{t('Enabling Relay again creates a new URL. You will need to reconnect your clients.')}</p>
              </>
            ) : (
              <>
                <div className="mcp-uri"><span>{t('Relay server')}</span><code dir="ltr">{origin}</code></div>
                <p>{t('The tunnel forwards only MCP and OAuth requests. MayPlane keeps the dashboard private and does not send your login password or SSH keys to Relay.')}</p>
                <p className="mcp-warning">{t('TLS ends at the Relay server. The operator can see MCP requests, responses and OAuth tokens.')}</p>
                <p>{t('You decide which clients can connect. To approve a request, open this panel in your browser.')}</p>
              </>
            )}
            <ErrorText error={error} />
            <div className="form-actions">
              <button type="button" className="hub-button" disabled={busy} onClick={() => { setConfirm(false); setError(''); }}>{t('Cancel')}</button>
              <button type="button" className={'hub-button ' + (enabled ? 'danger' : 'primary')} disabled={busy || (stale && !enabled)}
                onClick={() => void toggle()}>
                {busy && <LoaderCircle className="spin" size={15} />}
                {enabled ? action : t('Agree and connect')}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}

export function McpSettings({
  hub, machines, authorizeId, onApprovals, onDismiss,
}: {
  hub: Hub;
  machines: Machine[];
  authorizeId: string;
  onApprovals: () => void;
  onDismiss: () => void;
}) {
  const { t, locale } = useLanguage();
  const { data, error, refresh } = useMcp(hub, 'settings', authorizeId);
  const [form, setForm] = useState<{ initial?: McpConnection } | null>(null);
  const [created, setCreated] = useState<NewConnection>();
  const [editing, setEditing] = useState<McpConnection>();
  const [revoke, setRevoke] = useState<{ connection: McpConnection; session?: McpOAuthSession }>();
  const [selected, setSelected] = useState('');
  const [busy, setBusy] = useState(false);
  const [operationError, setOperationError] = useState('');
  const date = (value: string) => new Date(value).toLocaleString(locale, {
    day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
  });
  async function revokeAccess() {
    if (!revoke || busy) return;
    const { connection, session } = revoke;
    setBusy(true);
    setOperationError('');
    try {
      const path = '/hub/mcp/connections/' + encodeURIComponent(connection.id);
      await hub.api(path + (session ? '/sessions/' + encodeURIComponent(session.id) : ''), 'DELETE', {});
      setRevoke(undefined);
      await Promise.all([hub.refresh(), refresh()]);
    } catch (reason) {
      setOperationError((reason as Error).message);
    } finally {
      setBusy(false);
    }
  }
  if (authorizeId && (error || (data && data.oauth?.id !== authorizeId))) return (
    <div className="mcp-consent">
      <ErrorText error={error || t('This request is no longer available.')} />
      <button type="button" className="hub-button" onClick={onDismiss}>{t('Back to MCP settings')}</button>
    </div>
  );
  if (!data) return error ? <ErrorText error={error} /> :
    <output className="mcp-loading"><LoaderCircle className="spin" size={16} />{t('Loading connections…')}</output>;
  const { tunnel, connections } = data;
  const relayUrl = error ? '' : activeRelayUrl(tunnel);
  return (
    <>
      {authorizeId && data.oauth ? (
        <Consent hub={hub} oauth={data.oauth} connections={connections} machines={machines}
          onDismiss={onDismiss} onNew={() => setForm({})} selected={selected} onSelect={setSelected} />
      ) : (
        <>
          <section className="settings-section">
            <header className="settings-section-heading">
              <h2>{t('MCP server')}</h2>
              <button type="button" className="hub-button" onClick={onApprovals}>
                <ShieldCheck size={16} />{t('Approvals')}
              </button>
            </header>
            <ErrorText error={error || (!revoke && operationError) || ''} />
            <div className="settings-surface">
              <div className="mcp-endpoint">
                <h3><Plug size={17} />{t('Direct connection')}</h3>
                <p>{t('Paste this URL into a client that supports Streamable HTTP. Sign in with OAuth or use a connection token.')}</p>
                <CopyValue value={data.url} label={t('MCP server URL')} />
                {data.url.startsWith('https:') && <ChatGptInstructions />}
                {data.url.startsWith('http:') && (
                  <>
                    <p>{tunnel.configured
                      ? t('This address works on this computer. Use the tunnel for a cloud client.')
                      : t('This address works on this computer. Cloud clients need a public HTTPS address.')}</p>
                    <details>
                      <summary>{t('Connect a local client over stdio')}</summary>
                      <p>{t('Set the command to node and use the absolute path to the MayPlane adapter as its only argument. Set the server URL and connection token in the client’s environment.')}</p>
                      <code>runner/mcp-stdio.mjs<br />MAYPLANE_MCP_URL={data.url}<br />MAYPLANE_MCP_TOKEN</code>
                    </details>
                  </>
                )}
              </div>
              <RelayEndpoint key={tunnel.origin + ':' + tunnel.enabled + ':' + tunnel.url}
                hub={hub} tunnel={tunnel} refresh={refresh} stale={!!error} />
            </div>
          </section>
          <section className="settings-section mcp-connections">
            <header className="settings-section-heading">
              <h2>{t('MCP connections')} <span className="heading-count">{connections.length}</span></h2>
              <button type="button" className="hub-button primary" onClick={() => setForm({})}>
                <Plus size={16} />{t('New connection')}
              </button>
            </header>
            <div className="settings-surface">
              {!connections.length && <div className="settings-empty">
                <p>{t('Create a connection to choose which servers and actions an external client can access.')}</p>
              </div>}
              {connections.map((connection) => (
                <details className="mcp-connection" key={connection.id}>
                  <summary>
                    <span className="settings-row-icon"><KeyRound size={17} /></span>
                    <span className="mcp-request-copy">
                      <strong><bdi>{connection.name}</bdi></strong>
                      <span>{connection.lastUsedAt ? t('Last used {0}', date(connection.lastUsedAt)) : t('Never used')}</span>
                    </span>
                    <span className="mcp-status">{t(modes[connection.mode])}</span>
                  </summary>
                  <AccessSummary connection={connection} machines={machines} hub={hub} />
                  <OAuthSessions connection={connection} date={date}
                    onRevoke={(session) => { setOperationError(''); setRevoke({ connection, session }); }} />
                  <div className="form-actions">
                    {['ask', 'auto'].includes(connection.rules.delegate) && (
                      <button type="button" className="hub-button" onClick={() => setEditing(connection)}>{t('Agent task settings')}</button>
                    )}
                    <button type="button" className="hub-button" onClick={() => setForm({ initial: connection })}>{t('Copy rules')}</button>
                    <button type="button" className="hub-button danger" onClick={() => { setOperationError(''); setRevoke({ connection }); }}>{t('Revoke connection')}</button>
                  </div>
                </details>
              ))}
            </div>
          </section>
        </>
      )}
      {editing && <DelegationForm connection={editing} hub={hub} machines={machines}
        onClose={() => setEditing(undefined)} onSaved={() => {
          setEditing(undefined);
          void refresh();
        }} />}
      {form && <ConnectionForm hub={hub} machines={machines} initial={form.initial} onClose={() => setForm(null)}
        onCreated={(result) => {
          setForm(null);
          if (authorizeId) setSelected(consentKey(result.connection));
          else setCreated(result);
          void refresh();
        }} />}
      {created && (
        <Modal title={t('Connection created')} onClose={() => setCreated(undefined)}>
          <div className="hub-form">
            <p>{t('OAuth clients only need the server URL. Select this connection when MayPlane asks for permission.')}</p>
            <CopyValue value={relayUrl || data.url} label={t('MCP server URL')} />
            <h3>{t('Bearer token')}</h3>
            <p className="mcp-warning">{tunnel.managed
              ? t('Use this token only with the direct URL. MayPlane Relay requires OAuth. This token is shown only once. Never send it in chat.')
              : t('For clients without OAuth, copy this secret into the authorization header. It is shown only once. Never send it in chat.')}</p>
            {tunnel.managed && relayUrl && <CopyValue value={data.url} label={t('Direct connection')} />}
            <CopyValue value={created.token} label={t('Bearer token')} secret />
            <div className="form-actions">
              <button type="button" className="hub-button primary" onClick={() => setCreated(undefined)}><Check size={16} />{t('Done')}</button>
            </div>
          </div>
        </Modal>
      )}
      {revoke && (
        <Modal title={revoke.session ? t('Revoke session?') : t('Revoke connection?')}
          onClose={() => { if (!busy) { setOperationError(''); setRevoke(undefined); } }}>
          <div className="hub-form mcp-revoke">
            {revoke.session ? (
              <>
                <p><bdi>{revoke.connection.name}</bdi> · <bdi>{revoke.session.name}</bdi> · <bdi dir="ltr">{revoke.session.id.slice(0, 8)}</bdi></p>
                {revoke.session.createdAt && <p>{t('Authorized {0}', date(revoke.session.createdAt))}</p>}
                <div className="mcp-uri"><span>{t('Return address')}</span><code dir="ltr">{revoke.session.redirectUri}</code></div>
                <p>{t('Only this session will lose access. Other sessions and the connection token will keep working.')}</p>
              </>
            ) : (
              <p>{t('The token and all OAuth clients linked to {0} will lose access. This cannot undo actions already performed.', revoke.connection.name)}</p>
            )}
            <ErrorText error={operationError} />
            <div className="form-actions">
              <button type="button" className="hub-button" disabled={busy} onClick={() => { setOperationError(''); setRevoke(undefined); }}>{t('Cancel')}</button>
              <button type="button" className="hub-button danger" disabled={busy}
                onClick={() => void revokeAccess()}>{revoke.session ? t('Revoke session') : t('Revoke connection')}</button>
            </div>
          </div>
        </Modal>
      )}
    </>
  );
}
