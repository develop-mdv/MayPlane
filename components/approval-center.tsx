'use client';

import { useEffect, useRef, useState } from 'react';
import { Activity, ArrowUpRight, Check, History, LoaderCircle, Plug, ShieldCheck } from 'lucide-react';
import type { Server as Machine } from '@/lib/domain';
import { activeSession, providerNames, sessionLabels, type AgentSession, type Hub } from '@/lib/hub';
import { useMcp, type McpApproval } from '@/lib/mcp';
import { ApprovalCard } from './agent-chat';
import { AgentIcon } from './agent-icon';
import { agentModeLabel } from './chat-agent-modes';
import { mentionKinds } from './chat-mentions';
import { ErrorText } from './hub-ui';
import { useLanguage } from './language';

const actions: Record<string, string> = {
  list_chats: 'Share chat titles',
  get_chat_messages: 'Share chat messages',
  get_task_result: 'Share the agent’s reply',
  get_service_drafts: 'Share service card drafts',
  save_service_drafts: 'Save selected service cards',
  get_service_logs: 'Share service logs',
  list_models: 'Load and share available models',
  create_task: 'Start an agent task',
  cancel_task: 'Stop an agent task',
  send_message: 'Send a message to an agent',
  create_project: 'Register a project',
  rename_project: 'Rename a project',
  register_service: 'Register a service',
  update_service: 'Update a service card',
  control_service: 'Control a service',
  update_server: 'Edit server details',
  server_exec: 'Run an SSH command',
};

const statuses = {
  pending: 'Awaiting approval',
  completed: 'Completed',
  failed: 'Failed',
  denied: 'Declined',
  expired: 'Expired',
  running: 'Running',
};

const argumentLabels: Record<string, string> = {
  name: 'Name', path: 'Folder', mode: 'Access mode', provider: 'Agent',
  accountId: 'Agent account', model: 'Model', reasoning: 'Reasoning effort', agentMode: 'Agent mode',
  action: 'Action', source: 'Source number', url: 'Application URL', type: 'Source type',
  container: 'Container', stack: 'Compose project', component: 'Component', unit: 'Unit',
  environment: 'Environment', limit: 'Max. entries', offset: 'Offset', notes: 'Notes',
  autoApproveTurn: 'Client requested auto-approval for this turn',
};
const fieldChoices: Record<string, Record<string, string>> = {
  action: { stop: 'Stop', start: 'Start', restart: 'Restart' },
  mode: { 'read-only': 'Read-only', 'workspace-write': 'Project write access' },
  provider: providerNames,
  type: { manual: 'Manual', docker: 'Docker', compose: 'Docker Compose', systemd: 'systemd' },
};
const draftActions = { create: 'Add card', update: 'Update card', saved: 'Saved card' };

