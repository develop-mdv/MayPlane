'use client';

import { useLanguage } from '@/components/language';
import { WorkspaceSelect } from './workspace-select';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  ArrowUp,
  AtSign,
  SlidersHorizontal,
  Check,
  Square,
  Code2,
  Terminal,
  ChevronDown,
  ShieldCheck,
  Sparkles,
  Search,
  Bug,
  Folder,
  LoaderCircle,
  Slash,
  ShieldAlert,
  ArrowUpRight,
  FileDiff,
  Mic,
  Paperclip,
  RefreshCw,
  Puzzle,
  LockKeyhole,
  Pencil,
} from 'lucide-react';
import { useBrowserDictation } from '@/hooks/use-browser-dictation';
import type { Server } from '@/lib/domain';
import {
  activeSession,
  providerNames,
  agentProviders,
  sessionLabels,
  type Hub,
  type AgentSession,
  type SessionDetail,
  type AgentApproval,
  type AgentMessage,
  type HubProject,
  type HubService,
  type AgentProvider,
  type ServiceConversationBatch,
  type ServiceCustomizationDraft,
} from '@/lib/hub';
import {
  chatCommandQuery,
  serviceChatBlock,
  serviceChatCommand,
  splitServiceChatCommand,
} from '@/lib/service-chat.mjs';
import { serviceCustomizationBlock } from '@/lib/service-customization.mjs';
import { serviceChatLocation, serviceHasChat } from '@/lib/service-workspace.mjs';
import { panelHostSshUser } from '@/lib/machine-connection.mjs';
import { harnessReport } from '@/lib/chat-harness.mjs';
import { CopyButton, ErrorText, Field, Modal, Submit } from './hub-ui';
import { AgentModelSelector, ChatModelSettings } from './agent-model-selector';
import { AccountSelect } from './agent-accounts';
import { AgentLimitsControl } from './agent-limits';
import { AgentIcon } from './agent-icon';
import { ChatExtensions } from './chat-extensions';
import {
  ServiceChatBatch,
  ChatCommandPicker,
  chatCommands,
  type ChatCommand,
  ServiceCommandTag,
} from './service-chat';
import { ServiceCustomizationCard } from './service-customization';
import { ChatServiceFields, type ChatServiceFieldSelection } from './chat-service-fields';
import { PathField } from './path-picker';
import { ChatEditor, type ChatEditorHandle, type DraftMention } from './chat-editor';
import { DraftAttachmentChip, SentAttachments, type DraftAttachment } from './chat-attachments';
import { chatAttachmentLimit, clipboardFiles } from '@/lib/chat-attachments.mjs';
import { MentionPicker, mentionOptions } from './chat-mentions';
import { ChatMarkdown } from './chat-markdown';
import { ChatAgentModes, agentModeLabel } from './chat-agent-modes';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover';
import type { WorkspaceFileReference } from '@/lib/workspace-files';
import {
  isSshMachine,
  maxChatMentions,
  mentionQuery,
  mentionText,
  sshActions,
} from '@/lib/chat-references.mjs';

type ChatDraft = { text: string; mentions: DraftMention[]; attachments: DraftAttachment[] };
const emptyChatDraft: ChatDraft = { text: '', mentions: [], attachments: [] };
let nextAttachmentId = 0;
const chatDrafts = new WeakMap<object, Map<string, ChatDraft>>();
const chatCustomization = new WeakMap<object, Map<string, string>>();
const shiftMentions = (mentions: DraftMention[], offset: number) => offset
  ? mentions.map((mention) => ({ ...mention, start: mention.start + offset, end: mention.end + offset }))
  : mentions;

function ChatExecutionSwitch({
  label,
  hint,
  checked,
  disabled,
  onClick,
}: {
  label: string;
  hint: string;
  checked: boolean;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      className="chat-execution-switch"
      title={hint}
      disabled={disabled}
      onClick={onClick}
    >
      {label}
      <span className="chat-execution-track" aria-hidden="true" />
    </button>
  );
}

