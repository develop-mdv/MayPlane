'use client';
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
  type HubProject,
  type HubService,
  type AgentProvider,
  type ServiceConversationBatch,
  type ServiceCustomizationDraft,
  type ChatMention,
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
import { PathField } from './path-picker';
import { ChatEditor, type ChatEditorHandle, type DraftMention } from './chat-editor';
import { DraftAttachmentChip, SentAttachments, type DraftAttachment } from './chat-attachments';
import { chatAttachmentLimit, clipboardFiles } from '@/lib/chat-attachments.mjs';
import { MentionPicker, MentionTag, mentionOptions } from './chat-mentions';
import {
  inlineMentionRanges,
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
  risky = false,
  onClick,
}: {
  label: string;
  hint: string;
  checked: boolean;
  disabled: boolean;
  risky?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      className={`chat-execution-switch${risky ? ' risky' : ''}`}
      title={hint}
      disabled={disabled}
      onClick={onClick}
    >
      {risky && <ShieldAlert size={13} aria-hidden="true" />}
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
    <Modal title="Новый чат" onClose={onClose}>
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
          <Field label="Где запустить агента">
            <WorkspaceSelect
              aria-label="Где запустить агента"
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
                  label: `На машине · ${machines.find((m) => m.id === serviceLocation?.machineId)?.name || targetMachine?.name || 'Машина'}`,
                },
                {
                  value: 'host',
                  label: 'На хосте панели с целью в чате по SSH',
                },
              ]}
            />
            {viaSsh && (
              <small>
                {service ? 'Управление источниками сервиса требует подтверждения. Для shell-команд выберите сервер через @.'
                  : 'Перед запуском команды по SSH панель покажет сервер и команду для подтверждения.'}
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
                ? 'Домашний каталог на хосте'
                : serviceLocation?.cwd || 'Домашний каталог'}
            </code>
          </div>
        ) : (
          <Field label="Проект">
            <WorkspaceSelect
              aria-label="Проект"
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
                { value: '', label: 'Без проекта' },
                ...projects.map((p) => ({
                  value: p.id,
                  label: `${p.name} · ${machines.find((m) => m.id === p.machineId)?.name || 'Машина'}`,
                })),
              ]}
            />
          </Field>
        )}
        {!service && !initialMachine && !projectId && (
          <>
            <Field label="Машина">
              <WorkspaceSelect
                aria-label="Машина"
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
                  { value: '', label: 'Выберите машину', disabled: true },
                  ...machines.map((m) => ({ value: m.id, label: m.name })),
                  ...(hub.data.capabilities?.hostSsh &&
                  (!hub.data.localMachineId || machineId === '__local')
                    ? [{ value: '__local', label: 'Хост панели' }]
                    : []),
                ]}
              />
            </Field>
            <details className="session-options session-folder">
              <summary>
                Рабочая папка <span title={cwd}>{cwd || 'Домашняя'}</span>
                <ChevronDown size={16} />
              </summary>
              <PathField
                api={hub.api}
                machineId={selectedMachine?.id}
                machineName={selectedMachine?.name}
                platform={selectedMachine?.platform}
                label="Путь к папке"
                hint="Оставьте поле пустым, чтобы начать в домашней папке."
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
          <span>Агент</span>
          <fieldset className="provider-options" aria-label="Агент">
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
          <Field label="Доступ к рабочей папке">
            <WorkspaceSelect
              aria-label="Доступ к рабочей папке"
              value={mode}
              onValueChange={setMode}
              options={[
                {
                  value: 'workspace-write',
                  label:
                    'Изменения в рабочей папке · дополнительные права по запросу',
                },
                {
                  value: 'read-only',
                  label: 'Только чтение · для анализа и ревью',
                },
              ]}
            />
          </Field>
        ) : (
          <p className="hub-note">
            <ShieldCheck size={16} /> {providerNames[provider]} запрашивает
            разрешение на инструменты. Разрешить можно одно действие за раз.
          </p>
        )}
        <details className="session-options">
          <summary>
            Аккаунт и модель <ChevronDown size={16} />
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
            <button className="text-button" type="button" onClick={onAccounts}>
              Добавить или настроить аккаунты
            </button>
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
          <button className="hub-button" type="button" onClick={onClose}>
            Отмена
          </button>
          <Submit busy={busy || (loadingModels && !!model)}>Создать чат</Submit>
        </div>
      </form>
    </Modal>
  );
}