function RequestDetails({ item, hub }: {item: McpApproval; hub: Hub}) {
  const { t } = useLanguage();
  if (!item.parameters || !item.target)
    return item.details ? <pre dir="ltr">{item.details}</pre> : null;
  const { command, message, mentions, cardIds, ...fields } = item.parameters;
  const drafts = item.tool === 'get_service_drafts' || item.tool === 'save_service_drafts'
    ? item.labels?.length ? item.labels : cardIds || []
    : [];
  if (item.tool === 'create_task' && !fields.mode)
    fields.mode = fields.provider === 'codex' && !fields.projectId ? 'read-only' : 'workspace-write';
  const display = (key: string, value: string | number | boolean) => {
    if (typeof value === 'boolean') return t(value ? 'Yes' : 'No');
    if (key === 'agentMode') return t(agentModeLabel(String(value)));
    if (key === 'accountId') {
      if (value === 'native') return t('Machine account');
      const account = hub.data.accounts?.find((a) => a.id === value);
      if (account) return account.name + ' · ' + account.id.slice(0, 8);
    }
    const choices = fieldChoices[key];
    return choices && Object.hasOwn(choices, value) ? t(choices[value]) : value;
  };
  return (
    <div className="mcp-arguments">
      <dl>
        <div><dt>{t('Target')}</dt><dd><bdi>{item.target}</bdi></dd></div>
        {Object.entries(fields).map(([key, value]) => {
          if (value === undefined || ['serverId', 'projectId', 'chatId', 'serviceId', 'batchId'].includes(key)) return null;
          return (
            <div key={key}>
              <dt>{t(argumentLabels[key] || key)}</dt>
              <dd><bdi>{Array.isArray(value) ? JSON.stringify(value) : display(key, value)}</bdi></dd>
            </div>
          );
        })}
        {mentions?.map(({ kind, id }, index) => {
          const { label, icon: Icon } = mentionKinds[kind === 'server' ? 'machine' : kind];
          const name = item.labels?.[index];
          return (
            <div className="mcp-reference" key={kind + id}>
              <dt><Icon size={14} aria-hidden="true" />{t(label)}</dt>
              <dd><bdi>{typeof name === 'string' ? name : id}</bdi></dd>
            </div>
          );
        })}
        {drafts.map((draft, index) => (
          <div className="mcp-reference" key={index}>
            <dt>{t(typeof draft === 'string' ? 'Service card' : draftActions[draft.action])}</dt>
            <dd><bdi>{typeof draft === 'string' ? draft : draft.label}</bdi></dd>
          </div>
        ))}
        {item.tool === 'get_service_drafts' && !drafts.length && (
          <div><dt>{t('Service drafts')}</dt><dd>{t('No drafts yet')}</dd></div>
        )}
      </dl>
      {command && <pre dir="ltr">{command}</pre>}
      {message && <pre dir="auto">{message}</pre>}
      <details>
        <summary>{t('Technical details')}</summary>
        <pre dir="ltr">{item.details || JSON.stringify(item.parameters, null, 2)}</pre>
      </details>
    </div>
  );
}