export function NewSession({
  hub,
  projects,
  machines,
  initialProject,
  initialMachine,
  service,
  onCreated,
  onClose,
  onAccounts,
}: {
  hub: Hub;
  projects: HubProject[];
  machines: Server[];
  initialProject?: string;
  initialMachine?: Server;
  service?: HubService;
  onCreated: (s: AgentSession) => void;
  onClose: () => void;
  onAccounts: () => void;
}) {
  const { t } = useLanguage();
  const targetMachine = service
    ? machines.find((m) => m.id === service.machineId)
    : initialMachine;
  const allowHost =
    !!hub.data.capabilities?.hostSsh && isSshMachine(targetMachine);
  const [runOnHost, setRunOnHost] = useState(
    () => !!initialMachine && allowHost && !panelHostSshUser(initialMachine),
  );
  const viaSsh = allowHost && runOnHost;
  const workingService = viaSsh ? undefined : service;
  const serviceLocation = service
    ? serviceChatLocation(service, projects, targetMachine?.platform)
    : null;
  const [projectId, setProjectId] = useState(initialProject || '');
  const [machineId, setMachineId] = useState(
    initialMachine?.id ||
      projects.find((p) => p.id === initialProject)?.machineId ||
      hub.data.localMachineId ||
      machines.find((m) => ['online', 'needs_setup'].includes(m.status))?.id ||
      machines[0]?.id ||
      (hub.data.capabilities?.hostSsh ? '__local' : ''),
  );
  const [provider, setProvider] = useState<AgentProvider>('codex');
  const [cwd, setCwd] = useState('');
  const [modelCwd, setModelCwd] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setModelCwd(cwd.trim()), 450);
    return () => clearTimeout(timer);
  }, [cwd]);
  const [accountChoice, setAccountChoice] = useState('__default');
  const [model, setModel] = useState(''),
    [reasoning, setReasoning] = useState(''),
    [mode, setMode] = useState(
      initialProject ? 'workspace-write' : 'read-only',
    );
  const [loadingModels, setLoadingModels] = useState(false);
  const chatProject = viaSsh
    ? null
    : serviceLocation
      ? serviceLocation.projectId
      : projectId;
  const createOnHost =
    viaSsh || (!service && !chatProject && machineId === '__local');
  const chatMachine = createOnHost
    ? hub.data.localMachineId || ''
    : serviceLocation?.machineId ||
      projects.find((p) => p.id === projectId)?.machineId ||
      machineId;
  const selectedMachine = machines.find((m) => m.id === chatMachine);
  const defaultAccount = (hub.data.accounts || []).find(
    (a) => a.id === selectedMachine?.agentAccounts?.[provider],
  );
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  return (
    <Modal title={t('New chat')} onClose={onClose}>
      <form
        className="hub-form"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError('');
          try {
            const machineId =
              createOnHost && !chatMachine
                ? (await hub.mutate<Server>('/local')).id
                : chatMachine;
            const s = await hub.mutate<AgentSession>('/sessions', {
              ...(workingService
                ? {
                    serviceId: workingService.id,
                    serviceCwd: serviceLocation?.cwd,
                  }
                : {
                    projectId: chatProject || null,
                    ...(!chatProject && !viaSsh && cwd.trim()
                      ? { cwd: cwd.trim() }
                      : {}),
                  }),
              ...(viaSsh && targetMachine
                ? {
                    sshTarget: service
                      ? { kind: 'service', id: service.id }
                      : { kind: 'machine', id: targetMachine.id },
                  }
                : {}),
              machineId,
              provider,
              ...(accountChoice === '__default'
                ? {}
                : { accountId: accountChoice || null }),
              model,
              reasoning,
              mode: provider !== 'codex' ? 'workspace-write' : mode,
            });
            onCreated(s);
          } catch (e) {
            setError((e as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        {allowHost && (
          <Field label={t('Where to launch an agent')}>
            <WorkspaceSelect
              aria-label={t('Where to launch an agent')}
              value={viaSsh ? 'host' : 'machine'}
              onValueChange={(choice) => {
                setRunOnHost(choice === 'host');
                setAccountChoice('__default');
                setModel('');
                setReasoning('');
              }}
              options={[
                {
                  value: 'machine',
                  label: t('On machine · {0}', machines.find((m) => m.id === serviceLocation?.machineId)?.name || targetMachine?.name || t('Machine')),
                },
                {
                  value: 'host',
                  label: t('On the panel host for the purpose of chat on SSH'),
                },
              ]}
            />
            {viaSsh && (
              <small>
                {service ? t('Service source management requires confirmation. For shell commands, select the server via @.')
                  : t('Before running an SSH command, the panel will show the server and command for confirmation.')}
              </small>
            )}
          </Field>
        )}
        {service || initialMachine ? (
          <div className="hub-field">
            <span>
              {service
                ? [service.name, targetMachine?.name]
                    .filter(Boolean)
                    .join(' · ')
                : initialMachine?.name}
            </span>
            <code>
              {viaSsh
                ? t('Home catalogue on the host')
                : serviceLocation?.cwd || t('Home catalogue')}
            </code>
          </div>
        ) : (
          <Field label={t('Project')}>
            <WorkspaceSelect
              aria-label={t('Project')}
              value={projectId}
              onValueChange={(choice) => {
                setProjectId(choice);
                setCwd('');
                setModelCwd('');
                setAccountChoice('__default');
                setModel('');
                setReasoning('');
                setMode(choice ? 'workspace-write' : 'read-only');
              }}
              options={[
                { value: '', label: t('No project') },
                ...projects.map((p) => ({
                  value: p.id,
                  label: `${p.name} · ${machines.find((m) => m.id === p.machineId)?.name || t('Machine')}`,
                })),
              ]}
            />
          </Field>
        )}
        {!service && !initialMachine && !projectId && (
          <>
            <Field label={t('Machine')}>
              <WorkspaceSelect
                aria-label={t('Machine')}
                required
                value={machineId}
                onValueChange={(choice) => {
                  setMachineId(choice);
                  setCwd('');
                  setModelCwd('');
                  setAccountChoice('__default');
                  setModel('');
                  setReasoning('');
                }}
                options={[
                  { value: '', label: t('Select a machine'), disabled: true },
                  ...machines.map((m) => ({ value: m.id, label: m.name })),
                  ...(hub.data.capabilities?.hostSsh &&
                  (!hub.data.localMachineId || machineId === '__local')
                    ? [{ value: '__local', label: t('Panel host') }]
                    : []),
                ]}
              />
            </Field>
            <details className="session-options session-folder">
              <summary>{t('Working directory') + ' '}<span title={cwd}>{cwd || t('Homemade')}</span>
                <ChevronDown size={16} />
              </summary>
              <PathField
                api={hub.api}
                machineId={selectedMachine?.id}
                machineName={selectedMachine?.name}
                platform={selectedMachine?.platform}
                label={t('Folder path')}
                hint={t('Leave the field empty to start in the home folder.')}
                value={cwd}
                onChange={(path) => {
                  setCwd(path);
                  setModel('');
                  setReasoning('');
                }}
              />
            </details>
          </>
        )}
        <div className="hub-field">
          <span>{t('Agent')}</span>
          <fieldset className="provider-options" aria-label={t('Agent')}>
            {agentProviders.map((p) => (
              <button
                className={provider === p ? 'selected' : ''}
                aria-pressed={provider === p}
                type="button"
                key={p}
                onClick={() => {
                  setProvider(p);
                  setAccountChoice('__default');
                  setModel('');
                  setReasoning('');
                }}
              >
                <AgentIcon provider={p} />
                <strong>{providerNames[p]}</strong>
                {provider === p && <Check size={14} aria-hidden="true" />}
              </button>
            ))}
          </fieldset>
        </div>
        {provider === 'codex' ? (
          <Field label={t('Workspace access')}>
            <WorkspaceSelect
              aria-label={t('Workspace access')}
              value={mode}
              onValueChange={setMode}
              options={[
                {
                  value: 'workspace-write',
                  label:
                    t('Workspace write · Additional permissions on request'),
                },
                {
                  value: 'read-only',
                  label: t('Read-only · For analysis and review'),
                },
              ]}
            />
          </Field>
        ) : (
          <p className="hub-note">
            <ShieldCheck size={16} /> {providerNames[provider]}{' ' + t('asks for permission when a tool needs approval. You can grant it for a single action.')}</p>
        )}
        <details className="session-options">
          <summary>{t('Account and model') + ' '}<ChevronDown size={16} />
          </summary>
          <div className="hub-form">
            <AccountSelect
              hub={hub}
              provider={provider}
              value={accountChoice}
              defaultName={defaultAccount?.name || ''}
              onChange={(value) => {
                setAccountChoice(value);
                setModel('');
                setReasoning('');
              }}
            />
            <button className="text-button" type="button" onClick={onAccounts}>{t('Add or set up accounts')}</button>
            <AgentModelSelector
              key={
                provider +
                ':' +
                (workingService?.id || chatProject || chatMachine) +
                ':' +
                accountChoice
              }
              hub={hub}
              machineId={chatMachine}
              provider={provider}
              projectId={chatProject || undefined}
              serviceId={workingService?.id}
              cwd={
                !chatProject && !service && !initialMachine
                  ? modelCwd || undefined
                  : undefined
              }
              accountId={
                accountChoice === '__default'
                  ? undefined
                  : accountChoice || null
              }
              model={model}
              reasoning={reasoning}
              onLoading={setLoadingModels}
              onChange={(m, r) => {
                setModel(m);
                setReasoning(r);
              }}
            />
            <AgentLimitsControl
              hub={hub}
              machineId={selectedMachine?.id || ''}
              provider={provider}
              accountId={
                accountChoice === '__default'
                  ? selectedMachine?.agentAccounts?.[provider] || null
                  : accountChoice || null
              }
            />
          </div>
        </details>
        <ErrorText error={error} />
        <div className="form-actions">
          <button className="hub-button" type="button" onClick={onClose}>{t('Cancel')}</button>
          <Submit busy={busy || (loadingModels && !!model)}>{t('Create chat')}</Submit>
        </div>
      </form>
    </Modal>
  );
}

export function ApprovalCard({
  approval: a,
  session,
  hub,
  onDone,
}: {
  approval: AgentApproval;
  session: AgentSession;
  hub: Hub;
  onDone: () => Promise<void>;
}) {
  const { t } = useLanguage();
  const [answers, setAnswers] = useState<Record<string, string>>({}),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const [persisting, setPersisting] = useState<{ value: string; label: string } | null>(null);
  const ssh = a.kind === 'ssh' ? a.params.sshOperation : undefined;
  const authorization = a.params.authorization;
  const tool = a.params.toolCall;
  const command = ssh?.action === 'exec' ? ssh.command : a.params.command;
  const permissions = a.params.permissions ?? a.params.additionalPermissions;
  const fileChange = a.method === 'item/fileChange/requestApproval';
  const preview = a.params.changePreview ||
    (a.params.changes ? JSON.stringify(a.params.changes, null, 2) : '');
  const choices: AgentApproval['choices'] = a.kind === 'ssh' ? [
    { value: 'decline', label: 'Decline' },
    { value: 'accept', label: 'Permission once', primary: true },
  ] : a.choices;
  const title = ssh?.action === 'exec'
    ? t('Execute the command on the {0} server?', ssh.machine)
    : ssh ? `${sshActions[ssh.action]} «${ssh.service}»?`
    : authorization ? t('Sign in to MCP · {0}', providerNames[session.provider])
    : a.kind === 'input' ? t('The agent needs a reply')
    : fileChange ? t('Allow file changes?')
    : a.params.networkApprovalContext ? t('Allow network access?')
    : command ? t('Allow this command?')
    : typeof tool?.title === 'string' && tool.title ? tool.title : t('Permission request');
  async function answer(decision?: string | null, confirmPersistent = false) {
    setBusy(true);
    setError('');
    try {
      await hub.mutate(`/sessions/${session.id}/approval`, {
        id: a.id,
        version: a.version,
        decision,
        answers,
        ...(confirmPersistent ? { confirmPersistent } : {}),
      });
      await onDone();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="approval-card" data-approval-version={a.version} tabIndex={-1}>
      <div className="approval-title">
        <ShieldCheck size={19} />
        <strong>{title}</strong>
        <span>{t('Waiting for you')}</span>
      </div>
      {a.subagent && <p>{t('Subagent ·') + ' '}{a.subagent}</p>}
      {ssh && <p>SSH · <code>{ssh.address}</code>{ssh.action !== 'exec' && <> · {ssh.machine} · <code>{ssh.source}</code></>}</p>}
      {a.params.reason && <p>{a.params.reason}</p>}
      {a.params.cwd && <p><code>{a.params.cwd}</code></p>}
      {a.params.networkApprovalContext && (
        <p>{t('Network access:')}{' '}
          <code>
            {a.params.networkApprovalContext.protocol}://
            {a.params.networkApprovalContext.host}
          </code>
        </p>
      )}
      {!!(command || tool?.rawInput) && (
        <pre>
          {command
            ? Array.isArray(command)
              ? command.join(' ')
              : command
            : typeof tool?.rawInput === 'string' ? tool.rawInput : JSON.stringify(tool?.rawInput, null, 2)}
        </pre>
      )}
      {a.params.grantRoot && <p>{t('Requested path')}{' · '}<code>{a.params.grantRoot}</code></p>}
      {!!permissions && <pre>{JSON.stringify(permissions, null, 2)}</pre>}
      {preview && <pre>{preview}</pre>}
      {authorization ? (
        <>
          <p><strong>{authorization.host}</strong>{authorization.server && ` · ${authorization.server}`}</p>
          {authorization.reason && <p>{authorization.reason}</p>}
          <pre>{authorization.url}</pre>
          <div className="approval-actions">
            <button type="button" className="hub-button" disabled={busy} onClick={() => void answer('cancel')}>{t('Cancel')}</button>
            <button type="button" className="hub-button" disabled={busy} onClick={() => void answer('decline')}>{t('Decline')}</button>
            <a className="hub-button primary" href={authorization.url} target="_blank" rel="noopener noreferrer"
              onClick={(event) => {
                if (busy) event.preventDefault();
                else void answer('accept');
              }}>{t('Open the entry page') + ' '}<ArrowUpRight size={14} />
            </a>
          </div>
        </>
      ) : a.kind === 'input' ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void answer();
          }}
        >
          {a.params.questions?.map((q) => (
            <Field label={q.question} key={q.id}>
              {q.options?.length ? (
                <WorkspaceSelect
                  aria-label={q.question}
                  required
                  value={answers[q.id] || ''}
                  onValueChange={(choice) =>
                    setAnswers({ ...answers, [q.id]: choice })
                  }
                  options={[
                    { value: '', label: t('Select the answer'), disabled: true },
                    ...q.options.map((o) => ({
                      value: o.label,
                      label: o.label,
                      description: o.description,
                    })),
                  ]}
                />
              ) : (
                <input
                  required
                  value={answers[q.id] || ''}
                  onChange={(e) =>
                    setAnswers({ ...answers, [q.id]: e.target.value })
                  }
                />
              )}
            </Field>
          ))}
          <Submit busy={busy}>{t('Reply')}</Submit>
        </form>
      ) : persisting ? (
        <div className="approval-persistent">
          <p>{t('The agent may remember this choice for future actions of this type.')}</p>
          <div className="approval-actions">
            <button type="button" className="hub-button" disabled={busy}
              onClick={() => { setError(''); setPersisting(null); }}>{t('Back')}</button>
            <button type="button" className="hub-button primary" disabled={busy}
              onClick={() => void answer(persisting.value, true)}>{t(persisting.label)}</button>
          </div>
        </div>
      ) : (
        <div className="approval-actions">
          {a.method === 'session/request_permission' && !a.params.options?.some((o) => o.kind === 'reject_once') && (
            <button type="button" className="hub-button" disabled={busy} onClick={() => void answer(null)}>{t('Cancel')}</button>
          )}
          {choices?.map(({ value, label, primary, persistent }) => (
            <button key={value} type="button" disabled={busy}
              className={`hub-button ${primary ? 'primary' : ''}`}
              onClick={() => {
                if (persistent) {
                  setError('');
                  setPersisting({ value, label });
                } else void answer(value);
              }}>{t(label)}</button>
          ))}
        </div>
      )}
      <ErrorText error={error} />
    </div>
  );
}