function splitTextRanges(text: string, separator: RegExp, offset = 0) {
  return text.split(separator).map((part) => {
    const start = offset;
    offset += part.length;
    return { part, start, end: offset };
  });
}

function RichText({
  text,
  mentions = [],
}: {
  text: string;
  mentions?: ChatMention[];
}) {
  const references = inlineMentionRanges(text, mentions);
  const markup = references
    .map(({ start, end }, index) => {
      const prefix = text.slice(index ? references[index - 1].end : 0, start);
      // A name can contain Markdown delimiters. Keep token offsets while parsing.
      return prefix + '\uFFFC'.repeat(end - start);
    })
    .join('') + text.slice(references.at(-1)?.end ?? 0);
  function renderRange(start: number, end: number) {
    const parts = [];
    for (const mention of references) {
      if (mention.start < start || mention.end > end) continue;
      parts.push(
        text.slice(start, mention.start),
        <MentionTag key={mention.start} mention={mention} />,
      );
      start = mention.end;
    }
    return parts.length ? [...parts, text.slice(start, end)] : text.slice(start, end);
  }
  return (
    <div className="message-text">
      {splitTextRanges(markup, /(```[\s\S]*?```)/g).map(({ part, start, end }, i) => {
        if (part.startsWith('```')) {
          const codeEnd = end - 3;
          const codeStart = Math.min(
            codeEnd,
            start + (part.match(/^```[^\n]*\n?/)?.[0].length ?? 3),
          );
          return (
            <div className="code-block" key={i}>
              <div>
                <span>{text.slice(start + 3, end).split('\n')[0] || 'code'}</span>
                <CopyButton value={text.slice(codeStart, codeEnd)} />
              </div>
              <pre><code>{renderRange(codeStart, codeEnd)}</code></pre>
            </div>
          );
        }
        return (
          <span key={i}>
            {splitTextRanges(part, /(`[^`\n]+`|\*\*[^*\n]+\*\*)/g, start)
              .map(({ part: segment, start, end }, index) => {
                if (segment.startsWith('`'))
                  return <code key={index}>{renderRange(start + 1, end - 1)}</code>;
                if (segment.startsWith('**'))
                  return <strong key={index}>{renderRange(start + 2, end - 2)}</strong>;
                return renderRange(start, end);
              })}
          </span>
        );
      })}
    </div>
  );
}
function ApprovalCard({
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
  const [answers, setAnswers] = useState<Record<string, string>>({}),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const ssh = a.kind === 'ssh' ? a.params.sshOperation : undefined;
  const authorization = a.params.authorization;
  const command = ssh?.action === 'exec' ? ssh.command : a.params.command;
  const title = ssh?.action === 'exec'
    ? `Выполнить команду на сервере «${ssh.machine}»?`
    : ssh ? `${sshActions[ssh.action]} «${ssh.service}»?`
    : authorization ? `Вход в MCP · ${providerNames[session.provider]}`
    : a.kind === 'input' ? 'Агенту нужен ваш ответ' : 'Запрос разрешения';
  async function answer(decision?: string) {
    setBusy(true);
    try {
      await hub.mutate(`/sessions/${session.id}/approval`, {
        id: a.id,
        decision,
        answers,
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
        <span>Ожидает вас</span>
      </div>
      {a.subagent && <p>Субагент · {a.subagent}</p>}
      {ssh && <p>SSH · <code>{ssh.address}</code>{ssh.action !== 'exec' && <> · {ssh.machine} · <code>{ssh.source}</code></>}</p>}
      {a.params.reason && <p>{a.params.reason}</p>}
      {a.params.networkApprovalContext && (
        <p>
          Доступ к сети:{' '}
          <code>
            {a.params.networkApprovalContext.protocol}://
            {a.params.networkApprovalContext.host}
          </code>
        </p>
      )}
      {!!(
        command ||
        a.params.grantRoot ||
        a.params.toolCall ||
        a.params.changes
      ) && (
        <pre>
          {command
            ? Array.isArray(command)
              ? command.join(' ')
              : command
            : a.params.grantRoot ||
              JSON.stringify(a.params.toolCall || a.params.changes, null, 2)}
        </pre>
      )}
      {authorization ? (
        <>
          <p><strong>{authorization.host}</strong>{authorization.server && ` · ${authorization.server}`}</p>
          {authorization.reason && <p>{authorization.reason}</p>}
          <pre>{authorization.url}</pre>
          <div className="approval-actions">
            <button type="button" className="hub-button" disabled={busy} onClick={() => void answer('cancel')}>Отмена</button>
            <button type="button" className="hub-button" disabled={busy} onClick={() => void answer('decline')}>Отклонить</button>
            <a className="hub-button primary" href={authorization.url} target="_blank" rel="noopener noreferrer"
              onClick={(event) => {
                if (busy) event.preventDefault();
                else void answer('accept');
              }}>
              Открыть страницу входа <ArrowUpRight size={14} />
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
                    { value: '', label: 'Выберите ответ', disabled: true },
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
          <Submit busy={busy}>Ответить</Submit>
        </form>
      ) : (
        <div className="approval-actions">
          {a.kind === 'ssh' || session.provider === 'codex' ? (
            <>
              <button
                className="hub-button"
                disabled={busy}
                onClick={() => void answer('decline')}
              >
                Отклонить
              </button>
              <button
                className="hub-button primary"
                disabled={busy}
                onClick={() => void answer('accept')}
              >
                Разрешить один раз
              </button>
            </>
          ) : (
            a.params.options
              ?.filter((o) => ['allow_once', 'reject_once'].includes(o.kind))
              .map((o) => (
                <button
                  key={o.optionId}
                  disabled={busy}
                  className={`hub-button ${o.kind === 'allow_once' ? 'primary' : ''}`}
                  onClick={() => void answer(o.optionId)}
                >
                  {o.name}
                </button>
              ))
          )}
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
  onAccounts,
  onOpenService,
  onOpenChanges,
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
  onAccounts: () => void;
  onOpenService: (id: string) => void;
  onOpenChanges: (turnId: string) => void;
  disabled: boolean;
}) {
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
  const [nativeMode, setNativeMode] = useState('workspace-write');
  const [changingExecution, setChangingExecution] = useState(false);
  const [autoApproveDialog, setAutoApproveDialog] = useState<string | null>(null);
  const [executionError, setExecutionError] = useState('');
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
  const microphoneLabel = capture ? 'Остановить диктовку' : 'Начать диктовку';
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
  const autoApprove = live?.autoApprove === true;
  const chatBusy =
    disabled ||
    sending ||
    changingMode ||
    changingExecution ||
    activeSession(live) ||
    !!session?.archived;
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
  const customizationsAvailable = !!hub.data.capabilities?.serviceWorkspace;
  const availableServices = session && customizationsAvailable ? hub.data.services : [];
  const customizeService = availableServices.find((service) => service.id === customizeServiceId);
  const missingCustomization = !!customizeServiceId && !customizeService;
  const pinned = session?.sshTarget;
  const serviceLink = customizeService || (session && availableServices.find((service) =>
    (service.id === session.serviceId || (pinned?.kind === 'service' && pinned.id === service.id)) &&
    serviceHasChat(service, session, hub.data.projects, machines.find((item) => item.id === service.machineId)?.platform)));
  const pinnedTarget = pinned?.kind === 'machine'
    ? machines.find((m) => m.id === pinned.id)
    : hub.data.services.find((s) => s.id === pinned?.id);
  const sshTargets = mentions.some(({ kind }) => kind !== 'project') ? []
    : currentDetail?.sshTargets ?? (pinned ? [{ ...pinned, name: pinnedTarget?.name, unavailable: !pinnedTarget }] : []);
  const commandUnavailable = !!command && !serviceChatAvailable;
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
      setError(`До ${maxChatMentions} упоминаний в сообщении`);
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
      setError('Сообщение: до 32000 символов');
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
    if (!session || disabled || session.archived || changingExecution) return;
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
  function completeDictation(text: string, sendWhenReady: boolean) {
    const separator = draft && !/\s$/u.test(draft) ? ' ' : '';
    const room = 32000 - draft.length - separator.length;
    const insert = text.slice(0, Math.max(0, room)).trimEnd();
    if (text.length > room) setError('Сообщение: до 32000 символов');
    if (!insert) return;
    const next = { ...composition, text: draft + separator + insert };
    rememberComposition(next);
    if (sendWhenReady && text.length <= room) void send(false, next);
  }
  function submit() {
    if (chatBusy || commandUnavailable || missingCustomization) return;
    if (dictation.stop(true)) return;
    dictation.clearError();
    void send();
  }
  async function send(confirmNativeHandoff = false, sent = composition) {
    if (!session || (!sent.text.trim() && !sent.attachments.length) || chatBusy || missingCustomization ||
      (!serviceChatAvailable && splitServiceChatCommand(sent.text))) return;
    if (live?.nativeHandoffPending && !confirmNativeHandoff) {
      setNativeHandoff(true);
      return;
    }
    setNativeHandoff(false);
    const savedDraft = chatDrafts.get(api)?.get(session.id);
    setSending(true);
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
        ...(customizeService ? { customizeServiceId: customizeService.id } : {}),
      };
      let payload: typeof message | FormData = message;
      if (sent.attachments.length) {
        const form = new FormData();
        form.set('message', JSON.stringify(message));
        for (const { file } of sent.attachments) form.append('files', file);
        payload = form;
      }
      await api(`/hub/sessions/${session.id}/message`, 'POST', payload);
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
      onRefresh={reload}
    />;
  }
  return (
    <div className="chat-layout">
      {session && autoApproveDialog === session.id && (
        <Modal
          title="Включить автоаппрув?"
          description="Одноразовые запросы на команды, изменение файлов и расширение доступа будут одобряться автоматически. Эти действия могут затронуть данные и запущенные сервисы."
          onClose={() => {
            if (!changingExecution) setAutoApproveDialog(null);
          }}
        >
          <ErrorText error={executionError} />
          <div className="form-actions">
            <button
              className="hub-button"
              type="button"
              disabled={changingExecution}
              onClick={() => setAutoApproveDialog(null)}
            >
              Отмена
            </button>
            <button
              className="hub-button auto-approve-confirm"
              type="button"
              disabled={chatBusy}
              onClick={() => void changeExecution('autoApprove', true)}
            >
              {changingExecution ? 'Включаем…' : 'Включить для этого чата'}
            </button>
          </div>
        </Modal>
      )}
      {session && nativeHandoff && (
        <Modal
          title="Продолжить чат в MayPlane"
          description="Завершите текущий ход в исходном приложении перед отправкой. Чат продолжится на той же машине и в той же папке."
          onClose={() => setNativeHandoff(false)}
        >
          {session.provider === 'codex' && (
            <Field label="Доступ к рабочей папке">
              <WorkspaceSelect
                aria-label="Доступ к рабочей папке"
                value={nativeMode}
                onValueChange={setNativeMode}
                options={[
                  {
                    value: 'workspace-write',
                    label: 'Изменения в рабочей папке',
                  },
                  { value: 'read-only', label: 'Только чтение' },
                ]}
              />
            </Field>
          )}
          <div className="form-actions">
            <button
              type="button"
              className="hub-button"
              onClick={() => setNativeHandoff(false)}
            >
              Отмена
            </button>
            <button
              type="button"
              className="hub-button primary"
              disabled={chatBusy}
              onClick={() => void send(true)}
            >
              Продолжить и отправить
            </button>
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
          <span>
            Чат с машины · завершите ход в исходном приложении перед отправкой.
          </span>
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
            <RefreshCw size={14} />
            Обновить историю
          </button>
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
          <output className="workspace-loading"><LoaderCircle className="spin" size={18} /> Загружаем сообщения…</output>
        ) : !messages.length && !batches.length && !customizations.length && !currentDetail?.approvals.length && !activeSession(live) && !detailError ? (
          <div className="chat-welcome">
            <div className="welcome-mark">
              <Code2 size={32} />
            </div>
            <h2>{session?.archived ? 'В этом чате нет сообщений' : 'С чего начнём?'}</h2>
            <p>
              {session
                ? `${providerNames[session.provider]} · ${project?.name || 'Без проекта'} · ${machine?.name || 'выбранная машина'}.`
                : 'Выберите проект или начните диалог с агентом.'}
            </p>
            {session ? !session.archived && (
              <div className="prompt-suggestions">
                {(session.projectId
                  ? [
                      {
                        icon: Search,
                        text: 'Разберись в архитектуре проекта',
                        sub: 'Структура, стек и точки входа',
                      },
                      {
                        icon: Bug,
                        text: 'Найди причину ошибок',
                        sub: 'Проверка и план исправления',
                      },
                      {
                        icon: Sparkles,
                        text: 'Предложи улучшения проекта',
                        sub: 'Идеи с учётом текущего кода',
                      },
                    ]
                  : [
                      {
                        icon: Sparkles,
                        text: 'Что ты умеешь?',
                        sub: 'Возможности агента и доступные инструменты',
                      },
                      {
                        icon: Search,
                        text: 'Помоги разобраться в задаче',
                        sub: 'Обсудим идею и составим план',
                      },
                      {
                        icon: Code2,
                        text: 'Объясни технический вопрос',
                        sub: 'Задайте вопрос без привязки к проекту',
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
                  <Folder size={17} />
                  Добавить проект
                </button>
                <button
                  className="hub-button"
                  disabled={disabled}
                  onClick={onNewSession}
                >
                  Начать диалог <ArrowUp size={16} />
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
                <span className="muted">Любая ваша машина</span>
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
                ? (serviceCustomizationBlock(content)?.text ?? content)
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
                        <Terminal size={14} />
                        Действие агента
                        <ChevronDown size={13} />
                      </summary>
                      <pre>{m.content}</pre>
                    </details>
                  ) : (
                    <>
                      <div className="message-author">
                        {m.role === 'user'
                          ? 'Вы'
                          : m.role === 'system'
                            ? 'Система'
                            : providerNames[session!.provider]}
                        <time>
                          {new Date(m.createdAt).toLocaleTimeString('ru', {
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
                      {text && <RichText text={text} mentions={m.mentions} />}
                      {!!m.attachments?.length && <SentAttachments sessionId={session!.id} files={m.attachments} />}
                      {m.role === 'user' && currentDetail?.changedTurns?.includes(m.id) && (
                        <button type="button" className="text-button chat-turn-changes" onClick={() => onOpenChanges(m.id)}>
                          <FileDiff size={14} /> Правки по этому запросу
                        </button>
                      )}
                      {batches
                        .filter((batch) => batch.messageId === m.id)
                        .map(renderServiceBatch)}
                      {customizations.filter((draft) => draft.messageId === m.id).map(renderCustomization)}
                      {canCopy && copyText && (
                        <div className="message-actions">
                          <CopyButton value={copyText} />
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
                {live ? sessionLabels[live.status] : 'Подключение'}
                <span>Можно остановить в любой момент</span>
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
              missingCustomization ? 'Карточка недоступна из этого чата.' : commandUnavailable
                ? 'Команда /services доступна после обновления серверной части MayPlane.'
                : error || detailError || live?.authError || currentDetail?.errorMessage || ''
            }
          />
          <ErrorText error={dictation.error} />
          {live?.authError && (
            <button className="hub-button" type="button" onClick={onAccounts}>
              Подключить аккаунт в настройках
            </button>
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
                <ul className="chat-attachments draft" aria-label="Прикреплённые файлы">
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
                    ? 'Диалог в архиве'
                    : customizeService
                      ? 'Что изменить для «' + customizeService.name + '»?'
                    : drafting || commandAttached
                      ? 'Что сделать с сервисом или его карточкой?'
                      : 'Сообщение агенту…'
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
                    {finishingDictation ? 'Завершаем распознавание…'
                      : capture.phase === 'starting' ? 'Подключаем микрофон…' : 'Диктовка…'}
                  </output>
                  {capture.text}
                </div>
              )}
              {!session.archived && (autoApprove || harnessEnabled || drafting || customizeServiceId || sshTargets.length > 0) && (
                <div className="composer-context" aria-label="Режимы чата">
                  {autoApprove && <span className="risk"><ShieldAlert size={13} />Автоаппрув включён</span>}
                  {harnessEnabled && <span>Harness²</span>}
                  {drafting && <span>Контекст сервисов</span>}
                  {customizeService && <span>Карточка · {customizeService.name}</span>}
                  {customizeServiceId && (
                    <button type="button" className="text-button" onClick={() => setCustomizeServiceId('')}>
                      Убрать карточку из контекста
                    </button>
                  )}
                  {sshTargets.map((target) => (
                    <span key={`${target.kind}:${target.id}`} className="chat-ssh-target">
                      <Terminal size={13} />SSH · {target.name || 'Цель'}{target.unavailable && ' · выберите заново'}
                    </span>
                  ))}
                  {sshTargets.length > 0 && currentDetail?.sshTargets && (
                    <button type="button" className="text-button" disabled={chatBusy} onClick={() => void clearSshTargets()}>
                      Сбросить цели SSH
                    </button>
                  )}
                </div>
              )}
              {!session.archived && (
                <div className="composer-service-mode" id={toolsId} hidden={!toolsOpen}>
                  {mentionsAvailable && (
                    <button type="button" className="chat-service-trigger" title="Упомянуть сервер, сервис или проект"
                      aria-label="Упомянуть сервер, сервис или проект" aria-expanded={mentionMenuOpen}
                      disabled={disabled} onMouseDown={(e) => e.preventDefault()} onClick={openMentions}>
                      <AtSign size={15} /> Упомянуть
                    </button>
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
                    <Slash size={15} />
                    Команды
                  </button>
                  {extensionsAvailable && (
                    <button type="button" className="chat-service-trigger" aria-haspopup="dialog"
                      onClick={() => {
                        setToolsOpen(false);
                        setExtensionsError('');
                        setExtensionsOpen(true);
                      }}>
                      <Puzzle size={15} /> Расширения
                    </button>
                  )}
                  {drafting && (
                    <button
                      type="button"
                      className="chat-service-trigger"
                      disabled={chatBusy || !serviceChatAvailable}
                      onClick={() => void changeServiceMode(false)}
                    >
                      {changingMode && <LoaderCircle size={14} className="spin" />}
                      Убрать контекст сервисов
                    </button>
                  )}
                  {serviceLink && <button type="button" className="chat-service-trigger" onClick={() => onOpenService(serviceLink.id)}>
                    Карточка сервиса <ArrowUpRight size={13} />
                  </button>}
                  <ChatModelSettings
                    accountOnly
                    key={session.id + ':account'}
                    hub={hub}
                    session={live || session}
                    disabled={
                      disabled ||
                      sending ||
                      activeSession(live) ||
                      session.archived
                    }
                    onAccounts={onAccounts}
                  />
                  {executionAvailable && (
                    <>
                      <ChatExecutionSwitch
                        label="Harness²"
                        hint="Агент сравнит подходы, проверит выбранный вариант и учтёт наблюдения из этого чата."
                        checked={harnessEnabled}
                        disabled={chatBusy}
                        onClick={() =>
                          void changeExecution('harnessEnabled', !harnessEnabled)
                        }
                      />
                      <ChatExecutionSwitch
                        label="Автоаппрув"
                        hint={
                          autoApprove
                            ? 'Отключить автоматическое разрешение действий'
                            : 'Разрешать действия агента автоматически'
                        }
                        checked={autoApprove}
                        disabled={
                          disabled || changingExecution || (!autoApprove && chatBusy)
                        }
                        risky
                        onClick={() => {
                          if (autoApprove) void changeExecution('autoApprove', false);
                          else {
                            setExecutionError('');
                            setAutoApproveDialog(session.id);
                          }
                        }}
                      />
                    </>
                  )}
                  {(drafting || commandAttached) && (
                    <span>
                      {providerNames[session.provider]} использует контекст
                      этого чата. Сюда же можно прислать ссылку на репозиторий.
                    </span>
                  )}
                </div>
              )}
              <div className="composer-toolbar">
                <div>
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
                        aria-label="Прикрепить файлы"
                        title="Прикрепить файлы"
                      >
                        <Paperclip size={18} />
                      </button>
                    </>
                  )}
                  {!session.archived && (
                    <button
                      type="button"
                      className="composer-tools-trigger"
                      aria-label="Инструменты чата"
                      title="Инструменты чата"
                      aria-expanded={toolsOpen}
                      aria-controls={toolsId}
                      onClick={() => setToolsOpen(!toolsOpen)}
                    >
                      <SlidersHorizontal size={17} />
                      <span>Инструменты</span>
                    </button>
                  )}
                  <AgentIcon provider={session.provider} />
                  <strong>{providerNames[session.provider]}</strong>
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
                  {(!autoApprove || session.provider === 'codex') && (
                    <span className="composer-mode">
                      <ShieldCheck size={13} />
                      {session.mode === 'read-only'
                        ? (autoApprove ? 'Песочница чтения' : 'Только чтение')
                        : (autoApprove ? 'Песочница проекта' : 'Права по запросу')}
                    </span>
                  )}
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
                </div>
                <div className="composer-actions">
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
                      aria-label="Остановить выполнение"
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
                      disabled={finishingDictation || (!capture && !draft.trim() && !attachments.length) || chatBusy || commandUnavailable || missingCustomization}
                      aria-label="Отправить сообщение"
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
              {session.cwd || project?.path || 'Без проекта'}
            </span>
            <span>
              {matchCount
                ? '↑ ↓ — выбрать · Enter или Tab — добавить · Esc — закрыть'
                : 'Enter — отправить · Shift + Enter — новая строка'}
            </span>
          </p>
        </div>
      )}
    </div>
  );
}
