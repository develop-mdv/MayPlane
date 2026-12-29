'use client';

import { useState } from 'react';
import { ArrowRight, Check, Globe, KeyRound, LoaderCircle, Plug, Plus, Server, ShieldCheck } from 'lucide-react';
import type { Server as Machine } from '@/lib/domain';
import type { Hub } from '@/lib/hub';
import {
  useMcp,
  type McpCategory,
  type McpConnection,
  type McpMode,
  type McpRule,
  type McpSnapshot,
} from '@/lib/mcp';
import { CopyButton, ErrorText, Field, Modal, Submit } from './hub-ui';
import { useLanguage } from './language';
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
  custom: 'Choose a rule for each operation. Agent tasks and server changes always require approval if enabled.',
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

function AccessSummary({ connection, machines }: { connection: McpConnection; machines: Machine[] }) {
  const { t, locale } = useLanguage();
  return (
    <div className="mcp-access">
      <p><Server size={15} />{connection.machineIds.map((id) =>
        machines.find((machine) => machine.id === id)?.name || t('Removed server')).join(', ')}</p>
      <p>{t('Server metrics, projects and service cards on these servers are visible to the client.')}</p>
      {connection.oauthClient && (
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
      </dl>
      <p>{connection.expiresAt ? t('Expires {0}', new Date(connection.expiresAt).toLocaleString(locale)) : t('No expiration')}</p>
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
  const [ttl, setTtl] = useState('43200');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const ids = machines.map((machine) => machine.id).filter((id) => selected.includes(id));
  const all = ids.length === machines.length;
  const autoContent = mode === 'custom' && (access.logs === 'auto' || access.chats === 'auto');
  return (
    <Modal title={t('New MCP connection')} onClose={() => { if (!busy) onClose(); }}
      description={t('Create a separate connection for each client so you can revoke its access independently.')}>
      <form className="hub-form mcp-form" onSubmit={async (event) => {
        event.preventDefault();
        if (busy || !ids.length || !name.trim()) return;
        setBusy(true);
        setError('');
        try {
          const result = await hub.api<NewConnection>('/hub/mcp/connections', 'POST', {
            name: name.trim(), mode, machineIds: ids, rules: access, expiresIn: Number(ttl),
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
            onValueChange={(value) => setMode(value as McpMode)} />
        </Field>
        {mode === 'custom' && (
          <div className="mcp-rules">
            {categoryIds.map((key) => (
              <Field key={key} label={t(categories[key])}>
                <WorkspaceSelect aria-label={t(categories[key])} value={access[key]}
                  options={ruleIds.filter((rule) => rule !== 'auto' || (key !== 'machines' && key !== 'delegate'))
                    .map((value) => ({ value, label: t(rules[value]) }))}
                  onValueChange={(rule) => setAccess({ ...access, [key]: rule })} />
              </Field>
            ))}
            {autoContent && <p className="mcp-warning">{t('Logs or chats may contain sensitive data. Automatic access shares it with the external client and its AI provider without another prompt.')}</p>}
            {access.services === 'auto' && <p className="mcp-warning">{t('The client can interrupt services without another prompt.')}</p>}
          </div>
        )}
        <Field label={t('Access duration')}>
          <WorkspaceSelect value={ttl} aria-label={t('Access duration')}
            options={expires.map(([value, label]) => ({ value, label: t(label) }))} onValueChange={setTtl} />
        </Field>
        <ErrorText error={error} />
        <div className="form-actions">
          <button type="button" disabled={busy} className="hub-button" onClick={onClose}>{t('Cancel')}</button>
          <Submit busy={busy} disabled={!ids.length || !name.trim()}>{t('Create connection')}</Submit>
        </div>
      </form>
    </Modal>
  );
}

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
  const { t } = useLanguage();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const connection = connections.find((entry) => entry.id === selected);
  const client = new URL(oauth.redirectUri);
  async function decide(allow: boolean) {
    if (busy || (allow && !connection)) return;
    setBusy(true);
    setError('');
    try {
      const result = await hub.api<{redirectUri: string}>('/hub/mcp/authorize', 'POST', {
        id: oauth.id, connectionId: selected, allow,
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
        {oauth.offlineAccess && <p className="mcp-warning">{t('This client requests background access for up to 30 days or until this connection expires.')}</p>}
        {!!connections.length && (
          <Field label={t('Permissions to grant')}>
            <WorkspaceSelect value={connection?.id || ''} aria-label={t('Permissions to grant')}
              placeholder={t('Select a connection')} onValueChange={onSelect}
              options={connections.map((row) => ({value: row.id, label: row.name, description: t(modes[row.mode])}))} />
          </Field>
        )}
        <button type="button" className="hub-button" onClick={onNew} disabled={busy}>
          <Plus size={15} />{t('New connection')}
        </button>
        {connection && (
          <>
            <AccessSummary connection={connection} machines={machines} />
            <p className="mcp-warning">{t('This client can continue existing tasks and share permissions, including temporary grants, with anyone using this connection’s bearer token. Create a separate connection for isolation.')}</p>
            {connection.oauthClient && (
              <p className="mcp-warning">{t('Authorizing this client will revoke the previous OAuth client’s access. The bearer token will keep working.')}</p>
            )}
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
  const [revoke, setRevoke] = useState<McpConnection>();
  const [selected, setSelected] = useState('');
  const [busy, setBusy] = useState(false);
  const [operationError, setOperationError] = useState('');
  const date = (value: string) => new Date(value).toLocaleString(locale, {
    day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
  });
  async function change(path: string, method: 'DELETE' | 'POST', body: Record<string, unknown> = {}) {
    setBusy(true);
    setOperationError('');
    try {
      await hub.api('/hub/mcp/' + path, method, body);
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
                {data.url.startsWith('http:') && (
                  <>
                    <p>{t('This address works on this computer. Use the tunnel for a cloud client.')}</p>
                    <details>
                      <summary>{t('Connect a local client over stdio')}</summary>
                      <p>{t('Set the command to node and use the absolute path to the MayPlane adapter as its only argument. Set the server URL and connection token in the client’s environment.')}</p>
                      <code>runner/mcp-stdio.mjs<br />MAYPLANE_MCP_URL={data.url}<br />MAYPLANE_MCP_TOKEN</code>
                    </details>
                  </>
                )}
              </div>
              <div className="mcp-endpoint">
                <div className="mcp-line">
                  <h3><Globe size={17} />{t('Remote access')}</h3>
                  {tunnel.enabled && <span className={'mcp-status ' + (tunnel.connected ? 'completed' : 'pending')}>
                    {tunnel.connected ? t('Connected') : t('Connecting…')}
                  </span>}
                  {tunnel.configured && (
                    <button className="hub-button" type="button" disabled={busy} onClick={() =>
                      void change('tunnel', 'POST', { enabled: !tunnel.enabled })}>
                      {busy && <LoaderCircle className="spin" size={15} />}
                      {tunnel.enabled ? t('Disable tunnel') : t('Enable tunnel')}
                    </button>
                  )}
                </div>
                {tunnel.error && <ErrorText error={tunnel.error} />}
                {tunnel.configured ? (
                  <>
                    <p>{t('The relay handles MCP and OAuth traffic and can see the data sent through it. Only use a trusted relay.')}</p>
                    {tunnel.enabled && tunnel.url && <CopyValue value={tunnel.url} label={t('Tunnel URL')} />}

                  </>
                ) : (
                  <details>
                    <summary>{t('How to set up a tunnel')}</summary>
                    <p>{t('Configure a trusted MayPlane relay, set these variables on the panel host and restart MayPlane.')}</p>
                    <code>MAYPLANE_MCP_RELAY_URL<br />MAYPLANE_MCP_RELAY_TOKEN</code>
                  </details>
                )}
              </div>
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
                  <AccessSummary connection={connection} machines={machines} />
                  <div className="form-actions">
                    <button type="button" className="hub-button" onClick={() => setForm({ initial: connection })}>{t('Copy rules')}</button>
                    <button type="button" className="hub-button danger" onClick={() => {setOperationError(''); setRevoke(connection);}}>{t('Revoke access')}</button>
                  </div>
                </details>
              ))}
            </div>
          </section>
        </>
      )}
      {form && <ConnectionForm hub={hub} machines={machines} initial={form.initial} onClose={() => setForm(null)}
        onCreated={(result) => {
          setForm(null);
          if (authorizeId) setSelected(result.connection.id);
          else setCreated(result);
          void refresh();
        }} />}
      {created && (
        <Modal title={t('Connection created')} onClose={() => setCreated(undefined)}>
          <div className="hub-form">
            <p>{t('OAuth clients only need the server URL. Select this connection when MayPlane asks for permission.')}</p>
            <CopyValue value={tunnel.connected ? tunnel.url : data.url} label={t('MCP server URL')} />
            <h3>{t('Bearer token')}</h3>
            <p className="mcp-warning">{t('For clients without OAuth, copy this secret into the authorization header. It is shown only once. Never send it in chat.')}</p>
            <CopyValue value={created.token} label={t('Bearer token')} secret />
            <div className="form-actions">
              <button type="button" className="hub-button primary" onClick={() => setCreated(undefined)}><Check size={16} />{t('Done')}</button>
            </div>
          </div>
        </Modal>
      )}
      {revoke && (
        <Modal title={t('Revoke access?')} onClose={() => { if (!busy) setRevoke(undefined); }}>
          <div className="hub-form">
            <p>{t('The token and all OAuth clients linked to {0} will lose access. This cannot undo actions already performed.', revoke.name)}</p>
            <ErrorText error={operationError} />
            <div className="form-actions">
              <button type="button" className="hub-button" disabled={busy} onClick={() => setRevoke(undefined)}>{t('Cancel')}</button>
              <button type="button" className="hub-button danger" disabled={busy}
                onClick={() => void change('connections/' + encodeURIComponent(revoke.id), 'DELETE')}>{t('Revoke access')}</button>
            </div>
          </div>
        </Modal>
      )}
    </>
  );
}