export function AgentChat({
  session,
  project,
  machine,
  machines,
  initialCustomizeServiceId,
  noticeTarget,
  onReadingLatest,
  hub,
  onNewProject,
  onNewSession,
  onOpenSession,
  onAccounts,
  onOpenService,
  onOpenChanges,
  onOpenFile,
  disabled,
}: {
  session?: AgentSession;
  project?: HubProject;
  machine?: Server;
  machines: Server[];
  initialCustomizeServiceId?: string;
  noticeTarget?: { request?: number } | null;
  onReadingLatest: (atEnd: boolean) => void;
  hub: Hub;
  onNewProject: () => void;
  onNewSession: () => void;
  onOpenSession: (session: AgentSession) => void;
  onAccounts: () => void;
  onOpenService: (id: string) => void;
  onOpenChanges: (turnId: string) => void;
  onOpenFile: (file: WorkspaceFileReference) => void;
  disabled: boolean;
}) {
  const { t, locale } = useLanguage();
  const api = hub.api;
  const sessionId = session?.id;
  const [customizeServiceId, setCustomizeServiceId] = useState(() => initialCustomizeServiceId ||
    (sessionId ? chatCustomization.get(api)?.get(sessionId) || '' : ''));
  const [detail, setDetail] = useState<SessionDetail | null>(null),
    [composition, setComposition] = useState<ChatDraft>(() => {
      const saved = (sessionId && chatDrafts.get(api)?.get(sessionId)) || emptyChatDraft;
      const text = customizeServiceId ? splitServiceChatCommand(saved.text)?.content ?? saved.text : saved.text;
      return text === saved.text ? saved : { ...saved, text, mentions: shiftMentions(saved.mentions, text.length - saved.text.length) };
    }),
    [error, setError] = useState(''),
    [detailError, setDetailError] = useState(''),
    [sending, setSending] = useState(false),
    [changingMode, setChangingMode] = useState(false);
  const [nativeHandoff, setNativeHandoff] = useState(false);
  const [fieldPickerOpen, setFieldPickerOpen] = useState(false);
  const [sharedFields, setSharedFields] = useState<ChatServiceFieldSelection | null>(null);
  const [nativeMode, setNativeMode] = useState('workspace-write');
  const [changingExecution, setChangingExecution] = useState(false);
  const [autoApproveDialog, setAutoApproveDialog] = useState<string | null>(null);
  const [executionError, setExecutionError] = useState('');
  const [permissionsOpen, setPermissionsOpen] = useState(false);
  const [editing, setEditing] = useState<{ message: AgentMessage; text: string; offset: number } | null>(null);
  const [forking, setForking] = useState(false);
  const [editError, setEditError] = useState('');
  const [composerFocused, setComposerFocused] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const toolsId = useId();
  const [commandsRequested, setCommandsRequested] = useState(false);
  const [extensionsOpen, setExtensionsOpen] = useState(false);
  const [extensionsLoading, setExtensionsLoading] = useState(false);
  const [extensionsError, setExtensionsError] = useState('');
  const loadingExtensions = useRef(false);
  const [suggestionsDismissed, setSuggestionsDismissed] = useState(false);
  const [caret, setCaret] = useState<number | null>(null);
  const [suggestionSelection, setSuggestionSelection] = useState({ key: '', index: 0 });
  const commandMenuId = useId();
  const mentionMenuId = useId();
  const bottom = useRef<HTMLDivElement>(null),
    scroller = useRef<HTMLDivElement>(null),
    follow = useRef(true),
    composer = useRef<ChatEditorHandle>(null);
  const mounted = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const dragDepth = useRef(0);
  const [draggingFiles, setDraggingFiles] = useState(false);
  const handledTarget = useRef<typeof noticeTarget>(null);
  const { text: draft, mentions, attachments } = composition;
  const dictation = useBrowserDictation(completeDictation);
  const capture = dictation.capture;
  const finishingDictation = capture?.phase === 'stopping';
  const microphoneLabel = capture ? t('Stop the dictation') : t('Start dictating');
  function rememberComposition(next: ChatDraft) {
    if (sessionId) {
      let drafts = chatDrafts.get(api);
      if (!drafts) {
        drafts = new Map();
        chatDrafts.set(api, drafts);
      }
      if (next.text || next.attachments.length) drafts.set(sessionId, next);
      else drafts.delete(sessionId);
    }
    if (mounted.current) setComposition(next);
  }
  function rememberDraft(text: string, references: DraftMention[] = []) {
    rememberComposition({ text, mentions: references, attachments });
  }
  function addAttachments(files: File[]) {
    if (attachmentsDisabled || !files.length) return;
    const limit = chatAttachmentLimit([...attachments.map(({ file }) => file), ...files]);
    setError(limit);
    if (!limit) rememberComposition({
      ...composition,
      attachments: [...attachments, ...files.map((file) => ({ id: ++nextAttachmentId, file }))],
    });
  }
  async function reload() {
    if (!sessionId) return;
    const s = await api<SessionDetail>(`/hub/sessions/${sessionId}`);
    if (mounted.current && s.id === sessionId) {
      setDetail(s);
      setDetailError('');
      setError('');
    }
  }
  useEffect(() => {
    if (!sessionId) return;
    mounted.current = true;
    let alive = true;
    let loading = false;
    const poll = async () => {
      if (loading) return;
      loading = true;
      try {
        const s = await api<SessionDetail>(`/hub/sessions/${sessionId}`);
        if (alive) {
          setDetail(s);
          setDetailError('');
        }
      } catch (e) {
        if (alive) setDetailError((e as Error).message);
      } finally {
        loading = false;
      }
    };
    void poll();
    const timer = setInterval(poll, 1200);
    return () => {
      alive = false;
      mounted.current = false;
      clearInterval(timer);
    };
  }, [sessionId, api]);
  useEffect(() => {
    if (follow.current)
      bottom.current?.scrollIntoView({ behavior: 'instant', block: 'end' });
  }, [detail]);
  useEffect(() => {
    if (!noticeTarget || handledTarget.current === noticeTarget || !detail) return;
    const requested = noticeTarget.request;
    const card = requested && scroller.current?.querySelector<HTMLElement>(`[data-approval-version="${requested}"]`);
    if (requested && !card && session?.pendingRequest?.version === requested) return;
    handledTarget.current = noticeTarget;
    if (card) {
      follow.current = false;
      card.focus({ preventScroll: true });
      card.scrollIntoView({ block: 'start', behavior: 'instant' });
    } else {
      follow.current = true;
      bottom.current?.scrollIntoView({ block: 'end', behavior: 'instant' });
    }
  }, [noticeTarget, detail, session?.pendingRequest?.version]);
  useEffect(() => {
    if (!sessionId) return;
    let choices = chatCustomization.get(api);
    if (!choices) {
      if (!customizeServiceId) return;
      choices = new Map();
      chatCustomization.set(api, choices);
    }
    if (customizeServiceId) choices.set(sessionId, customizeServiceId);
    else choices.delete(sessionId);
  }, [api, customizeServiceId, sessionId]);
  const currentDetail = detail?.id === session?.id ? detail : null;
  const live = currentDetail || session;
  const drafting = !!live?.serviceDrafting;
  const harnessEnabled = live?.harnessEnabled === true;
  const delegated = live?.mcpTurn === true && activeSession(live);
  const autoApprove = !delegated && live?.autoApprove === true;
  const executionDisabled = disabled || changingExecution || !!session?.archived;
  const chatBusy =
    executionDisabled ||
    sending ||
    changingMode ||
    activeSession(live);
  const command = splitServiceChatCommand(draft);
  const commandAttached = !!command?.separated;
  const serviceChatAvailable = !!hub.data.capabilities?.serviceChat;
  const extensionsAvailable = !!hub.data.capabilities?.agentExtensions;
  const agentExtensions = currentDetail?.agentExtensions;
  const mentionsAvailable = !!hub.data.capabilities?.chatMentions;
  const attachmentsAvailable = !!hub.data.capabilities?.chatAttachments;
  const attachmentsDisabled = !attachmentsAvailable || disabled || sending || !!session?.archived;
  const chatOnHost = session?.machineId === hub.data.localMachineId;
  const executionAvailable = !!hub.data.capabilities?.chatExecution;
  const canEdit = hub.data.capabilities?.chatEditing && !chatBusy && !live?.nativeHandoffPending;
  const customizationsAvailable = !!hub.data.capabilities?.serviceWorkspace;
  const availableServices = session && customizationsAvailable ? hub.data.services : [];
  const pinned = session?.sshTarget;
  const contextualCardId = customizeServiceId || (live?.serviceCardId === null ? '' :
    live?.serviceCardId || session?.serviceId || (pinned?.kind === 'service' ? pinned.id : ''));
  const customizeService = availableServices.find((service) => service.id === contextualCardId);
  const missingCustomization = !!customizeServiceId && !customizeService;
  const serviceLink = customizeService || (session && availableServices.find((service) =>
    (service.id === session.serviceId || (pinned?.kind === 'service' && pinned.id === service.id)) &&
    serviceHasChat(service, session, hub.data.projects, machines.find((item) => item.id === service.machineId)?.platform)));
  const pinnedTarget = pinned?.kind === 'machine'
    ? machines.find((m) => m.id === pinned.id)
    : hub.data.services.find((s) => s.id === pinned?.id);
  const sshTargets = mentions.some(({ kind }) => kind !== 'project') ? []
    : currentDetail?.sshTargets ?? (pinned ? [{ ...pinned, name: pinnedTarget?.name, unavailable: !pinnedTarget }] : []);
  const commandUnavailable = !!command && !serviceChatAvailable;
  const fieldsNeedRequest = !!sharedFields && (!draft.trim() || (!command && draft.trimStart().startsWith('/')));
  const draftContent = commandAttached && command ? command.content : draft;
  const draftOffset = draft.length - draftContent.length;
  const editorMentions = useMemo(() => shiftMentions(mentions, -draftOffset), [mentions, draftOffset]);
  const suggestionsEnabled = composerFocused && !suggestionsDismissed && !disabled && !session?.archived && !capture;
  const commandQuery = !commandAttached && caret !== null ? chatCommandQuery(draft, caret) : null;
  const commandPrefix = commandsRequested ? '' : commandQuery?.prefix;
  const showCommandMenu = suggestionsEnabled && !commandAttached && commandPrefix !== undefined;
  const agentCommands: ChatCommand[] = session
    ? (agentExtensions?.commands ?? []).map((item) => ({ ...item, source: session.provider }))
    : [];
  const commandMatches = showCommandMenu
    ? [...chatCommands, ...agentCommands].filter(({ name }) => name.toLowerCase().startsWith(commandPrefix))
    : [];
  const commandMenuOpen = showCommandMenu && (extensionsAvailable || commandMatches.length > 0);
  const canLoadExtensions = extensionsAvailable && !chatBusy && !live?.nativeHandoffPending;
  const refreshExtensions = useCallback(async () => {
    if (!sessionId || loadingExtensions.current) return;
    loadingExtensions.current = true;
    setExtensionsLoading(true);
    setExtensionsError('');
    try {
      const path = `/hub/sessions/${sessionId}`;
      await api(path + '/extensions', 'POST', {});
      const next = await api<SessionDetail>(path);
      if (mounted.current) setDetail(next);
    } catch (reason) {
      if (mounted.current) setExtensionsError((reason as Error).message);
    } finally {
      loadingExtensions.current = false;
      if (mounted.current) setExtensionsLoading(false);
    }
  }, [api, sessionId]);
  useEffect(() => {
    if ((commandMenuOpen || extensionsOpen) && canLoadExtensions &&
      currentDetail && !agentExtensions && !extensionsLoading && !extensionsError) {
      const start = setTimeout(() => void refreshExtensions(), 0);
      return () => clearTimeout(start);
    }
  }, [commandMenuOpen, extensionsOpen, canLoadExtensions, currentDetail, agentExtensions,
    extensionsLoading, extensionsError, refreshExtensions]);
  const query = mentionsAvailable && caret !== null ? mentionQuery(draft, draftOffset + caret, mentions) : null;
  const mentionMenuOpen = !!query && suggestionsEnabled && !commandMenuOpen;
  const mentionMatches = mentionMenuOpen
    ? mentionOptions(machines, hub.data.services, hub.data.projects, query.query, chatOnHost)
    : [];
  const menuId = commandMenuOpen ? commandMenuId : mentionMenuOpen ? mentionMenuId : undefined;
  const matchCount = commandMenuOpen ? commandMatches.length : mentionMatches.length;
  const queryKey = commandMenuOpen ? `${commandMenuId}:${commandPrefix}`
    : query ? `${mentionMenuId}:${query.start}:${query.query}` : '';
  const activeSuggestion = suggestionSelection.key === queryKey && suggestionSelection.index < matchCount
    ? suggestionSelection.index : 0;
  function chooseMention(option: (typeof mentionMatches)[number]) {
    if (!query) return;
    if (mentions.length >= maxChatMentions) {
      setError(t('Up to {0} mentions in the message', maxChatMentions));
      setSuggestionsDismissed(true);
      return;
    }
    const text = mentionText(option.name);
    const rest = draft.slice(query.end);
    const suffix = !rest || /^[\p{L}\p{N}_@]/u.test(rest) ? ' ' : '';
    composer.current?.replace(query.start - draftOffset, query.end - draftOffset, suffix, { ...option, text });
    setSuggestionsDismissed(true);
  }
  function openMentions() {
    setToolsOpen(false);
    setCommandsRequested(false);
    setSuggestionsDismissed(false);
    if (query) {
      composer.current?.focus();
      return;
    }
    const { start, end } = composer.current?.getSelection() ?? { start: draftContent.length, end: draftContent.length };
    const insert = start && !/[\s([{«]/u.test(draftContent[start - 1]) ? ' @' : '@';
    composer.current?.replace(start, end, insert);
  }
  function openCommands() {
    setToolsOpen(false);
    setCommandsRequested(true);
    setSuggestionsDismissed(false);
    setExtensionsError('');
    composer.current?.focus();
  }
  function chooseCommand(option: ChatCommand) {
    const query = chatCommandQuery(draft);
    const end = query && option.name.toLowerCase().startsWith(query.prefix) ? query.end : 0;
    const next = `${option.name} ${draft.slice(end)}`;
    if (next.length > 32000) {
      setError(t('Messages can contain up to 32,000 characters'));
      return;
    }
    setToolsOpen(false);
    setCommandsRequested(false);
    setSuggestionsDismissed(true);
    if (customizeServiceId) setCustomizeServiceId('');
    rememberDraft(next, shiftMentions(mentions, next.length - draft.length));
    composer.current?.focus();
  }
  function removeCommand() {
    rememberDraft(draftContent, editorMentions);
    composer.current?.focus();
  }
  function customizeCard(id: string) {
    if (command) rememberDraft(command.content, shiftMentions(mentions, command.content.length - draft.length));
    setCustomizeServiceId(id);
    composer.current?.focus();
  }
  async function changeServiceMode(active: boolean) {
    if (!session || chatBusy || !serviceChatAvailable) return;
    if (active === drafting) {
      composer.current?.focus();
      return;
    }
    setChangingMode(true);
    setError('');
    try {
      await api('/hub/sessions/' + session.id + '/service-drafts', 'PATCH', {
        active,
      });
      await reload();
      if (active && mounted.current) composer.current?.focus();
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setChangingMode(false);
    }
  }
  async function changeExecution(
    key: 'harnessEnabled' | 'autoApprove',
    value: boolean,
  ) {
    if (!session || executionDisabled) return;
    const enablingAuto = key === 'autoApprove' && value;
    setChangingExecution(true);
    setExecutionError('');
    try {
      const updated = await hub.mutate<AgentSession>(
        `/sessions/${session.id}/execution`,
        { [key]: value, ...(enablingAuto ? { confirmAutoApprove: true } : {}) },
        'PATCH',
      );
      setDetail((current) =>
        current?.id === updated.id
          ? {
              ...current,
              autoApprove: updated.autoApprove,
              harnessEnabled: updated.harnessEnabled,
            }
          : current,
      );
      if (enablingAuto) setAutoApproveDialog(null);
    } catch (reason) {
      setExecutionError((reason as Error).message);
    } finally {
      setChangingExecution(false);
    }
  }
  function chooseAutoApprove(automatic: boolean) {
    if (!session || automatic === autoApprove) return;
    if (automatic) {
      setExecutionError('');
      setAutoApproveDialog(session.id);
    } else void changeExecution('autoApprove', false);
  }
  async function clearServiceCard() {
    if (!session || chatBusy) return;
    setChangingMode(true);
    setError('');
    try {
      await api('/hub/sessions/' + session.id + '/service-drafts', 'PATCH', { serviceCardId: null });
      setCustomizeServiceId('');
      await reload();
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setChangingMode(false);
    }
  }
  async function clearSshTargets() {
    if (!session || chatBusy) return;
    setChangingMode(true);
    try {
      await hub.mutate(`/sessions/${session.id}`, { clearSshTargets: true }, 'PATCH');
      await reload();
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setChangingMode(false);
    }
  }
  async function forkEditedMessage() {
    if (!session || !editing || !canEdit || forking ||
      editing.text.length > 32000 || (!editing.text.trim() && !editing.message.attachments?.length)) return;
    const { message, text, offset } = editing;
    setForking(true);
    setEditError('');
    try {
      const attachments = await Promise.all((message.attachments || []).map(async (attachment) => {
        const response = await fetch(`/api/hub/sessions/${session.id}/attachments/${encodeURIComponent(attachment.id)}`);
        if (!response.ok) throw new Error(t('Could not reload the original attachments.'));
        const file = new File([await response.blob()], attachment.name, { type: attachment.imageType || '' });
        return { id: ++nextAttachmentId, file };
      }));
      if (!mounted.current) return;
      const fork = await hub.mutate<AgentSession>(`/sessions/${session.id}/fork`, { messageId: message.id });
      const references = (message.mentions || []).flatMap((mention) => {
        if (mention.start === undefined || mention.end === undefined) return [];
        const start = mention.start + offset, end = mention.end + offset;
        return text.slice(start, end) === mention.text ? [{ ...mention, start, end }] : [];
      });
      let drafts = chatDrafts.get(api);
      if (!drafts) chatDrafts.set(api, (drafts = new Map()));
      drafts.set(fork.id, { text, mentions: references, attachments });
      if (mounted.current) onOpenSession(fork);
    } catch (reason) {
      setEditError((reason as Error).message);
    } finally {
      setForking(false);
    }
  }
  function completeDictation(text: string, sendWhenReady: boolean) {
    const separator = draft && !/\s$/u.test(draft) ? ' ' : '';
    const room = 32000 - draft.length - separator.length;
    const insert = text.slice(0, Math.max(0, room)).trimEnd();
    if (text.length > room) setError(t('Messages can contain up to 32,000 characters'));
    if (!insert) return;
    const next = { ...composition, text: draft + separator + insert };
    rememberComposition(next);
    if (sendWhenReady && text.length <= room) void send(false, next);
  }
  function submit() {
    if (chatBusy || commandUnavailable || missingCustomization || fieldsNeedRequest) return;
    if (dictation.stop(true)) return;
    dictation.clearError();
    void send();
  }
  async function send(confirmNativeHandoff = false, sent = composition) {
    if (!session || (!sent.text.trim() && !sent.attachments.length) || chatBusy || missingCustomization ||
      (!serviceChatAvailable && splitServiceChatCommand(sent.text))) return;
    if (sharedFields && (!sent.text.trim() || (!splitServiceChatCommand(sent.text) && sent.text.trimStart().startsWith('/')))) {
      setError(t('Send a text request to share service fields.'));
      return;
    }
    if (live?.nativeHandoffPending && !confirmNativeHandoff) {
      setNativeHandoff(true);
      return;
    }
    setNativeHandoff(false);
    const savedDraft = chatDrafts.get(api)?.get(session.id);
    setSending(true);
    setSharedFields(null);
    setError('');
    try {
      const message = {
        message: sent.text,
        ...(confirmNativeHandoff
          ? {
              confirmNativeHandoff,
              ...(session.provider === 'codex' ? { nativeMode } : {}),
            }
          : {}),
        ...(mentionsAvailable && sent.mentions.length ? {
          mentions: sent.mentions.map(({ kind, id, start, end }) => ({ kind, id, start, end })),
        } : {}),
        ...(customizeServiceId && !splitServiceChatCommand(sent.text) ? { customizeServiceId } : {}),
        ...(sharedFields ? { serviceFields: {
          serviceId: sharedFields.serviceId,
          fields: sharedFields.fields.map(({ id, revision }) => ({ id, revision })),
        } } : {}),
      };
      let payload: typeof message | FormData = message;
      if (sent.attachments.length) {
        const form = new FormData();
        form.set('message', JSON.stringify(message));
        for (const { file } of sent.attachments) form.append('files', file);
        payload = form;
      }
      await api(`/hub/sessions/${session.id}/message`, 'POST', payload);
      if (customizeServiceId) setCustomizeServiceId('');
      const drafts = chatDrafts.get(api);
      const latest = drafts?.get(session.id);
      if (latest === savedDraft) rememberComposition(emptyChatDraft);
      else if (latest && sent.attachments.length) {
        rememberComposition({ ...latest, attachments: latest.attachments.filter((file) => !sent.attachments.includes(file)) });
      }
      if (mounted.current) {
        follow.current = true;
        await Promise.allSettled([reload(), hub.refresh()]);
        composer.current?.focus();
      } else {
        void hub.refresh().catch(() => {});
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSending(false);
    }
  }
  const messages = currentDetail?.messages || [];
  const batches = currentDetail?.serviceBatches || [];
  const customizations = currentDetail?.serviceCustomizations || [];
  const messageIds = new Set(messages.map((message) => message.id));
  function renderServiceBatch(batch: ServiceConversationBatch) {
    return (
      session && (
        <ServiceChatBatch
          key={batch.id}
          batch={batch}
          sessionId={session.id}
          hub={hub}
          machines={machines}
          disabled={chatBusy}
          onRefresh={reload}
          onOpen={onOpenService}
          onRefine={() => {
            setCustomizeServiceId('');
            void changeServiceMode(true);
          }}
          onCustomize={customizeCard}
        />
      )
    );
  }
  function renderCustomization(draft: ServiceCustomizationDraft) {
    return session && <ServiceCustomizationCard
      key={draft.id}
      draft={draft}
      sessionId={session.id}
      hub={hub}
      disabled={chatBusy}
      onOpen={onOpenService}
      onRefine={() => customizeCard(draft.serviceId)}
      onRefresh={reload}
    />;
  }
  return (
    <div className="chat-layout">
      {editing && (
        <Modal title={t('Edit message')}
          description={t('Open the edited draft in a new chat. It carries recent text before this message and uses the current project files.')}
          wide onClose={() => { if (!forking) setEditing(null); }}>
          <form className="hub-form" onSubmit={(event) => {
            event.preventDefault();
            void forkEditedMessage();
          }}>
            <Field label={t('Message')}>
              <textarea rows={5} value={editing.text} maxLength={32000} disabled={forking}
                onChange={(event) => setEditing({ ...editing, text: event.target.value })} />
            </Field>
            <ErrorText error={editError} />
            <div className="form-actions">
              <button type="button" className="hub-button" disabled={forking} onClick={() => setEditing(null)}>{t('Cancel')}</button>
              <Submit busy={forking} disabled={!canEdit || editing.text.length > 32000 ||
                (!editing.text.trim() && !editing.message.attachments?.length)}>{t('Open edited draft')}</Submit>
            </div>
          </form>
        </Modal>
      )}
      {session && fieldPickerOpen && (
        <ChatServiceFields api={api} services={availableServices}
          initialServiceId={serviceLink?.id} initial={sharedFields}
          onAttach={(selection) => { setSharedFields(selection); setFieldPickerOpen(false); }}
          onClose={() => setFieldPickerOpen(false)} />
      )}
      {session && autoApproveDialog === session.id && (
        <Modal
          title={t('Turn on auto-approve?')}
          description={t('New eligible tool requests will be approved once per action. Open requests, SSH actions, and sign-ins still need your response.')}
          onClose={() => {
            if (!changingExecution) setAutoApproveDialog(null);
          }}
        >
          {session.mcpConnectionName && (
            <p className="mcp-warning">{t('External clients cannot send new tasks to this chat while auto-approve is on.')}</p>
          )}
          <ErrorText error={executionError} />
          <div className="form-actions">
            <button
              className="hub-button"
              type="button"
              disabled={changingExecution}
              onClick={() => setAutoApproveDialog(null)}
            >{t('Cancel')}</button>
            <button
              className="hub-button auto-approve-confirm"
              type="button"
              disabled={executionDisabled || delegated}
              onClick={() => void changeExecution('autoApprove', true)}
            >
              {changingExecution ? t('Enabling…') : t('Enable auto-approve')}
            </button>
          </div>
        </Modal>
      )}
      {session && nativeHandoff && (
        <Modal
          title={t('Continue chatting on MayPlane')}
          description={t('Complete the current move in the original application before sending. the chat will continue on the same machine and in the same folder.')}
          onClose={() => setNativeHandoff(false)}
        >
          {session.provider === 'codex' && (
            <Field label={t('Workspace access')}>
              <WorkspaceSelect
                aria-label={t('Workspace access')}
                value={nativeMode}
                onValueChange={setNativeMode}
                options={[
                  {
                    value: 'workspace-write',
                    label: t('Workspace changes'),
                  },
                  { value: 'read-only', label: t('Read-only') },
                ]}
              />
            </Field>
          )}
          <div className="form-actions">
            <button
              type="button"
              className="hub-button"
              onClick={() => setNativeHandoff(false)}
            >{t('Cancel')}</button>
            <button
              type="button"
              className="hub-button primary"
              disabled={chatBusy}
              onClick={() => void send(true)}
            >{t('Continue and send')}</button>
          </div>
        </Modal>
      )}
      {session && extensionsOpen && (
        <ChatExtensions
          provider={session.provider}
          extensions={agentExtensions}
          busy={!canLoadExtensions}
          loading={extensionsLoading}
          error={extensionsError}
          onClose={() => setExtensionsOpen(false)}
          onRefresh={() => void refreshExtensions()}
        />
      )}
      {session?.nativeSource && (
        <div className="native-chat-notice">
          <span>{t('Machine chat · Finish the turn in the original app before sending.')}</span>
          <button
            type="button"
            className="text-button"
            disabled={
              sending || activeSession(live) || disabled ||
              machine?.status === 'offline'
            }
            onClick={async () => {
              setSending(true);
              try {
                await hub.mutate(`/sessions/${session.id}/sync`);
                await reload();
              } catch (e) {
                setError((e as Error).message);
              } finally {
                setSending(false);
              }
            }}
          >
            <RefreshCw size={14} />{t('Update the story')}</button>
        </div>
      )}
      <div
        className="chat-scroll"
        ref={scroller}
        onScroll={() => {
          const el = scroller.current;
          if (el) {
            follow.current =
              el.scrollHeight - el.scrollTop - el.clientHeight < 100;
            onReadingLatest(follow.current);
          }
        }}
      >
        {session && !currentDetail && !detailError ? (
          <output className="workspace-loading"><LoaderCircle className="spin" size={18} />{' ' + t('Loading messages…')}</output>
        ) : !messages.length && !batches.length && !customizations.length && !currentDetail?.approvals.length && !activeSession(live) && !detailError ? (
          <div className="chat-welcome">
            <div className="welcome-mark">
              <Code2 size={32} />
            </div>
            <h2>{session?.archived ? t('No messages in this chat') : t('Where do we start?')}</h2>
            <p>
              {session
                ? `${providerNames[session.provider]} · ${project?.name || t('No project')} · ${machine?.name || t('pick-up')}.`
                : t('Choose a project or start a dialogue with an agent.')}
            </p>
            {session ? !session.archived && (
              <div className="prompt-suggestions">
                {(session.projectId
                  ? [
                      {
                        icon: Search,
                        text: t('Understand the architecture of the project'),
                        sub: t('Structure, stack, and entry points'),
                      },
                      {
                        icon: Bug,
                        text: t('Find the cause of the errors'),
                        sub: t('Checks and a proposed fix'),
                      },
                      {
                        icon: Sparkles,
                        text: t('Suggest improvements to the project'),
                        sub: t('Ideas based on current code'),
                      },
                    ]
                  : [
                      {
                        icon: Sparkles,
                        text: t('What do you know?'),
                        sub: t('Agent capabilities and available tools'),
                      },
                      {
                        icon: Search,
                        text: t('Help me figure it out'),
                        sub: t('We\'ll discuss the idea and make a plan'),
                      },
                      {
                        icon: Code2,
                        text: t('Explain the technical question'),
                        sub: t('Ask a question without reference to the project'),
                      },
                    ]
                ).map(({ icon: Icon, text, sub }) => (
                  <button
                    key={text}
                    disabled={disabled}
                    onClick={() => {
                      rememberDraft(text);
                      composer.current?.focus();
                    }}
                  >
                    <Icon size={18} />
                    <strong>{text}</strong>
                    <span>{sub}</span>
                  </button>
                ))}
              </div>
            ) : (
              <div className="welcome-actions">
                <button
                  className="hub-button primary"
                  disabled={disabled}
                  onClick={onNewProject}
                >
                  <Folder size={17} />{t('Add project')}</button>
                <button
                  className="hub-button"
                  disabled={disabled}
                  onClick={onNewSession}
                >{t('Start a dialogue') + ' '}<ArrowUp size={16} />
                </button>
              </div>
            )}
            {!session && (
              <div className="welcome-providers">
                <span>
                  <AgentIcon provider="codex" />
                  Codex
                </span>
                <span>
                  <AgentIcon provider="opencode" />
                  OpenCode
                </span>
                <span><AgentIcon provider="claude" /> Claude Code</span>
                <span className="muted">{t('Any of your machines')}</span>
              </div>
            )}
          </div>
        ) : (
          <div className="conversation">
            {messages.map((m) => {
              const content = m.harnessOutput
                ? (harnessReport(m.content)?.text ?? m.content)
                : m.content;
              const text = m.serviceCustomizationOutput
                ? (serviceCustomizationBlock(content)?.text ?? serviceChatBlock(content)?.text ?? content)
                : m.serviceOutput
                ? (serviceChatBlock(content)?.text ?? content)
                : content;
              const canCopy = m.role === 'user' || m.role === 'assistant';
              const copyText = m.role === 'user' && m.command
                ? (text ? `${m.command} ${text}` : m.command)
                : text;
              return (
                <article key={m.id} className={`chat-message ${m.role}`}>
                  {m.role === 'tool' ? (
                    <details>
                      <summary>
                        <Terminal size={14} />{t('Agent\'s action')}<ChevronDown size={13} />
                      </summary>
                      <pre>{m.content}</pre>
                    </details>
                  ) : (
                    <>
                      <div className="message-author">
                        {m.role === 'user'
                          ? t('You')
                          : m.role === 'system'
                            ? t('System')
                            : providerNames[session!.provider]}
                        <time>
                          {new Date(m.createdAt).toLocaleTimeString(locale, {
                            hour: '2-digit',
                            minute: '2-digit',
                          })}
                        </time>
                      </div>
                      {m.role === 'user' &&
                        m.command === serviceChatCommand && (
                          <div className="message-command">
                            <ServiceCommandTag />
                          </div>
                        )}
                      {text && (
                        <ChatMarkdown
                          text={text}
                          mentions={m.mentions}
                          root={live?.cwd || project?.path || machine?.homePath}
                          onOpenFile={onOpenFile}
                        />
                      )}
                      {!!m.attachments?.length && <SentAttachments sessionId={session!.id} files={m.attachments} />}
                      {!!m.serviceFieldLabels?.length && <p className="hub-note">{t('Shared service fields') + ' · ' + m.serviceFieldLabels.join(', ')}</p>}
                      {m.role === 'user' && currentDetail?.changedTurns?.includes(m.id) && (
                        <button type="button" className="text-button chat-turn-changes" onClick={() => onOpenChanges(m.id)}>
                          <FileDiff size={14} />{' ' + t('Changes from this request')}</button>
                      )}
                      {batches
                        .filter((batch) => batch.messageId === m.id)
                        .map(renderServiceBatch)}
                      {customizations.filter((draft) => draft.messageId === m.id).map(renderCustomization)}
                      {((canCopy && copyText) || (canEdit && m.role === 'user')) && (
                        <div className="message-actions">
                          {canCopy && copyText && <CopyButton value={copyText} />}
                          {canEdit && m.role === 'user' && (
                            <button type="button" className="icon-button" aria-label={t('Edit message')} title={t('Edit message')}
                              onClick={() => {
                                setEditError('');
                                setEditing({ message: m, text: copyText, offset: copyText.length - text.length });
                              }}><Pencil size={15} /></button>
                          )}
                        </div>
                      )}
                    </>
                  )}
                </article>
              );
            })}
            {batches
              .filter((batch) => !messageIds.has(batch.messageId))
              .map((batch) => (
                <article key={batch.id} className="chat-message assistant">
                  {renderServiceBatch(batch)}
                </article>
              ))}
            {customizations.filter((draft) => !messageIds.has(draft.messageId)).map((draft) => (
              <article key={draft.id} className="chat-message assistant">
                {renderCustomization(draft)}
              </article>
            ))}
            {currentDetail?.approvals.map((a) => (
              <ApprovalCard
                key={a.id}
                approval={a}
                session={currentDetail}
                hub={hub}
                onDone={reload}
              />
            ))}
            {activeSession(live) && !currentDetail?.approvals.length && (
              <div className="agent-working">
                <LoaderCircle size={15} className="spin" />
                {live ? t(sessionLabels[live.status]) : t('Connection')}
                <span>{t('You can stop at any moment')}</span>
              </div>
            )}
          </div>
        )}
        <div ref={bottom} />
      </div>
      {session && (
        <div className="composer-area">
          <ErrorText
            error={
              missingCustomization ? t('The card is not available from this chat.') : commandUnavailable
                ? t('The /services command is available after updating the MayPlane server part.')
                : error || detailError || live?.authError || currentDetail?.errorMessage || ''
            }
          />
          <ErrorText error={dictation.error} />
          {live?.authError && (
            <button className="hub-button" type="button" onClick={onAccounts}>{t('Connect the account in the settings')}</button>
          )}
          {autoApproveDialog !== session.id && <ErrorText error={executionError} />}
          <div className="composer-entry">
            {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- The file picker provides the keyboard alternative to dropping files. */}
            <form
              className={`chat-composer ${disabled || session.archived ? 'disabled' : ''}${commandAttached ? ' with-command' : ''}${draggingFiles && !attachmentsDisabled ? ' dragging-files' : ''}`}
              onSubmit={(e) => {
                e.preventDefault();
                submit();
              }}
              onDragEnter={(e) => {
                if (!e.dataTransfer.types.includes('Files')) return;
                e.preventDefault();
                if (++dragDepth.current === 1) setDraggingFiles(true);
              }}
              onDragOver={(e) => {
                if (!e.dataTransfer.types.includes('Files')) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = attachmentsDisabled ? 'none' : 'copy';
              }}
              onDragLeave={() => {
                if (dragDepth.current > 0 && --dragDepth.current === 0) setDraggingFiles(false);
              }}
              onDrop={(e) => {
                e.preventDefault();
                dragDepth.current = 0;
                setDraggingFiles(false);
                addAttachments(Array.from(e.dataTransfer.files));
              }}
            >
              {!!attachments.length && (
                <ul className="chat-attachments draft" aria-label={t('Attached files')}>
                  {attachments.map((file) => (
                    <DraftAttachmentChip
                      key={file.id}
                      attachment={file}
                      disabled={attachmentsDisabled}
                      onRemove={() => {
                        setError('');
                        rememberComposition({ ...composition, attachments: attachments.filter((item) => item !== file) });
                      }}
                    />
                  ))}
                </ul>
              )}
              {commandAttached && (
                <div className="composer-command-token">
                  <ServiceCommandTag onRemove={removeCommand} />
                </div>
              )}
              <ChatEditor
                ref={composer}
                hidden={!!capture}
                controls={menuId}
                activeDescendant={menuId && matchCount ? `${menuId}-${activeSuggestion}` : undefined}
                text={draftContent}
                mentions={editorMentions}
                maxLength={32000 - draftOffset}
                placeholder={
                  session.archived
                    ? t('Archived chat')
                    : customizeService
                      ? t('What to change for "') + customizeService.name + '»?'
                    : drafting || commandAttached
                      ? t('What to do with the service or its card?')
                      : t('Message to agent…')
                }
                disabled={disabled || session.archived}
                onFocus={() => {
                  setComposerFocused(true);
                  setSuggestionsDismissed(false);
                }}
                onBlur={() => {
                  setComposerFocused(false);
                  setCommandsRequested(false);
                }}
                onCaret={setCaret}
                onPasteFiles={(data) => {
                  if (attachmentsDisabled) return false;
                  const files = clipboardFiles(data);
                  if (!files.length) return false;
                  addAttachments(files);
                  return true;
                }}
                onChange={({ text, mentions }) => {
                  dictation.clearError();
                  setCommandsRequested(false);
                  setSuggestionsDismissed(false);
                  if (customizeServiceId && splitServiceChatCommand(text)) setCustomizeServiceId('');
                  rememberDraft(
                    draft.slice(0, draftOffset) + text,
                    shiftMentions(mentions, draftOffset),
                  );
                }}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.key === 'Process') return;
                  if (menuId && e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    setCommandsRequested(false);
                    setSuggestionsDismissed(true);
                    return;
                  }
                  if (matchCount) {
                    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                      e.preventDefault();
                      setSuggestionSelection({ key: queryKey,
                        index: (activeSuggestion + (e.key === 'ArrowUp' ? -1 : 1) + matchCount) % matchCount,
                      });
                      return;
                    }
                    if (!e.shiftKey && (e.key === 'Enter' || e.key === 'Tab')) {
                      e.preventDefault();
                      if (commandMenuOpen) chooseCommand(commandMatches[activeSuggestion]);
                      else chooseMention(mentionMatches[activeSuggestion]);
                      return;
                    }
                  }
                  if (
                    commandAttached &&
                    e.key === 'Backspace'
                  ) {
                    const selection = composer.current?.getSelection();
                    if (selection?.start === 0 && selection.end === 0) {
                      e.preventDefault();
                      removeCommand();
                      return;
                    }
                  }
                  if (
                    e.key === 'Enter' &&
                    !e.shiftKey &&
                    !window.matchMedia('(pointer: coarse)').matches
                  ) {
                    e.preventDefault();
                    submit();
                  }
                }}
              />
              {capture && (
                <div className="chat-editor composer-dictation">
                  <output className="composer-dictation-status">
                    {finishingDictation ? t('Finishing the recognition…')
                      : capture.phase === 'starting' ? t('Let\'s get the microphone on.') : t('Dictating…')}
                  </output>
                  {capture.text}
                </div>
              )}
              {!session.archived && (sharedFields || harnessEnabled || drafting || contextualCardId || sshTargets.length > 0) && (
                <div className="composer-context" aria-label={t('Chat modes')}>
                  {sharedFields && (
                    <>
                      <span className="chat-ssh-target">
                        <LockKeyhole size={13} />{t('Next message') + ' · ' + sharedFields.fields.map(({ label }) => label).join(', ')}
                      </span>
                      <button type="button" className="text-button" disabled={sending} onClick={() => setSharedFields(null)}>
                        {t('Remove shared fields')}
                      </button>
                      {fieldsNeedRequest && !!draft.trim() && <span>{t('Send a text request to share service fields.')}</span>}
                    </>
                  )}
                  {harnessEnabled && <span>Harness²</span>}
                  {drafting && <span>{t('Context of services')}</span>}
                  {customizeService && <span>{t('Card ·') + ' '}{customizeService.name}</span>}
                  {contextualCardId && (
                    <button type="button" className="text-button" disabled={chatBusy} onClick={() => void clearServiceCard()}>
                      {t('Remove the card from context')}
                    </button>
                  )}
                  {sshTargets.map((target) => (
                    <span key={`${target.kind}:${target.id}`} className="chat-ssh-target">
                      <Terminal size={13} />SSH · {target.name || t('Target')}{target.unavailable && (' ' + t('· Select again'))}
                    </span>
                  ))}
                  {sshTargets.length > 0 && currentDetail?.sshTargets && (
                    <button type="button" className="text-button" disabled={chatBusy} onClick={() => void clearSshTargets()}>{t('Reset SSH targets')}</button>
                  )}
                </div>
              )}
              {!session.archived && (
                <div className="composer-service-mode" id={toolsId} hidden={!toolsOpen}>
                  {hub.data.capabilities?.serviceFieldSharing && !!availableServices.length && (
                    <button type="button" className="chat-service-trigger" aria-haspopup="dialog"
                      disabled={chatBusy} onClick={() => { setToolsOpen(false); setFieldPickerOpen(true); }}>
                      <LockKeyhole size={15} />{t('Share service fields')}
                    </button>
                  )}
                  {mentionsAvailable && (
                    <button type="button" className="chat-service-trigger" title={t('Mention a server, service or project')}
                      aria-label={t('Mention a server, service or project')} aria-expanded={mentionMenuOpen}
                      disabled={disabled} onMouseDown={(e) => e.preventDefault()} onClick={openMentions}>
                      <AtSign size={15} />{' ' + t('Mention')}</button>
                  )}
                  <button
                    type="button"
                    className="chat-service-trigger"
                    aria-expanded={commandMenuOpen}
                    aria-controls={commandMenuOpen ? commandMenuId : undefined}
                    disabled={disabled || (!serviceChatAvailable && !extensionsAvailable) || commandAttached}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={openCommands}
                  >
                    <Slash size={15} />{t('Commands')}</button>
                  {extensionsAvailable && (
                    <button type="button" className="chat-service-trigger" aria-haspopup="dialog"
                      onClick={() => {
                        setToolsOpen(false);
                        setExtensionsError('');
                        setExtensionsOpen(true);
                      }}>
                      <Puzzle size={15} />{' ' + t('Extensions')}</button>
                  )}
                  {drafting && (
                    <button
                      type="button"
                      className="chat-service-trigger"
                      disabled={chatBusy || !serviceChatAvailable}
                      onClick={() => void changeServiceMode(false)}
                    >
                      {changingMode && <LoaderCircle size={14} className="spin" />}{t('Remove the context of services')}</button>
                  )}
                  {serviceLink && <button type="button" className="chat-service-trigger" onClick={() => onOpenService(serviceLink.id)}>{t('Service card') + ' '}<ArrowUpRight size={13} />
                  </button>}
                  {executionAvailable && (
                    <ChatExecutionSwitch
                      label="Harness²"
                      hint={t('The agent will compare approaches, check the selected option and take into account observations from this chat.')}
                      checked={harnessEnabled}
                      disabled={chatBusy}
                      onClick={() => void changeExecution('harnessEnabled', !harnessEnabled)}
                    />
                  )}
                  {(drafting || commandAttached) && (
                    <span>
                      {chatOnHost
                        ? t('Name the server or select it with @. You can also send a repository link.')
                        : providerNames[session.provider] + ' ' + t('it uses the context of this chat, and you can also send a link to the repository.')}
                    </span>
                  )}
                </div>
              )}
              <div className="composer-toolbar">
                <div className="composer-settings">
                  {attachmentsAvailable && !session.archived && (
                    <>
                      <input
                        type="file"
                        ref={fileInput}
                        multiple
                        hidden
                        onChange={(e) => {
                          addAttachments(Array.from(e.currentTarget.files || []));
                          e.currentTarget.value = '';
                        }}
                      />
                      <button
                        className="composer-attach"
                        type="button"
                        disabled={attachmentsDisabled}
                        onClick={() => fileInput.current?.click()}
                        aria-label={t('Attach files')}
                        title={t('Attach files')}
                      >
                        <Paperclip size={18} />
                      </button>
                    </>
                  )}
                  {!session.archived && (
                    <button
                      type="button"
                      className="composer-tools-trigger"
                      aria-label={t('Chat tools')}
                      title={t('Chat tools')}
                      aria-expanded={toolsOpen}
                      aria-controls={toolsId}
                      onClick={() => setToolsOpen(!toolsOpen)}
                    >
                      <SlidersHorizontal size={17} />
                      <span>{t('Tools')}</span>
                    </button>
                  )}
                  <div className="composer-agent" title={providerNames[session.provider]}>
                    <AgentIcon provider={session.provider} />
                    <strong>{providerNames[session.provider]}</strong>
                  </div>
                  <ChatModelSettings
                    onAccounts={onAccounts}
                    key={session.id}
                    hub={hub}
                    session={live || session}
                    disabled={
                      disabled ||
                      sending ||
                      activeSession(live) ||
                      session.archived
                    }
                  />
                  {executionAvailable && !session.archived && (
                    <Popover open={permissionsOpen} onOpenChange={setPermissionsOpen}>
                      <PopoverTrigger type="button" className="chat-model-trigger composer-permissions"
                        data-auto={autoApprove} disabled={executionDisabled}
                        title={t('Action approvals')} aria-label={t('Action approvals')}>
                        {autoApprove ? <ShieldAlert size={15} /> : <ShieldCheck size={15} />}
                        <span>{live?.agentMode ? t(agentModeLabel(live.agentMode))
                          : autoApprove ? t('Auto-approve') : t('Ask first')}</span>
                        <ChevronDown size={12} />
                      </PopoverTrigger>
                      <PopoverContent align="start" side="top" className="chat-permissions-popup" aria-label={t('Action approvals')}>
                        {permissionsOpen && hub.data.capabilities?.chatAgentModes && (
                          <ChatAgentModes api={api} sessionId={session.id}
                            disabled={chatBusy || !!live?.nativeHandoffPending} onChange={reload} />
                        )}
                        <strong>{t('Action approvals')}</strong>
                        {session.provider === 'codex' && (
                          <small>{session.mode === 'read-only' ? t('Read-only sandbox') : t('Project sandbox')}</small>
                        )}
                        <div className="chat-permissions-options">
                          {([false, true] as const).map((automatic) => (
                            <button type="button" key={String(automatic)}
                              aria-pressed={automatic === autoApprove}
                              disabled={automatic && delegated}
                              onClick={() => {
                                setPermissionsOpen(false);
                                chooseAutoApprove(automatic);
                              }}>
                              {automatic ? <ShieldAlert size={16} /> : <ShieldCheck size={16} />}
                              <span>
                                <strong>{automatic ? t('Auto-approve') : t('Ask first')}</strong>
                                <small>{automatic
                                  ? delegated ? t('MCP tasks require manual approval.') : t('Approve eligible one-time tool requests automatically.')
                                  : t('Review each action that needs permission.')}</small>
                              </span>
                              {automatic === autoApprove && <Check size={15} />}
                            </button>
                          ))}
                        </div>
                      </PopoverContent>
                    </Popover>
                  )}
                </div>
                <div className="composer-actions">
                  <AgentLimitsControl
                    key={`${session.id}:${live?.accountId || 'native'}`}
                    hub={hub}
                    machineId={session.machineId}
                    provider={session.provider}
                    accountId={live?.accountId || null}
                    sessionId={session.id}
                    usage={currentDetail?.usage}
                    disabled={disabled}
                  />
                  {(!session.archived || capture) && (
                    <button
                      type="button"
                      className="composer-attach composer-microphone"
                      data-recording={!!capture}
                      disabled={finishingDictation || (!capture && (disabled || sending))}
                      aria-label={microphoneLabel}
                      title={microphoneLabel}
                      onClick={() => {
                        if (capture) dictation.stop();
                        else {
                          setError('');
                          dictation.start();
                        }
                      }}
                    >
                      {finishingDictation ? <LoaderCircle className="spin" size={17} />
                        : capture ? <Square size={13} fill="currentColor" /> : <Mic size={18} />}
                    </button>
                  )}
                  {activeSession(live) ? (
                    <button
                      type="button"
                      className="send-button stop"
                      aria-label={t('Stop agent')}
                      onClick={async () => {
                        try {
                          await hub.mutate(`/sessions/${session.id}/stop`);
                          await reload();
                        } catch (e) {
                          setError((e as Error).message);
                        }
                      }}
                    >
                      <Square size={14} fill="currentColor" />
                    </button>
                  ) : (
                    <button
                      className="send-button"
                      type="submit"
                      disabled={finishingDictation || (!capture && (!draft.trim() && !attachments.length || fieldsNeedRequest)) || chatBusy || commandUnavailable || missingCustomization}
                      aria-label={t('Send message')}
                    >
                      {sending || finishingDictation ? (
                        <LoaderCircle className="spin" size={18} />
                      ) : (
                        <ArrowUp size={20} />
                      )}
                    </button>
                  )}
                </div>
              </div>
            </form>
            {commandMenuOpen && (
              <ChatCommandPicker
                id={commandMenuId}
                available={serviceChatAvailable}
                options={commandMatches}
                active={activeSuggestion}
                onSelect={chooseCommand}
                loading={extensionsLoading}
                error={extensionsError}
              />
            )}
            {mentionMenuOpen && (
              <MentionPicker id={mentionMenuId} options={mentionMatches} active={activeSuggestion} onSelect={chooseMention} />
            )}
          </div>
          <p className="composer-footnote">
            <span>
              <Folder size={12} />
              {session.cwd || project?.path || t('No project')}
            </span>
            <span>
              {matchCount
                ? t('↑ ↓ Select · Enter or Tab Add · Esc Close')
                : t('Enter - send · Shift + Enter - new line')}
            </span>
          </p>
        </div>
      )}
    </div>
  );
}