function ExternalRequest({
  item, hub, onDone, onOpen, focused,
}: {
  item: McpApproval;
  hub: Hub;
  onDone: () => Promise<void>;
  onOpen?: () => void;
  focused: boolean;
}) {
  const { t, locale } = useLanguage();
  const [temporary, setTemporary] = useState(false);
  const [autoApproveTurn, setAutoApproveTurn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = item.status === 'pending';
  const date = (value: string) => new Date(value).toLocaleString(locale, {
    day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
  });
  const allowTemporary = item.allowTemporary && item.category !== 'delegate' && item.category !== 'machines';
  const allowAutoApproveTurn = pending && item.allowAutoApproveTurn === true &&
    (item.tool === 'create_task' || item.tool === 'send_message');
  const withAutoApprove = allowAutoApproveTurn && autoApproveTurn;
  async function decide(decision: 'accept' | 'decline') {
    setBusy(true);
    setError('');
    try {
      await hub.api('/hub/mcp/approvals/' + encodeURIComponent(item.id), 'POST', {
        decision,
        ...(decision === 'accept' && temporary && allowTemporary ? { minutes: 30 } : {}),
        ...(decision === 'accept' && withAutoApprove ? { autoApproveTurn: true } : {}),
      });
      await Promise.all([onDone(), hub.refresh()]);
    } catch (reason) {
      setError((reason as Error).message);
      await onDone();
    } finally {
      setBusy(false);
    }
  }
  const action = actions[item.tool];
  const target = item.summary.startsWith(item.tool) ? item.summary.slice(item.tool.length) : '';
  const metadata = (
    <div className="mcp-request-heading">
      <span className="mcp-request-copy">
        <strong>{action ? t(action) + (pending && item.target ? '' : target) : item.summary}</strong>
        <span>MCP · <bdi>{item.connectionName}</bdi> · <code>{item.tool}</code></span>
        {item.automaticDelegation && <span>{t('Allowed automatically by the connection rules')}</span>}
        {item.autoApproveTurn && <span className="mcp-warning">{t('Auto-approve authorized for this turn')}</span>}
      </span>
      <span className="mcp-request-meta">
        <span className={'mcp-status ' + item.status}>{t(statuses[item.status])}</span>
        <time dateTime={item.createdAt}>{date(item.createdAt)}</time>
      </span>
    </div>
  );
  const details = (
    <>
      <RequestDetails item={item} hub={hub} />
      <ErrorText error={item.error || error} />
      {onOpen && (
        <button type="button" className="text-button" onClick={onOpen}>
          {t('Open chat')} <ArrowUpRight size={14} />
        </button>
      )}
    </>
  );
  if (!pending) return (
    <details className="mcp-history-item" data-focused={focused || undefined} open={focused || undefined} tabIndex={-1}>
      <summary>{metadata}</summary>
      {details}
    </details>
  );
  return (
    <article className="approval-card" data-focused={focused || undefined} tabIndex={-1}>
      {metadata}
      {details}
      {item.tool === 'list_models' ? (
        <p className="mcp-warning">{t('MayPlane may start the agent on this server to list models. The external client will receive the model catalog.')}</p>
      ) : item.category === 'delegate' && !withAutoApprove && (
        <p className="mcp-warning">{t('The agent runs as the machine user and may change files without asking again. Review the entire task before allowing it.')}</p>
      )}
      {item.category === 'delegate' && item.parameters?.accountId && item.parameters.accountId !== 'native' && (
        <p className="mcp-warning">{t('Loading models or starting a task may copy this account’s credentials to the selected server.')}</p>
      )}
      {(item.category === 'logs' || item.category === 'chats') && (
        <p className="mcp-warning">{t('This will send the requested content to the external client and its AI provider.')}</p>
      )}
      {item.category === 'machines' && (
        <p className="mcp-warning">{t('Check the target machine and the full action. SSH commands run with the connected account’s permissions.')}</p>
      )}
      {item.tool === 'save_service_drafts' && (
        <p className="mcp-warning">{t('Open the chat to review the full drafts before saving. Existing cards may change.')}</p>
      )}
      {allowAutoApproveTurn && (
        <>
          <label className="mcp-check">
            <input type="checkbox" checked={autoApproveTurn} disabled={busy}
              onChange={(event) => setAutoApproveTurn(event.target.checked)} />
            {t('Auto-approve agent actions for this turn only')}
          </label>
          {autoApproveTurn && (
            <p className="mcp-warning">{t('Even in read-only mode, auto-approved commands can run with the machine user’s permissions and change files outside the project. This permission does not carry over to the next message.')}</p>
          )}
        </>
      )}
      {allowTemporary && (
        <label className="mcp-check">
          <input type="checkbox" checked={temporary} disabled={busy}
            onChange={(event) => setTemporary(event.target.checked)} />
          {t('Allow this connection to repeat this exact request for 30 minutes')}
        </label>
      )}
      <div className="approval-actions">
        <small>{t('Expires {0}', date(item.expiresAt))}</small>
        <button type="button" className="hub-button" disabled={busy} onClick={() => void decide('decline')}>
          {t('Decline')}
        </button>
        <button type="button" className="hub-button primary" disabled={busy} onClick={() => void decide('accept')}>
          {busy ? <LoaderCircle className="spin" size={15} /> : <Check size={15} />}
          {withAutoApprove ? t('Allow for this turn')
            : temporary && allowTemporary ? t('Allow for 30 minutes') : t('Allow once')}
        </button>
      </div>
    </article>
  );
}

export function ApprovalCenter({
  hub, machines, onOpenChat, onMcp, approvalId,
}: {
  hub: Hub;
  machines: Machine[];
  onOpenChat: (session: AgentSession) => void;
  onMcp: () => void;
  approvalId: string;
}) {
  const { t } = useLanguage();
  const { data, error, refresh } = useMcp(hub, 'approvals');
  const page = useRef<HTMLDivElement>(null);
  const active = hub.data.sessions.filter(activeSession);
  const native = (data?.nativeApprovals || []).flatMap(({ sessionId, approvals }) => {
    const session = hub.data.sessions.find((chat) => chat.id === sessionId);
    return session ? approvals.map((approval) => ({ session, approval })) : [];
  });
  const requests = (data?.approvals || []).filter((item) => item.status === 'pending');
  const history = [...(data?.approvals || []).filter((item) => item.status === 'running'), ...(data?.history || [])];
  const found = [...requests, ...history].some((item) => item.id === approvalId);
  const total = native.length + requests.length;
  useEffect(() => {
    if (!approvalId || !found) return;
    const target = page.current?.querySelector<HTMLElement>('[data-focused]');
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: 'start' });
  }, [approvalId, found]);
  function external(item: McpApproval) {
    const session = hub.data.sessions.find((chat) => chat.id === item.chatId);
    return (
      <ExternalRequest key={item.id} item={item} hub={hub} onDone={refresh}
        focused={approvalId === item.id} onOpen={session ? () => onOpenChat(session) : undefined} />
    );
  }
  function chatLink(session: AgentSession) {
    const machine = machines.find((m) => m.id === session.machineId);
    const project = hub.data.projects.find((p) => p.id === session.projectId);
    return (
      <button type="button" className="approval-chat-link" onClick={() => onOpenChat(session)}>
        <span className={'settings-row-icon provider-' + session.provider}>
          <AgentIcon provider={session.provider} size={19} />
        </span>
        <span className="mcp-request-copy">
          <strong>{session.title}</strong>
          <span>
            {[providerNames[session.provider], session.model, machine?.name, project?.name,
              session.mcpConnectionName && 'MCP · ' + session.mcpConnectionName].filter(Boolean).join(' · ')}
          </span>
        </span>
        <span className={'mcp-status ' + session.status}>{t(sessionLabels[session.status])}</span>
        <ArrowUpRight size={15} aria-label={t('Open chat')} />
      </button>
    );
  }
  return (
    <div className="hub-page approvals-page" ref={page}>
      <div className="approvals-inner">
        <div className="page-heading">
          <h1>{t('Approvals')}{data && <span className="heading-count">{total}</span>}</h1>
          <button type="button" className="hub-button" onClick={onMcp}>
            <Plug size={16} />{t('MCP connections')}
          </button>
        </div>
        <ErrorText error={error} />
        {!data && !error && <output className="mcp-loading"><LoaderCircle className="spin" size={16} />{t('Loading requests…')}</output>}
        {data && approvalId && !found && <p className="hub-note">{t('This request is no longer available.')}</p>}
        {data && (
          <section className="settings-section">
            <header className="settings-section-heading">
              <h2><ShieldCheck size={18} />{t('Waiting for you')}</h2>
            </header>
            <div className="approval-queue">
              {requests.map(external)}
              {native.map(({ approval, session }) => (
                <article className="native-request" key={session.id + ':' + approval.id + ':' + approval.version}>
                  {chatLink(session)}
                  <ApprovalCard approval={approval} session={session} hub={hub} onDone={refresh} />
                </article>
              ))}
              {!total && !error && (
                <div className="settings-surface settings-empty">
                  <p>{t('No requests need your attention.')}</p>
                </div>
              )}
            </div>
          </section>
        )}
        <section className="settings-section">
          <header className="settings-section-heading">
            <h2><Activity size={18} /> {t('Active agents')} <span className="heading-count">{active.length}</span></h2>
          </header>
          <div className="settings-surface">
            {active.length ? active.map((s) => <div key={s.id}>{chatLink(s)}</div>) :
              <div className="settings-empty"><p>{t('No agents are currently running.')}</p></div>}
          </div>
        </section>
        {!!history.length && (
          <section className="settings-section">
            <header className="settings-section-heading">
              <h2><History size={18} />{t('Recent MCP activity')}</h2>
            </header>
            <div className="settings-surface">{history.map(external)}</div>
          </section>
        )}
      </div>
    </div>
  );
}
