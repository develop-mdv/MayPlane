import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { stripVTControlCharacters } from 'node:util';
import {
  claudeLoginUrl,
  isClaudeSubscription,
} from '../lib/claude-runtime.mjs';
import { AgentRpc } from './agent-rpc.mjs';
import { notificationPreview, pendingChatRequest } from './chat-notifications.mjs';
import { createNotificationPush } from './notification-push.mjs';
import { automaticApproval, permissionChoices, permissionResponse } from './agent-approvals.mjs';
import { forkHistory, forkPrompt } from './chat-fork.mjs';
import { acpModes, availableAgentModes, codexCollaborationMode, setAcpMode } from './chat-agent-modes.mjs';
import { mcpAgentModes } from './mcp-catalog.mjs';
import {
  chatTargetsInput,
  unwrapChatTargetsInput,
  sshActions,
  visibleChatMentions,
} from '../lib/chat-references.mjs';
import { chatReference, createChatTargets } from './chat-targets.mjs';
import {
  createHostSshMcp,
  hostSshAcpServer,
  hostSshMcpName,
} from './host-ssh-mcp.mjs';
import {
  createHostSshTools,
  hostSshTools,
  isSshToolApproval,
} from './host-ssh-tools.mjs';
import { unwrapHarnessInput, harnessReport } from '../lib/chat-harness.mjs';
import {
  beginHarnessTurn,
  finishHarnessTurn,
  recordHarnessEvidence,
} from './chat-harness.mjs';
import {
  machineProcess,
  localMetrics,
  projectPath,
  providers,
} from './machine-process.mjs';
import { attachConnectors } from './connectors.mjs';
import { connect, metrics } from './ssh.mjs';
import { assert, redact, serverName, serverNotes } from './security.mjs';
import { machineHome, separateServices } from './workspace-model.mjs';
import { createWorkspaceInspector } from './workspace-transport.mjs';
import {
  chatFileMetadata,
  chatPromptWithFiles,
  stageChatFiles,
  unwrapChatAttachments,
} from './chat-attachments.mjs';
import {
  acpFileEdits,
  addAgentFileChanges,
  agentChangeSummaries,
  codexFileEdits,
  compareWorkspaceSnapshots,
} from './agent-file-changes.mjs';
import { agentVersion, agentError, claudeStatus } from './agent-status.mjs';
import { agentUpdateInfo } from './agent-updates.mjs';
import { createAccounts } from './accounts.mjs';
import { connectorEndpoint } from '../lib/machine-connection.mjs';
import { managedServiceUser, scheduleServiceUser } from './service-user.mjs';
import { recoverCodexHistory } from './codex-history.mjs';
import { createNativeSessions } from './native-sessions.mjs';
import { metricSample } from '../lib/machine-metrics.mjs';
import { createAgentLimits, sessionUsage } from './agent-limits.mjs';
import {
  acpCommands,
  discoverCodexExtensions,
  extensionScope,
  mcpAuthorization,
  resolveAgentCommand,
} from './agent-extensions.mjs';
import { createServices } from './services.mjs';
import { serviceFieldContext, unwrapServiceFieldContext } from '../lib/service-field-context.mjs';
import { addCustomizationDraft, customizationSources, customizeServiceInput } from './service-customization.mjs';
import { hasServiceCustomizationChanges, maxServiceProposalSize, serviceCustomizationBlock, unwrapServiceCustomizationInput } from '../lib/service-customization.mjs';
import {
  overlappingWorkspaceDirectories,
  sameWorkspaceDirectory,
  serviceChatLocation,
} from '../lib/service-workspace.mjs';
import {
  serviceChatBlock,
  serviceChatCommand,
  serviceChatInput,
  serviceChatRequest,
  visibleServiceChatInput,
} from '../lib/service-chat.mjs';
import { serviceSources, sourceKey } from './service-model.mjs';
import {
  addServiceConversationBatch,
  conversationSources,
  serviceConversationProposal,
  inspectConversationTargets,
  inheritedServiceCard,
  mentionedServiceCards,
  serviceConversationGuide,
  serviceConversationTargets,
} from './service-conversation.mjs';
import {
  removalPlan,
  removalPreview,
  assertRemovalJobs,
  commitRemoval,
} from './workspace-delete.mjs';
import {
  acpOptions,
  createModelCatalog,
  codexModels,
  setAcpSelection,
  validateSelection,
} from './model-catalog.mjs';

const now = () => new Date().toISOString();
const authorizationError = (message = '') =>
  /401|unauthorized|authentication|not logged|sign.?in|авторизац/i.test(
    message,
  );
const signInHelp =
  'Сервис отклонил авторизацию. Проверьте выбранный аккаунт в настройках и повторите вход.';
const nativeAccessModes = ['read-only', 'workspace-write'];
function checkDelegatedRuntime(runtime, session) {
  assert(
    runtime.accountId === (session.accountId || null),
    'Аккаунт агента изменился. Повторите запрос.',
    409,
  );
  if (runtime.provider === 'codex') return;
  const { current, options } = acpModes(runtime);
  assert(
    (current == null && !options.length && !runtime.hasAgentModes && !session.agentMode) ||
      (mcpAgentModes(runtime.provider).includes(current) &&
        (!session.agentMode || session.agentMode === current)),
    'Текущий режим агента недоступен для задач MCP.',
    403,
  );
  // An ACP mode switch can also reset the selected model or effort.
  const { currentModel, currentReasoning } = acpOptions(runtime.modelState);
  assert(
    (!session.model || session.model === currentModel) &&
      (!session.reasoning || session.reasoning === currentReasoning),
    'Агент не применил выбранную модель или уровень reasoning.',
    409,
  );
}
const turnIdleTimeout = 30 * 60 * 1000;
const codexTurnActivity = new Set([
  'turn/started',
  'turn/plan/updated',
  'turn/diff/updated',
  'item/started',
  'item/completed',
  'item/agentMessage/delta',
  'item/plan/delta',
  'item/reasoning/textDelta',
  'item/reasoning/summaryTextDelta',
  'item/commandExecution/outputDelta',
  'item/fileChange/outputDelta',
  'item/mcpToolCall/progress',
  'hook/started',
  'hook/completed',
]);
const acpTurnActivity = new Set([
  'agent_message_chunk',
  'agent_thought_chunk',
  'plan',
  'tool_call',
  'tool_call_update',
  'subagent_update',
  'session_message',
]);
const publicRecord = (record) => {
  const { secret: _secret, ...rest } = record;
  return rest;
};

export function createHub(
  server,
  store,
  {
    openProcess = machineProcess,
    resolveHome = machineHome,
    accountOptions = {},
    publicUrl = '',
    serviceOptions = {},
    notificationOptions,
    fetchReleases,
  } = {},
) {
  const serviceUser = managedServiceUser();
  const connectors = attachConnectors(server, store);
  const inspect = createWorkspaceInspector(connectors);
  const pendingFiles = new Map(), stagedFiles = new Map();
  function releaseStagedFiles(sessionId, messageId) {
    const staged = stagedFiles.get(sessionId);
    if (!staged) return;
    for (const [id, release] of staged) {
      if (messageId && messageId !== id) continue;
      staged.delete(id);
      void release().catch(() => {});
    }
    if (!staged.size) stagedFiles.delete(sessionId);
  }
  const connectorUrl = publicUrl ? connectorEndpoint(publicUrl) : null;
  const nativeSessions = createNativeSessions({ openProcess, connectors });
  const push = createNotificationPush(store, notificationOptions);
  const nativeChanges = new Set();
  const deletingSessions = new Set(),
    deletingProjects = new Set(),
    deletingMachines = new Set();
  const runtimes = new Map(),
    tasks = new Map(),
    refreshing = new Map();
  let closed = false;
  const modelCatalog = createModelCatalog({
    openProcess,
    connectors,
    isClosed: () => closed,
    prepareAccount: (...args) => accounts.prepare(...args),
    authenticateAccount: (...args) => accounts.authenticate(...args),
    refreshAccount: (...args) => accounts.refresh(...args),
  });
  const agentLimits = createAgentLimits({
    openProcess,
    connectors,
    prepareAccount: (...args) => accounts.prepare(...args),
    authenticateAccount: (...args) => accounts.authenticate(...args),
    refreshAccount: (...args) => accounts.refresh(...args),
  });
  const accounts = createAccounts(store, {
    openProcess,
    connectors,
    ...accountOptions,
    onChanged: (id) => {
      modelCatalog.invalidateAccount(id);
      agentLimits.invalidateAccount(id);
      for (const r of runtimes.values())
        if (
          r.accountId === id &&
          (!r.sessionId ||
            !['running', 'connecting', 'approval'].includes(
              load(r.sessionId, 'session').status,
            ))
        )
          r.rpc?.close();
    },
  });
  const modelChanges = new Set();
  const extensionChecks = new Map();
  const openingTasks = new Map();
  const workspaceTurns = new Set();
  // The live grant stays in memory. A persisted UI flag alone never confers
  // authority, including after a restart or if the same chat is resumed.
  const mcpTurns = new Map();
  const activeMcpTurn = (s) =>
    s.mcpTurn && ['connecting', 'running', 'approval'].includes(s.status);
  const records = (kind, settings = store.list('settings')) =>
    settings.filter((x) => x.recordType === kind)
      .map((x) => {
        if (kind !== 'session') return x;
        const session = x.status === 'approval' ? store.get('settings', x.id) : null;
        const pending = session && pendingChatRequest(session, false);
        return {
          ...x,
          title: (session ? session.secret.title : store.sessionTitle(x.id, x.machineId)) || x.title || 'Диалог',
          pendingRequest: pending || undefined,
          ...(pending ? { pendingApprovalCount: session.secret.approvals.length } : {}),
        };
      });
  const save = (record, chatOnly = false) => {
    if (['session', 'workspace', 'service'].includes(record.recordType)) {
      assert(
        !deletingMachines.has(record.machineId) &&
          store.get('servers', record.machineId),
        'Машина удалена или удаляется',
        409,
      );
      assert(
        !deletingSessions.has(record.id) && !deletingProjects.has(record.id),
        'Объект удаляется',
        409,
      );
      if (record.projectId)
        assert(
          !deletingProjects.has(record.projectId) &&
            store.get('settings', record.projectId)?.recordType === 'workspace',
          'Проект удалён или удаляется',
          409,
        );
    }
    if (record.recordType === 'session') {
      if (!activeMcpTurn(record)) {
        mcpTurns.delete(record.id);
        delete record.mcpTurnId;
        delete record.mcpAutoApprove;
      }
      const { title, ...data } = record;
      record.secret.title = title || record.secret.title || 'Диалог';
      store.save('settings', data, record.secret, chatOnly);
    } else store.save('settings', record, record.secret || {});
  };
  const load = (id, kind) => {
    const record = store.get('settings', id);
    assert(record?.recordType === kind, 'Объект не найден', 404);
    if (kind === 'session')
      record.title = record.secret.title || record.title || 'Диалог';
    return record;
  };
  const machine = (id) => {
    assert(
      !deletingMachines.has(id),
      'Машина удаляется. Дождитесь завершения.',
      409,
    );
    assert(typeof id === 'string' && id, 'Выберите машину', 404);
    const m = store.get('servers', id);
    assert(m, 'Машина не найдена', 404);
    return m;
  };
  separateServices(store);
  const services = createServices({
    store, machine, save, accounts, openProcess, connectors, ...serviceOptions,
  });
  const findMachine = (id) =>
    !deletingMachines.has(id) && store.list('servers').find((m) => m.id === id);
  const chatTargets = createChatTargets({
    findMachine,
    getService: services.get,
    getProject: (id) => load(id, 'workspace'),
  });
  const hostSsh = createHostSshTools({
    chatTargets,
    machine,
    withMachine: serviceOptions.withMachine,
    refreshMachine: services.refreshMachine,
  });
  const sshMcp = createHostSshMcp(hostSshTools);
  const sessions = (settings) =>
    records('session', settings).map((s) => ({
      ...s,
      cwd:
        s.cwd ||
        (s.projectId ? load(s.projectId, 'workspace').path : undefined),
    }));
  const machineNativeSessions = (machineId, provider) =>
    store.list('settings').filter(
      (s) =>
        s.recordType === 'session' &&
        s.machineId === machineId &&
        s.provider === provider &&
        s.nativeId &&
        !s.profileId,
    );
  function locationForService(id) {
    const service = services.get(id);
    return serviceChatLocation(service, records('workspace'), machine(service.machineId).platform);
  }
  function customizationTarget(id) {
    const service = services.get(id);
    const selected = machine(service.machineId);
    return { service, selected };
  }
  // No turn is replayed after a runner restart. Native IDs remain resumable.
  for (const s of sessions())
    if (['running', 'connecting', 'approval'].includes(s.status)) {
      const full = load(s.id, 'session');
      full.status = 'interrupted';
      full.secret.approvals = [];
      store.history.edit(full, {
        id: randomUUID(),
        role: 'system',
        content:
          'Связь с агентом прервана при перезапуске панели. Проверьте результат перед продолжением.',
        createdAt: now(),
      });
      save(full);
    }
  for (const s of store.list('servers')) {
    if (s.transport === 'connector' && s.status !== 'offline') {
      const m = machine(s.id);
      m.status = 'offline';
      saveMachine(m);
    }
    if (s.transport === 'local' && serviceUser && s.username !== serviceUser) {
      const m = machine(s.id);
      saveMachine({ ...m, username: serviceUser });
    }
  }
  function saveMachine(m) {
    store.save('servers', m, m.secret || {});
  }
  const fragments = new Map();
  function updateSession(id, update, chatOnly = false) {
    if (!chatOnly) flushFragments(id);
    const session = load(id, 'session');
    const previousReply = session.replyVersion;
    const previousApproval = session.secret.approvalVersion;
    update(session);
    session.updatedAt = now();
    save(session, chatOnly);
    if (!session.archived && (previousReply !== session.replyVersion ||
        previousApproval !== session.secret.approvalVersion)) {
      const event = previousReply !== session.replyVersion
        ? { version: session.replyVersion, kind: 'reply', preview: session.secret.replyPreview }
        : pendingChatRequest(session);
      if (event) void push.publish({
        ...event, id, chat: notificationPreview(session.title, 72), provider: session.provider,
      }).catch(() => {});
    }
    return session;
  }
  // Combine consecutive deltas for one item. Flush synchronously at item,
  // approval, completion, cancellation and shutdown boundaries.
  function flushFragments(id) {
    const pending = fragments.get(id);
    if (!pending) return;
    clearTimeout(pending.timer);
    fragments.delete(id);
    if (pending.content && canUpdateSession(id)) commitMessage(pending);
  }
  function commitMessage({ id, role, content, itemId, append, metadata }) {
    const previous = store.history.find(id, itemId);
    const item = previous || { id: itemId, role, content: '', createdAt: now() };
    const limit = metadata?.serviceOutput || metadata?.serviceCustomizationOutput
      ? maxServiceProposalSize + 16384 : 262144;
    const text = (append ? item.content : '') + content;
    item.content = text.slice(-limit);
    Object.assign(item, metadata);
    if (append && previous && previous.role === role && canUpdateSession(id)) {
      store.history.updateText(id, item, text.length <= limit);
      store.events.emit('change', 'chat', id);
    } else updateSession(id, (s) => store.history.edit(s, item), role === 'assistant' || role === 'tool');
  }
  function addMessage(id, role, content, itemId = randomUUID(), append = false, metadata) {
    if (!content && !metadata?.attachments?.length) return;
    const pending = fragments.get(id);
    if (append && pending?.itemId === itemId && pending.role === role) {
      pending.content += content;
      if (pending.content.length >= 16384) flushFragments(id);
      return;
    }
    flushFragments(id);
    const item = { id, role, content, itemId, append, metadata };
    if (!append) return commitMessage(item);
    commitMessage(item);
    fragments.set(id, { ...item, content: '', timer: setTimeout(() => flushFragments(id), 70) });
  }
  function serviceTurnFor(runtime, params, turnId = params.turnId) {
    const turn = runtime.serviceTurn;
    if (!turn || (params.threadId && params.threadId !== runtime.nativeId))
      return null;
    return !turnId || !turn.id || turnId === turn.id ? turn : null;
  }
  function currentTurnEvent(runtime, params) {
    return (
      (!params.threadId || params.threadId === runtime.nativeId) &&
      (!params.turnId || !runtime.turnId || params.turnId === runtime.turnId) &&
      (!params.sessionId || params.sessionId === runtime.nativeId)
    );
  }
  function revokeTurnAccess(matches) {
    for (const [id, turn] of mcpTurns) {
      if (!matches(turn)) continue;
      mcpTurns.delete(id);
      const runtime = runtimes.get(id);
      if (runtime?.changeTurn?.id === turn.id) {
        runtime.sshTurn?.controller.abort();
        runtime.serviceTurn?.inventory?.abort();
      }
      if (canUpdateSession(id))
        updateSession(id, (s) => {
          delete s.mcpTurnId;
          delete s.mcpAutoApprove;
        });
    }
  }
  function checkTurnAccess(s) {
    const turn = mcpTurns.get(s.id);
    assert(turn && turn.id === s.mcpTurnId && turn.connectionId === s.mcpConnectionId &&
      turn.grantId === s.mcpGrantId, 'Ход MCP уже завершён или доступ отозван.', 409);
    try {
      turn.checkActive();
    } catch (error) {
      revokeTurnAccess((entry) => entry === turn);
      throw error;
    }
  }
  function canAutoApprove(session, runtime, params) {
    if (!session.mcpTurn) return session.autoApprove === true;
    if (!session.mcpAutoApprove || !session.mcpTurnId ||
        session.mcpTurnId !== runtime.changeTurn?.id) return false;
    // Missing identities, late requests and child agents need a manual decision.
    if (runtime.provider === 'codex') {
      if (!runtime.turnId || params.turnId !== runtime.turnId ||
          !runtime.nativeId || params.threadId !== runtime.nativeId) return false;
    } else if (!runtime.nativeId || params.sessionId !== runtime.nativeId ||
        params.toolCall?._meta?.['opencode/child-session']) return false;
    try {
      checkTurnAccess(session);
      checkDelegatedRuntime(runtime, session);
      return true;
    } catch {
      return false;
    }
  }
  function clearTurnTimer(runtime) {
    if (!runtime) return;
    clearTimeout(runtime.turnTimer);
    runtime.turnTimer = null;
    const sshTurn = runtime.sshTurn;
    runtime.sshTurn = null;
    sshTurn?.controller.abort();
  }
  function scheduleTurnTimeout(runtime) {
    clearTimeout(runtime.turnTimer);
    runtime.turnTimer = setTimeout(() => {
      runtime.rpc.close();
      if (canUpdateSession(runtime.sessionId))
        addMessage(
          runtime.sessionId,
          'system',
          'Агент не сообщал о ходе работы 30 минут. Проверьте состояние перед продолжением.',
        );
    }, turnIdleTimeout);
    runtime.turnTimer.unref();
  }
  function noteTurnActivity(runtime) {
    if (runtime.turnTimer && !runtime.cancelled) scheduleTurnTimeout(runtime);
  }
  // Every agent notification checks its session, even activity-only events.
  // Read only the binding here, never decrypt the transcript for this check.
  const sessionBinding = store.db.prepare(`
    SELECT json_extract(data, '$.machineId') AS machineId,
           json_extract(data, '$.projectId') AS projectId
    FROM settings WHERE id=? AND json_extract(data, '$.recordType')='session'
  `);
  function canUpdateSession(id) {
    if (closed || deletingSessions.has(id)) return false;
    const session = sessionBinding.get(id);
    return !!session && !deletingMachines.has(session.machineId) && !deletingProjects.has(session.projectId);
  }
  function requestApproval(session, approval) {
    if (session.secret.approvals.some((item) => item.id === approval.id)) return;
    session.status = 'approval';
    const version = (session.secret.approvalVersion || 0) + 1;
    session.secret.approvalVersion = version;
    session.secret.approvals.push({ ...approval, version });
  }
  async function approveSsh(runtime, turn, operation, signal) {
    const sessionId = runtime.sessionId;
    assert(
      runtime.sshTurn === turn && canUpdateSession(sessionId),
      'Ход агента завершён',
      409,
    );
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(120000)]);
    deadline.throwIfAborted();
    const id = randomUUID();
    const { promise, resolve } = Promise.withResolvers();
    turn.approvals.set(id, { resolve, signal: deadline });
    const cancel = () => resolve(false);
    deadline.addEventListener('abort', cancel, { once: true });
    try {
      noteTurnActivity(runtime);
      updateSession(sessionId, (s) => {
        requestApproval(s, {
          id,
          kind: 'ssh',
          method: 'mayplane/ssh',
          params: { sshOperation: operation },
          createdAt: now(),
        });
      });
      return await promise;
    } finally {
      deadline.removeEventListener('abort', cancel);
      turn.approvals.delete(id);
      if (canUpdateSession(sessionId))
        updateSession(sessionId, (s) => {
          s.secret.approvals = s.secret.approvals.filter((a) => a.id !== id);
          if (s.status === 'approval' && !s.secret.approvals.length)
            s.status = 'running';
        });
    }
  }
  function trackWorkspaceTurn(turn, platform) {
    // A folder snapshot cannot tell which agent made an overlapping edit.
    for (const other of workspaceTurns) {
      if (
        other.machineId === turn.machineId &&
        overlappingWorkspaceDirectories(other.cwd, turn.cwd, platform)
      ) {
        turn.sharedWorkspace = true;
        other.sharedWorkspace = true;
      }
    }
    workspaceTurns.add(turn);
  }
  function recordWorkspaceChanges(runtime) {
    const turn = runtime?.changeTurn;
    if (!turn) return null;
    if (turn.recording) return turn.recording;
    if (!turn.baseline || turn.sharedWorkspace || closed) {
      workspaceTurns.delete(turn);
      return null;
    }
    return (turn.recording = (async () => {
      try {
        const after = await inspect(machine(runtime.machineId), 'snapshot', { root: turn.cwd });
        if (turn.sharedWorkspace) return;
        const workspace = compareWorkspaceSnapshots(turn.baseline, after);
        if (workspace?.edits.length && canUpdateSession(runtime.sessionId))
          updateSession(runtime.sessionId, (s) => addAgentFileChanges(s.secret, turn, { workspace }));
      } catch {
        // File access is optional. The agent and its protocol reports still work.
      } finally {
        turn.baseline = null;
        workspaceTurns.delete(turn);
      }
    })());
  }
  function startTurnCompletion(runtime) {
    clearTurnTimer(runtime);
    runtime.finishingTurn = true;
    const recording = recordWorkspaceChanges(runtime);
    if (recording && canUpdateSession(runtime.sessionId) && load(runtime.sessionId, 'session').status === 'approval') {
      updateSession(runtime.sessionId, (s) => {
        s.status = 'running';
        s.secret.approvals = [];
      });
    }
    return recording;
  }
  function assistantMessage(runtime, params, text, id, append) {
    const turn = serviceTurnFor(runtime, params);
    const harness = currentTurnEvent(runtime, params) ? runtime.harnessTurn : null;
    const itemId = id || runtime.messageId || randomUUID();
    if (
      text && runtime.turnTimer && runtime.changeTurn &&
      currentTurnEvent(runtime, params) && !params.update?._meta?.['opencode/child-session']
    )
      runtime.changeTurn.replyMessages.add(itemId);
    if (turn && text) turn.messages.add(itemId);
    if (harness && text) harness.messages.add(itemId);
    addMessage(runtime.sessionId, 'assistant', text, itemId, append, {
      ...(turn?.customization ? { serviceCustomizationOutput: true } : turn ? { serviceOutput: true } : {}),
      ...(harness ? { harnessOutput: true } : {}),
    });
  }
  function markCompletedReply(session, turn) {
    if (!turn) return;
    const { messages } = store.history.turn(session, turn.replyMessages).secret;
    const answer = messages.findLast(
      (message) => turn.replyMessages.has(message.id) && message.content.trim(),
    );
    if (!answer) return;
    const prompt = store.history.find(session.id, turn.id);
    session.secret.replyPreview = prompt?.serviceFieldLabels?.length
      ? null
      : notificationPreview(answer.content) || notificationPreview(prompt?.content);
    session.replyVersion = (session.replyVersion || 0) + 1;
  }
  function closeHarnessTurn(runtime, session, complete = false) {
    if (!runtime?.harnessTurn) return;
    finishHarnessTurn(
      store.history.turn(session, runtime.harnessTurn.messages),
      runtime.harnessTurn,
      complete && !runtime.cancelled,
    );
    runtime.harnessTurn = null;
  }
  function resolveConversationCard(session, turn, machineId, serviceId) {
    const previous = serviceId === undefined ? undefined : turn.registry.get(serviceId);
    assert(serviceId === undefined || previous, 'Сохранённая карточка не найдена среди целей чата.', 404);
    const targets = turn.panelTargets;
    const inferred = targets?.size === 1 ? targets.keys().next().value : session.machineId;
    assert(
      machineId !== undefined || previous || !targets || targets.size === 1,
      'Выберите один сервер для каждой карточки.',
    );
    const selected = machineId ?? previous?.machineId ?? inferred;
    const target = targets?.get(selected) || turn.sessionTarget;
    assert(
      target?.machineId === selected && findMachine(selected),
      'Выберите сервер для карточки через @ и запросите новый черновик.',
    );
    return { selected, target, previous };
  }
  async function checkConversationSources(runtime, turn) {
    if (!turn || runtime.serviceTurn !== turn || runtime.cancelled ||
        !canUpdateSession(runtime.sessionId)) return;
    // A turn outlives the initiating HTTP operation. Never start inventory
    // after its grant was revoked or a reviewed reference was replaced.
    if (turn.delegated) {
      try { turn.delegated.check(); }
      catch { return; }
    }
    flushFragments(runtime.sessionId);
    const session = store.history.turn(load(runtime.sessionId, 'session'), turn.messages);
    const proposal = serviceConversationProposal(session, turn.messages);
    turn.batchProposal = proposal;
    let groups;
    if (turn.customization && !proposal) {
      const { service, selected } = turn.customization;
      const current = new Set(serviceSources(service).map(sourceKey));
      const sources = customizationSources(session, turn).filter(
        (source) => !current.has(sourceKey(source)),
      );
      const target = { machineId: selected.id, manualOnly: selected.transport === 'connector' };
      turn.customization.target = target;
      groups = new Map([[target, sources]]);
    } else {
      groups = conversationSources(proposal?.values, (machineId, serviceId) =>
        resolveConversationCard(session, turn, machineId, serviceId).target);
    }
    const controller = new AbortController();
    turn.inventory = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20000)]);
    await Promise.all([...groups].map(async ([target, sources]) => {
      if (target.manualOnly) return;
      const candidates = new Map((target.candidates || []).map((entry) => [sourceKey(entry.source), entry]));
      const missing = new Map(sources.filter((source) => !candidates.has(sourceKey(source)))
        .map((source) => [sourceKey(source), source]));
      if (!missing.size) return;
      const selected = findMachine(target.machineId);
      if (!selected) return;
      try {
        const discovered = await services.discover(selected.id, signal, [...missing.values()]);
        target.candidates = [...candidates.values(), ...discovered.candidates];
        target.unavailable = discovered.unavailable;
      } catch (error) {
        target.connectionError = error.status ? error.message : 'Проверьте подключение к серверу.';
      }
    }));
    delete turn.inventory;
  }
  function finishServiceTurn(runtime, session, turn, complete, notice) {
    if (!turn || runtime.serviceTurn !== turn) return;
    runtime.serviceTurn = null;
    if (session.status === 'interrupted' || runtime.cancelled) return;
    const current = store.history.turn(session, turn.messages);
    if (complete && current.secret.messages.some((message) => turn.messages.has(message.id) && message.content.trim())) {
      if (turn.customization && !turn.batchProposal) addCustomizationDraft(current, turn, services);
      else {
        const delegated = turn.delegated;
        addServiceConversationBatch(current, turn.messages, (fields, machineId, serviceId) => {
          delegated?.check();
          const { selected, target, previous } = resolveConversationCard(session, turn, machineId, serviceId);
          if (delegated && fields.projectId)
            assert(turn.projectMachines.get(fields.projectId) === selected, 'Проект вне выбранных целей.', 403);
          const draft = services.chatDraft(fields, session, selected, target, previous);
          if (delegated && draft.fields.projectId && turn.projectMachines.get(draft.fields.projectId) !== selected) {
            // Repository matching in a native chat can find a project on a
            // different machine. Never attach it or detach it from an edit.
            assert(!previous, 'Проект вне выбранных целей.', 403);
            draft.fields.projectId = null;
          }
          return draft;
        }, delegated && {
          mcpTurnId: session.secret.mcpDraftTurnId,
          mcpMachineIds: delegated.targets,
        });
      }
      return;
    }
    const content = complete
      ? 'Агент завершил ход без ответа. Можно продолжить следующим сообщением.'
      : notice;
    if (content) {
      store.history.edit(session, { id: randomUUID(), role: 'system', content, createdAt: now() });
    }
  }
  function saveExtensions(runtime, extensions) {
    if (!canUpdateSession(runtime.sessionId)) return;
    const s = load(runtime.sessionId, 'session');
    if (extensionScope(s) !== runtime.extensionScope) return;
    const value = { scope: runtime.extensionScope, extensions };
    if (JSON.stringify(value) === JSON.stringify(s.secret.agentExtensions)) return;
    // Extension announcements can change frequently without changing the order of chats.
    s.secret.agentExtensions = value;
    save(s);
  }
  function saveAcpCommands(runtime, commands) {
    runtime.commands = commands;
    runtime.onCommands?.();
    const plugins = runtime.provider === 'claude'
      ? [...new Set(commands.flatMap(({ name }) => {
          const nativeName = name.startsWith('/agent:') ? name.slice(7) : name.slice(1);
          const match = /^([^:]+):/.exec(nativeName);
          return match ? [match[1]] : [];
        }))]
      : [];
    saveExtensions(runtime, { commands, ...(plugins.length ? { plugins } : {}) });
  }
  async function waitForAcpCommands(runtime) {
    if (runtime.commands) return;
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 400);
      runtime.onCommands = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    runtime.onCommands = null;
  }
  function onMessage(runtime, message) {
    const { method, params, id } = message;
    const p = params ?? {};
    if (
      method === 'account/rateLimits/updated' &&
      id === undefined &&
      runtime.limitsAuthenticated
    )
      agentLimits.update(
        runtime.machineId,
        runtime.provider,
        runtime.accountId,
        p,
      );
    if (method === 'account/updated' && runtime.limitsAuthenticated)
      agentLimits.invalidateMachine(runtime.machineId, runtime.provider);
    if (
      method === 'account/chatgptAuthTokens/refresh' &&
      id !== undefined &&
      runtime.accountId
    ) {
      void accounts.refresh(runtime.rpc, runtime.accountId, message);
      return;
    }
    if (!runtime.sessionId) {
      if (id !== undefined) runtime.rpc.reject(id);
      if (method === 'account/login/completed')
        runtime.login = { completed: true, success: p.success, error: p.error };
      return;
    }
    const sid = runtime.sessionId;
    if (closed || deletingSessions.has(sid) || !sessionBinding.get(sid)) {
      if (id !== undefined) runtime.rpc?.reject(id);
      return;
    }
    if (runtime.provider !== 'codex' && id === undefined &&
      method === 'session/update' && p.update?.sessionUpdate === 'available_commands_update') {
      if (typeof p.sessionId !== 'string' || p.update._meta?.['opencode/child-session']) return;
      const commands = acpCommands(p.update);
      if (runtime.nativeId === p.sessionId) saveAcpCommands(runtime, commands);
      else if (!runtime.nativeId && runtime.commandAnnouncements.size < 8)
        runtime.commandAnnouncements.set(p.sessionId, commands);
      return;
    }
    if (runtime.replaying) {
      if (id !== undefined) runtime.rpc.reject(id);
      return;
    }
    if (id !== undefined) {
      if (runtime.cancelled || runtime.finishingTurn) return runtime.rpc.reject(id);
      if (runtime.provider !== 'codex' && p.sessionId &&
        p.sessionId !== runtime.nativeId && !runtime.subagents.has(p.sessionId))
        return runtime.rpc.reject(id);
      if (
        runtime.provider === 'codex' &&
        method === 'mcpServer/elicitation/request' &&
        runtime.sshMcp &&
        p.serverName === hostSshMcpName
      ) {
        // Codex asks before sending tools/call. Let it reach the broker's
        // one-shot owner dialog for the exact command or service operation.
        const turn = runtime.sshTurn;
        const allowed =
          turn && !turn.controller.signal.aborted &&
          p.threadId === runtime.nativeId &&
          p.turnId && p.turnId === runtime.turnId &&
          isSshToolApproval(p, turn.targets);
        return runtime.rpc.respond(
          id,
          allowed ? { action: 'accept', content: {} } : { action: 'decline' },
        );
      }
      const approval = runtime.provider === 'codex'
        ? ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval',
          'item/permissions/requestApproval'].includes(method)
        : method === 'session/request_permission';
      const input = runtime.provider === 'codex' &&
        ['item/tool/requestUserInput', 'tool/requestUserInput'].includes(method);
      const mcpPrompt = method === (runtime.provider === 'codex'
        ? 'mcpServer/elicitation/request' : 'elicitation/create') && p.mode === 'url';
      const authorization = mcpPrompt && mcpAuthorization(p);
      if (mcpPrompt && (!authorization || !runtime.turnTimer ||
        (runtime.provider === 'codex' && !currentTurnEvent(runtime, p))))
        return runtime.rpc.respond(id, { action: 'decline' });
      if (!approval && !input && !authorization) return runtime.rpc.reject(id);
      if (
        currentTurnEvent(runtime, p) ||
        (runtime.provider !== 'codex' && runtime.subagents.has(p.sessionId))
      )
        noteTurnActivity(runtime);
      const childTitle = runtime.subagents.get(p.sessionId)?.title || p.toolCall?._meta?.['opencode/child-session']?.title;
      const session = load(sid, 'session');
      if ((approval || input) &&
        (!runtime.turnTimer || session.archived ||
          (!currentTurnEvent(runtime, p) && !runtime.subagents.has(p.sessionId))))
        return runtime.rpc.reject(id);
      // Re-sending a pending RPC after the owner changed modes must not
      // retroactively turn its outstanding prompt into an automatic answer.
      if (approval && session.secret.approvals.some((a) => a.id === String(id))) return;
      if (
        approval &&
        !session.archived &&
        runtime.turnTimer &&
        ['running', 'approval'].includes(session.status) &&
        currentTurnEvent(runtime, p) &&
        canAutoApprove(session, runtime, p)
      ) {
        const response = automaticApproval(method, p);
        if (response) {
          runtime.autoApproved++;
          addMessage(
            sid,
            'system',
            `Автоматически одобрено действий · ${runtime.autoApproved}`,
            `${runtime.messageId}:auto-approval`,
          );
          return runtime.rpc.respond(id, response);
        }
      }
      flushFragments(sid);
      const fileChange = method === 'item/fileChange/requestApproval'
        ? store.history.find(sid, p.itemId) : null;
      updateSession(sid, (s) => {
        requestApproval(s, {
          id: String(id),
          rpcId: id,
          method,
          params: authorization ? { authorization } :
            fileChange?.role === 'tool' ? { ...p, changePreview: fileChange.content.slice(0, 16000) } : p,
          ...(approval ? { choices: permissionChoices(method, p) } : {}),
          ...(typeof childTitle === 'string' ? { subagent: childTitle.slice(0, 150) } : {}),
          kind: authorization ? 'authorization' : input ? 'input' : 'permission',
          createdAt: now(),
        });
      });
      return;
    }
    if (
      runtime.provider === 'codex' &&
      codexTurnActivity.has(method) &&
      currentTurnEvent(runtime, p) &&
      (method !== 'turn/started' || !runtime.turnId || p.turn?.id === runtime.turnId)
    ) {
      noteTurnActivity(runtime);
      if (method === 'turn/started') {
        runtime.turnId = p.turn?.id;
        const turn = serviceTurnFor(runtime, p);
        if (turn) turn.id = runtime.turnId;
      }
    }
    if (runtime.provider === 'codex' && method === 'skills/changed') {
      runtime.skills = undefined;
      saveExtensions(runtime, null);
    }
    const changeTurn = runtime.turnTimer && !runtime.cancelled &&
      currentTurnEvent(runtime, p) ? runtime.changeTurn : null;
    if (changeTurn && method === 'turn/diff/updated' && typeof p.diff === 'string')
      updateSession(sid, (s) => addAgentFileChanges(s.secret, changeTurn, { aggregate: p.diff }));
    if (method === 'item/agentMessage/delta')
      assistantMessage(runtime, p, p.delta, p.itemId, true);
    if (method === 'item/completed' || method === 'item/started') {
      const item = p.item || {};
      if (item.type === 'agentMessage' && item.text)
        assistantMessage(runtime, p, item.text, item.id);
      if (item.type === 'commandExecution')
        addMessage(
          sid,
          'tool',
          `${item.command || ''}${item.aggregatedOutput ? '\n' + item.aggregatedOutput : ''}\n${item.status || ''}`,
          item.id,
        );
      if (
        method === 'item/completed' &&
        item.type === 'commandExecution' &&
        item.exitCode === 0 &&
        currentTurnEvent(runtime, p)
      ) recordHarnessEvidence(runtime.harnessTurn, item.aggregatedOutput);
      if (item.type === 'fileChange')
        addMessage(
          sid,
          'tool',
          JSON.stringify(item.changes || [], null, 2),
          item.id,
        );
      if (changeTurn && item.type === 'mcpToolCall')
        addMessage(sid, 'tool', `MCP · ${item.server} · ${item.tool}\n${item.status || ''}`, item.id);
      if (changeTurn && ['collabAgentToolCall', 'multiAgentToolCall'].includes(item.type))
        addMessage(sid, 'tool', `Субагент · ${item.tool || ''}\n${item.status || ''}`, item.id);
      if (changeTurn && item.type === 'contextCompaction' && method === 'item/completed')
        addMessage(sid, 'tool', 'Контекст чата сжат', item.id);
      if (changeTurn && method === 'item/completed') {
        const edits = codexFileEdits(item);
        if (edits.length) updateSession(sid, (s) => addAgentFileChanges(s.secret, changeTurn, { edits }));
      }
    }
    if (method === 'item/commandExecution/outputDelta')
      addMessage(sid, 'tool', p.delta, p.itemId, true);
    if (runtime.provider === 'codex' && changeTurn &&
      (method === 'hook/started' || method === 'hook/completed') && p.run?.id)
      addMessage(sid, 'tool', `Хук · ${p.run.eventName || ''}\n${p.run.status || ''}`, 'hook:' + p.run.id);
    if (method === 'turn/completed') {
      if (!runtime.turnTimer || runtime.cancelled) return;
      if (p.threadId && p.threadId !== runtime.nativeId) return;
      if (p.turn?.id && runtime.turnId && p.turn.id !== runtime.turnId) return;
      const turn = runtime.changeTurn;
      runtime.turnId = null;
      const recording = startTurnCompletion(runtime);
      const serviceTurn = serviceTurnFor(runtime, p, p.turn?.id);
      const finish = async () => {
        if (p.turn?.status === 'completed') await checkConversationSources(runtime, serviceTurn);
        runtime.finishingTurn = false;
        if (!canUpdateSession(sid) || runtime.cancelled || runtime.changeTurn !== turn) return;
        runtime.changeTurn = null;
        updateSession(sid, (s) => {
          const outcome = p.turn?.status;
          closeHarnessTurn(runtime, s, outcome === 'completed' && s.status !== 'interrupted');
          finishServiceTurn(
            runtime,
            s,
            serviceTurn,
            outcome === 'completed',
            outcome !== 'interrupted' && !p.turn?.error?.message
              ? 'Агент не завершил оформление. Продолжите в этом чате.'
              : undefined,
          );
          s.status = outcome === 'completed' ? 'idle' : outcome === 'interrupted' ? 'interrupted' : 'error';
          if (s.status === 'idle') markCompletedReply(s, turn);
          s.secret.approvals = [];
          if (authorizationError(p.turn?.error?.message)) s.authError = signInHelp;
        });
        if (p.turn?.error?.message)
          addMessage(sid, 'system', authorizationError(p.turn.error.message) ? signInHelp : p.turn.error.message);
      };
      if (recording) void recording.then(finish);
      else void finish();
    }
    if (method === 'serverRequest/resolved')
      updateSession(sid, (s) => {
        s.secret.approvals = s.secret.approvals.filter(
          (a) => a.id !== String(p.requestId),
        );
        if (s.status === 'approval' && !s.secret.approvals.length) s.status = 'running';
      });
    if (method === 'error' && !p.willRetry)
      addMessage(sid, 'system', p.error?.message || 'Ошибка агента');
    if (method === 'session/update') {
      const u = p.update || {};
      const child = runtime.subagents.get(p.sessionId);
      if (p.sessionId && p.sessionId !== runtime.nativeId && !child) return;
      if (runtime.provider !== 'codex' && acpTurnActivity.has(u.sessionUpdate))
        noteTurnActivity(runtime);
      if (u.sessionUpdate === 'subagent_update') {
        const childId = u.sessionId;
        if (typeof childId !== 'string' || childId === runtime.nativeId || childId === p.sessionId) return;
        const previous = runtime.subagents.get(childId);
        if ((previous && previous.parent !== p.sessionId) || (!previous && runtime.subagents.size >= 100)) return;
        const subagent = {
          parent: p.sessionId,
          title: typeof u.title === 'string' ? u.title.slice(0, 150) || 'Субагент' : previous?.title || 'Субагент',
          state: u.state?.state || previous?.state || '',
        };
        runtime.subagents.set(childId, subagent);
        if (runtime.turnTimer && !runtime.cancelled)
          addMessage(sid, 'tool', `Субагент · ${subagent.title}\n${subagent.state}`, 'subagent:' + childId);
        return;
      }
      const legacyChild = u._meta?.['opencode/child-session'];
      if (u.sessionUpdate === 'session_message' && child && u.senderSessionId === p.sessionId &&
        typeof u.messageId === 'string' && Array.isArray(u.content) && runtime.turnTimer && !runtime.cancelled) {
        const text = u.content.filter((part) => part?.type === 'text' && typeof part.text === 'string')
          .map(({ text }) => text).join('\n');
        if (text) addMessage(sid, 'tool', `${child.title}\n${text}`, `subagent:${p.sessionId}:${u.messageId}`);
        return;
      }
      if (
        u.sessionUpdate === 'usage_update' &&
        !child && !legacyChild
      ) {
        const usage = sessionUsage(u);
        if (usage)
          updateSession(sid, (s) => {
            s.secret.usage = usage;
          });
      }
      if (!child && !legacyChild && runtime.provider !== 'codex' &&
        ['config_option_update', 'current_mode_update'].includes(u.sessionUpdate)) {
        const previous = acpModes(runtime).current;
        if (u.sessionUpdate === 'config_option_update' && Array.isArray(u.configOptions))
          runtime.modelState = { ...runtime.modelState, configOptions: u.configOptions };
        else if (typeof u.currentModeId === 'string' && u.currentModeId.length <= 160)
          runtime.modelState = {
            ...runtime.modelState,
            modes: { ...runtime.modelState?.modes, currentModeId: u.currentModeId },
            ...(Array.isArray(runtime.modelState?.configOptions) ? {
              configOptions: runtime.modelState.configOptions.map((option) =>
                option?.category === 'mode' && option.type === 'select'
                  ? { ...option, currentValue: u.currentModeId } : option),
            } : {}),
          };
        const next = acpModes(runtime).current;
        if (next != null) runtime.hasAgentModes = true;
        if (runtime.turnTimer && !runtime.cancelled) {
          const current = load(sid, 'session');
          if (current.mcpTurn) {
            try {
              checkDelegatedRuntime(runtime, current);
            } catch (error) {
              addMessage(sid, 'system', error.message);
              runtime.rpc.close();
              return;
            }
          }
          if (next && next !== previous) updateSession(sid, (s) => { s.agentMode = next; });
        }
      }
      if ((child || legacyChild) && u.sessionUpdate === 'agent_message_chunk' &&
        u.content?.type === 'text' && runtime.turnTimer && !runtime.cancelled) {
        const childId = child ? p.sessionId : legacyChild.id;
        if (typeof childId !== 'string') return;
        const id = `${runtime.messageId}:subagent:${childId}`;
        runtime.subagentReplies ??= new Set();
        const started = runtime.subagentReplies.has(id);
        runtime.subagentReplies.add(id);
        addMessage(sid, 'tool', started ? u.content.text :
          `${child?.title || legacyChild?.title || 'Субагент'}\n${u.content.text}`, id, started);
        return;
      }
      if (
        u.sessionUpdate === 'agent_message_chunk' &&
        u.content?.type === 'text' &&
        (!(runtime.serviceTurn || runtime.harnessTurn) ||
          (!u._meta?.['opencode/child-session'] &&
            (!p.sessionId || p.sessionId === runtime.nativeId)))
      )
        assistantMessage(runtime, p, u.content.text, runtime.messageId, true);
      if (['tool_call', 'tool_call_update'].includes(u.sessionUpdate)) {
        addMessage(
          sid,
          'tool',
          JSON.stringify(
            {
              title: u.title,
              ...(child ? { subagent: child.title } : {}),
              status: u.status,
              input: u.rawInput,
              content: u.content,
            },
            null,
            2,
          ),
          child ? `${p.sessionId}:${u.toolCallId}` : u.toolCallId,
        );
        if (changeTurn) {
          const edits = acpFileEdits(changeTurn, u);
          if (edits.length) updateSession(sid, (s) => addAgentFileChanges(s.secret, changeTurn, { edits }));
        }
      }
      if (
        runtime.harnessTurn &&
        ['tool_call', 'tool_call_update'].includes(u.sessionUpdate) &&
        u.status === 'completed' &&
        currentTurnEvent(runtime, p)
      ) {
        const output = typeof u.rawOutput === 'string'
          ? u.rawOutput
          : Array.isArray(u.content)
            ? u.content.map((entry) => entry?.content?.text || '').join('\n')
            : '';
        recordHarnessEvidence(runtime.harnessTurn, output);
      }
    }
  }
  async function withCodexHistory(m, session, profileId, request) {
    try {
      return await request();
    } catch (error) {
      if (
        serviceUser !== 'root' ||
        m.transport !== 'local' ||
        session.provider !== 'codex' ||
        !session.nativeId ||
        !(await recoverCodexHistory(
          error.cause || error,
          session.nativeId,
          profileId,
        ))
      )
        throw error;
      return request();
    }
  }
  async function runtimeFor(m, provider, session, check) {
    machine(m.id);
    assert(!closed, 'Исполнитель останавливается', 503);
    const accountId = session
      ? session.accountId || null
      : m.agentAccounts?.[provider] || null;
    if (accountId) accounts.connected(accountId, provider);
    const profileId = accountId
      ? session?.profileId || session?.id || accountId
      : session?.profileId;
    const key =
      session?.id || `account:${m.id}:${provider}:${accountId || 'native'}`;
    if (runtimes.has(key)) return runtimes.get(key);
    assert(
      runtimes.size < 16,
      'Открыто слишком много агентов. Завершите лишние диалоги.',
      429,
    );
    const runtime = {
      key,
      sessionId: session?.id,
      provider,
      machineId: m.id,
      accountId,
      extensionScope: session && extensionScope(session),
      commandAnnouncements: new Map(),
      subagents: new Map(),
    };
    runtimes.set(key, runtime);
    runtime.ready = (async () => {
      if (
        provider === 'opencode' &&
        session &&
        m.transport === 'local' &&
        serviceUser === 'root'
      ) {
        const status = await agentVersion(m, provider, openProcess, connectors);
        assert(
          !status.missing,
          'OpenCode недоступен для root. Установите его в карточке «Хост панели» → OpenCode и повторите.',
          403,
        );
      }
      if (provider === 'claude' && session && !accountId) {
        const auth = await claudeStatus(m, openProcess, connectors);
        assert(
          auth.ready,
          auth.error ||
            'Войдите с подпиской Claude в настройках аккаунтов или в карточке машины.',
          403,
        );
      }
      const cwd = session
        ? session.cwd ||
          (session.projectId
            ? load(session.projectId, 'workspace').path
            : await resolveHome(m))
        : undefined;
      runtime.cwd = cwd;
      check?.();
      if (accountId)
        runtime.releaseAccount = await accounts.prepare(
          m,
          provider,
          accountId,
          profileId,
          check,
        );
      if (m.transport === 'local' && session) {
        runtime.sshMcp = await sshMcp.register((tool, args, signal) => {
          const turn = runtime.sshTurn;
          return hostSsh.call(
            tool,
            args,
            turn,
            signal,
            (operation, deadline) => approveSsh(runtime, turn, operation, deadline),
            (operation, outcome) => {
              if (canUpdateSession(session.id))
                addMessage(
                  session.id,
                  'tool',
                  operation.action === 'exec'
                    ? `SSH · ${operation.machine} · ${operation.address}\n${operation.command}\n${outcome}`
                    : `SSH · ${sshActions[operation.action]} ${operation.service}\n${operation.machine} · ${operation.source}\n${outcome}`,
                );
            },
          );
        });
      }
      check?.();
      const opened = await openProcess(
        m,
        {
          provider,
          operation: 'agent',
          cwd,
          nativeDesktop: !!session?.nativeSource,
          ...(runtime.sshMcp ? { hostMcp: runtime.sshMcp } : {}),
          ...(profileId ? { profileId } : {}),
        },
        connectors,
      );
      if (closed || !store.get('servers', m.id) || deletingMachines.has(m.id)) {
        opened.close();
        throw new Error('Исполнитель останавливается');
      }
      runtime.rpc = new AgentRpc(opened, { coalesceCodexText: runtime.provider === 'codex' });
      runtime.rpc.on('message', (msg) => onMessage(runtime, msg));
      runtime.rpc.on('disconnected', () => {
        const expected = runtime.managedClose;
        clearTurnTimer(runtime);
        runtime.sshMcp?.close();
        runtimes.delete(key);
        if (runtime.releaseAccount)
          void releaseRuntime(runtime).catch(() => {});
        if (session && !expected && !runtime.finishingTurn && !runtime.cancelled && canUpdateSession(session.id)) {
          const finish = () => {
            runtime.changeTurn = null;
            if (!canUpdateSession(session.id)) return;
            updateSession(session.id, (s) => {
              closeHarnessTurn(runtime, s);
              if (['running', 'connecting', 'approval'].includes(s.status))
                s.status = 'interrupted';
              s.secret.approvals = [];
            });
          };
          const recording = recordWorkspaceChanges(runtime);
          if (recording) void recording.then(finish);
          else finish();
        }
      });
      try {
        if (provider === 'codex') {
          runtime.sshMcpSupported = !!runtime.sshMcp;
          await runtime.rpc.request('initialize', {
            clientInfo: {
              name: 'mayplane',
              title: 'mayplane',
              version: '0.2.0',
            },
            ...(accountId || session
              ? { capabilities: { experimentalApi: true } }
              : {}),
          });
          runtime.rpc.notify('initialized');
          if (accountId) await accounts.authenticate(runtime.rpc, accountId, check);
          runtime.limitsAuthenticated = true;
          if (session) {
            const auth = await runtime.rpc.request('account/read', {
              refreshToken: false,
            });
            assert(
              auth.account ||
                auth.requiresOpenaiAuth === false ||
                (session.nativeModelProvider &&
                  !['openai', 'openai_chatgpt_plan'].includes(
                    session.nativeModelProvider,
                  )),
              'Для Codex нужна авторизация. Добавьте аккаунт в Настройках и выберите его под полем сообщения.',
              403,
            );
            if (session.model || session.reasoning) {
              const catalog = await codexModels(runtime.rpc);
              validateSelection(
                catalog,
                session.model || '',
                session.reasoning || '',
              );
              runtime.defaultReasoning = catalog.models.find(
                (m) => m.id === session.model,
              )?.defaultReasoning;
            }
            const params = {
              ...(session.nativeModelProvider
                ? { modelProvider: session.nativeModelProvider }
                : {}),
              cwd,
              approvalPolicy: 'on-request',
              sandbox:
                session.mode === 'read-only' ? 'read-only' : 'workspace-write',
              ...(session.model ? { model: session.model } : {}),
            };
            const result = await withCodexHistory(m, session, profileId, () =>
              runtime.rpc.request(
                session.nativeId ? 'thread/resume' : 'thread/start',
                {
                  ...params,
                  ...(session.nativeId ? { threadId: session.nativeId } : {}),
                },
              ),
            );
            runtime.nativeId = result.thread.id;
            runtime.codexModel = result.model;
            runtime.defaultReasoning ??= result.reasoningEffort;
          }
        } else {
          const result = await runtime.rpc.request('initialize', {
            protocolVersion: 1,
            clientCapabilities: session ? { subagents: {}, elicitation: { url: {} } } : {},
            clientInfo: { name: 'mayplane', version: '0.2.0' },
          });
          runtime.supportsImages = result.agentCapabilities?.promptCapabilities?.image === true;
          runtime.canLoadSession = result.agentCapabilities?.loadSession === true;
          if (session) {
            runtime.sshMcpSupported = !!runtime.sshMcp &&
              result.agentCapabilities?.mcpCapabilities?.http === true;
            assert(
              !session.nativeId || result.agentCapabilities?.loadSession,
              'Эта версия агента не поддерживает возобновление. Обновите установку или создайте новый диалог.',
              409,
            );
            runtime.replaying = !!session.nativeId;
            const loaded = await runtime.rpc.request(
              session.nativeId ? 'session/load' : 'session/new',
              {
                cwd,
                mcpServers: runtime.sshMcpSupported
                  ? [hostSshAcpServer(runtime.sshMcp)] : [],
                ...(session.nativeId ? { sessionId: session.nativeId } : {}),
              },
            );
            runtime.replaying = false;
            runtime.nativeId = session.nativeId || loaded.sessionId;
            const commands = runtime.commandAnnouncements.get(runtime.nativeId);
            runtime.commandAnnouncements.clear();
            if (commands) saveAcpCommands(runtime, commands);
            runtime.modelState = loaded;
            const modes = acpModes(runtime);
            runtime.hasAgentModes = modes.current != null || modes.options.length > 0;
            if (session.model || session.reasoning)
              await setAcpSelection(
                runtime.rpc,
                runtime,
                session.model || '',
                session.reasoning || '',
              );
          }
        }
        if (session && store.get('settings', session.id))
          updateSession(session.id, (s) => {
            s.nativeId = runtime.nativeId;
          });
      } catch (error) {
        runtime.rpc.close();
        throw error;
      }
      return runtime;
    })().catch(async (error) => {
      runtimes.delete(key);
      runtime.sshMcp?.close();
      if (runtime.releaseAccount || runtime.cleanupPromise)
        await releaseRuntime(runtime).catch(() => {});
      throw Object.assign(
        new Error(
          error.status === 403
            ? error.message
            : `Не удалось подключить ${providers[provider].name}. Проверьте установку, вход и путь проекта. ${error.message}`,
        ),
        { status: error.status || 400 },
      );
    });
    return runtime;
  }
  async function releaseRuntime(runtime) {
    if (runtime.cleanupPromise) return runtime.cleanupPromise;
    runtime.serviceTurn?.inventory?.abort();
    const release = runtime.releaseAccount;
    runtime.releaseAccount = null;
    runtime.managedClose = true;
    runtime.rpc?.close();
    runtime.cleanupPromise = Promise.resolve().then(() => release?.());
    return runtime.cleanupPromise;
  }
  async function releaseSessionProbe(runtime, session, existing) {
    if (!runtime || existing) return;
    await releaseRuntime(runtime);
    if (!session.nativeId && session.provider !== 'codex' && !runtime.canLoadSession &&
      canUpdateSession(session.id)) {
      const current = load(session.id, 'session');
      if (current.nativeId === runtime.nativeId) {
        delete current.nativeId;
        save(current);
      }
    }
  }
  async function status(m, provider) {
    if (provider === 'claude')
      return claudeStatus(
        m,
        openProcess,
        connectors,
        m.agentAccounts?.claude
          ? accounts.connected(m.agentAccounts.claude, 'claude')
          : null,
      );
    const version = await agentVersion(m, provider, openProcess, connectors);
    if (!version.installed || provider !== 'codex')
      return { ...version, account: null, models: [] };
    try {
      if (provider === 'codex') {
        const r = await (await runtimeFor(m, provider)).ready;
        const account = await r.rpc.request('account/read', {
          refreshToken: false,
        });
        let catalog = { models: [] },
          catalogError;
        try {
          catalog = await codexModels(r.rpc);
        } catch (error) {
          catalogError = agentError(m, error.message);
        }
        return {
          ...version,
          ready: true,
          ...(catalogError
            ? { error: `Каталог моделей недоступен: ${catalogError}` }
            : {}),
          account: account.account
            ? {
                type: account.account.type,
                email: account.account.email,
                planType: account.account.planType,
              }
            : null,
          models: catalog.models,
          login: r.login || null,
        };
      }
    } catch (error) {
      return {
        ...version,
        ready: false,
        account: null,
        models: [],
        error: agentError(m, error.message),
      };
    }
  }
  function snapshot() {
    const settings = store.list('settings');
    return {
      accounts: accounts.list(),
      tasks: [...tasks.values()]
        .filter((t) => t.status === 'running')
        .map(({ id, machineId, provider, operation, status }) => ({
          id,
          machineId,
          provider,
          operation,
          status,
        })),
      projects: records('workspace', settings),
      services: services.list(settings),
      capabilities: {
        replyPush: true,
        serviceChat: true,
        chatExecution: true,
        chatAgentModes: true,
        chatEditing: true,
        agentExtensions: true,
        serviceWorkspace: true,
        serviceFieldSharing: true,
        chatMentions: true,
        chatAttachments: true,
        hostSsh: true,
      },
      sessions: sessions(settings).sort((a, b) =>
        b.updatedAt.localeCompare(a.updatedAt),
      ),
      providers: Object.entries(providers).map(([id, p]) => ({
        id,
        name: p.name,
      })),
      localMachineId: store.list('servers').find((s) => s.transport === 'local')
        ?.id,
      host: {
        name: os.hostname(),
        platform: process.platform,
        username: os.userInfo().username,
        serviceUser,
      },
      connection: { connectorUrl },
    };
  }
  async function syncNative(
    session,
    { importing = false, allowActive = false, mode } = {},
  ) {
    assert(
      (session.nativeSource || importing) && !session.profileId,
      'Этот чат уже хранится в панели',
    );
    assert(
      !nativeChanges.has(session.id) &&
        !modelChanges.has(session.id) &&
        !['running', 'connecting', 'approval'].includes(session.status),
      'Дождитесь завершения работы диалога',
      409,
    );
    nativeChanges.add(session.id);
    try {
      const m = machine(session.machineId);
      runtimes.get(session.id)?.rpc?.close();
      const data = await withCodexHistory(m, session, undefined, () =>
        nativeSessions.read(
          m,
          session.provider,
          session.nativeId,
          session.cwd,
          { allowActive },
        ),
      );
      return updateSession(session.id, (s) => {
        if (importing) {
          if (!allowActive) delete s.nativeHandoffPending;
          else if (!s.nativeSource) s.nativeHandoffPending = true;
        }
        s.nativeSource = true;
        // Imported history can contain new turns outside of MCP. A later
        // account change must not give the old grant control of those turns.
        if (s.mcpConnectionId) {
          s.mcpTurn = false;
          delete s.mcpSelection;
          delete s.secret.mcpDraftTurnId;
          delete s.secret.mcpDraftMentions;
        }
        s.nativeModelProvider = data.modelProvider;
        if (!sameWorkspaceDirectory(s.cwd, data.cwd, m.platform))
          s.projectId = null;
        s.cwd = data.cwd;
        if (importing && !allowActive && s.provider === 'codex' && mode)
          s.mode = mode;
        const savedPrompts = new Map(s.secret.messages
          .filter((message) => message.attachments?.length || message.serviceFieldLabels?.length)
          .map((message) => [message.id, message]));
        let draftingTurn = false, harnessTurn = false, customizingTurn = false;
        s.secret.messages = data.messages.map((message) => {
          if (message.role === 'user') {
            const attachmentPrompt = unwrapChatAttachments(message.content);
            if (attachmentPrompt) message = { ...message, content: attachmentPrompt.text };
            const fieldInput = unwrapServiceFieldContext(message.content);
            if (fieldInput) message = { ...message, content: fieldInput.text };
            const promptId = attachmentPrompt?.id ?? fieldInput?.id;
            const savedPrompt = promptId && savedPrompts.get(promptId);
            const task = unwrapHarnessInput(message.content);
            harnessTurn = task !== null;
            const targets = unwrapChatTargetsInput(task ?? message.content);
            const input = targets?.content ?? task ?? message.content;
            const mentions = targets?.mentions ? { mentions: targets.mentions } : {};
            const customization = unwrapServiceCustomizationInput(input);
            customizingTurn = customization !== null;
            if (customizingTurn) {
              draftingTurn = false;
              return savedPrompt || { ...message, content: customization, ...mentions };
            }
            const visible = visibleServiceChatInput(input);
            draftingTurn = visible.content !== input;
            return savedPrompt || { ...message, ...visible, ...mentions };
          }
          if (message.role === 'assistant') {
            let content = harnessTurn
              ? (harnessReport(message.content)?.text ?? message.content)
              : message.content;
            if (customizingTurn) content = serviceCustomizationBlock(content)?.text ?? content;
            return {
              ...message,
              content,
              ...(draftingTurn && serviceChatBlock(content)
                ? { serviceOutput: true }
                : {}),
            };
          }
          return message;
        });
        s.secret.approvals = [];
        s.authError = null;
        s.secret.errorMessage = null;
        s.nativeSyncedAt = now();
      });
    } finally {
      nativeChanges.delete(session.id);
    }
  }
  async function sample(id) {
    if (refreshing.has(id)) return refreshing.get(id);
    const pending = sampleMachine(id);
    refreshing.set(id, pending);
    try {
      return await pending;
    } finally {
      if (refreshing.get(id) === pending) refreshing.delete(id);
    }
  }
  async function sampleMachine(id) {
    const m = machine(id);
    const identity = (value) =>
      JSON.stringify([
        value.host,
        value.port,
        value.username,
        value.fingerprint,
        value.secret,
      ]);
    const originalIdentity = identity(m);
    try {
      if (m.transport === 'connector')
        assert(connectors.connected(id), 'Компьютер отключён', 409);
      else {
        if (m.transport === 'local') Object.assign(m, localMetrics());
        else {
          const ssh = await connect(m);
          try {
            Object.assign(m, await metrics(ssh));
          } finally {
            ssh.end();
          }
        }
        const current = machine(id);
        assert(
          identity(current) === originalIdentity,
          'Параметры подключения изменились. Измерение пропущено.',
          409,
        );
        const measured = Object.fromEntries(
          [
            'cpu',
            'memory',
            'disk',
            'cpuCores',
            'memoryUsedBytes',
            'memoryTotalBytes',
            'memoryAvailableBytes',
            'diskUsedBytes',
            'diskTotalBytes',
            'diskAvailableBytes',
            'status',
            'platform',
            'ipv4',
            'ipv6',
            'uptime',
            'specs',
            'checkedAt',
            'networkRx',
            'networkTx',
            'homePath',
          ]
            .filter((k) => m[k] !== undefined)
            .map((k) => [k, m[k]]),
        );
        Object.assign(current, measured);
        current.history = [
          ...(current.history || []),
          metricSample(current),
        ].slice(-120);
        saveMachine(current);
      }
      void accounts.cleanupMachine(machine(id));
      return publicRecord(machine(id));
    } catch (error) {
      const current = machine(id);
      if (identity(current) === originalIdentity && error.status !== 409) {
        current.status = 'offline';
        current.cpu = null;
        current.memory = null;
        current.disk = null;
        current.checkedAt = now();
        saveMachine(current);
      }
      throw error;
    }
  }
  async function updatesFor(m, provider) {
    const installed = await agentVersion(m, provider, openProcess, connectors);
    assert(installed.installed, installed.missing ? 'Сначала установите агента' :
      installed.error || 'Не удалось проверить версию агента', installed.missing ? 409 : 502);
    return agentUpdateInfo(provider, installed.version, fetchReleases);
  }
  async function task(m, provider, operation) {
    assert(
      !openingTasks.has(m.id) &&
        ![...tasks.values()].some(
          (t) => t.machineId === m.id && t.status === 'running',
        ),
      'На машине уже выполняется установка или вход',
      409,
    );
    if (tasks.size > 40)
      for (const [id, t] of tasks) if (t.status !== 'running') tasks.delete(id);
    openingTasks.set(m.id, { provider, operation });
    let p;
    try {
      const options = { provider, operation };
      if (operation === 'update' && provider === 'opencode') {
        const info = await updatesFor(m, provider);
        assert(info.updateAvailable, 'Новых версий OpenCode нет', 409);
        options.updateTarget = info.latestVersion;
      }
      p = await openProcess(m, options, connectors);
    } finally {
      openingTasks.delete(m.id);
    }
    const t = {
      id: randomUUID(),
      machineId: m.id,
      provider,
      operation,
      status: 'running',
      output: '',
      createdAt: now(),
      process: p,
      secrets: [],
    };
    tasks.set(t.id, t);
    store.events.emit('change', 'hub');
    const finish = (code) => {
      if (t.status !== 'running') return;
      clearTimeout(t.timer);
      t.status = code === 0 ? 'success' : 'error';
      store.events.emit('change', 'hub');
      if (code === 0 && ['install', 'update', 'login', 'logout'].includes(operation)) {
        for (const r of runtimes.values())
          if (r.machineId === m.id && r.provider === provider) r.rpc?.close();
        modelCatalog.invalidate(m.id, provider);
        accounts.invalidateMachine(m.id);
        agentLimits.invalidateMachine(m.id, provider);
      }
      p.close();
    };
    let terminalOutput = '';
    const capture = (bytes) => {
      if (provider === 'claude')
        terminalOutput = (terminalOutput + bytes.toString()).slice(-65536);
      t.output = redact(
        provider === 'claude'
          ? stripVTControlCharacters(terminalOutput)
          : t.output + bytes.toString(),
        [...Object.values(m.secret || {}), ...t.secrets],
      ).slice(-32768);
      if (provider === 'claude' && operation === 'login')
        t.loginUrl = claudeLoginUrl(terminalOutput) || t.loginUrl;
    };
    p.stdout.on('data', capture);
    p.stderr.on('data', capture);
    p.events.on('close', finish);
    p.events.on('error', () => {
      t.output +=
        '\nНе удалось запустить процесс. Проверьте соединение, путь и установку агента.';
      finish(1);
    });
    t.timer = setTimeout(
      () => {
        t.output +=
          '\nОперация не завершилась за 10 минут. Проверьте соединение и повторите.';
        finish(1);
      },
      10 * 60 * 1000,
    );
    t.timer.unref();
    return { id: t.id };
  }
  function agentMaintenance(machineId, provider) {
    const opening = openingTasks.get(machineId);
    return (opening?.provider === provider && ['install', 'update'].includes(opening.operation)) ||
      [...tasks.values()].some((task) => task.machineId === machineId &&
        task.provider === provider && task.status === 'running' &&
        ['install', 'update'].includes(task.operation));
  }
  async function removeObject(plan, body) {
    assert(body.confirm === true, 'Подтвердите удаление из панели');
    if (
      plan.kind === 'machine' &&
      (plan.chats.length || plan.projects.length || plan.services.length)
    )
      assert(
        body.confirmName === plan.name,
        'Введите название машины для подтверждения удаления связанных данных',
      );
    if (body.revision !== undefined)
      assert(
        body.revision === plan.revision,
        'Состав объекта изменился. Закройте окно и подтвердите удаление заново.',
        409,
      );
    const changedSessions = plan.chats;
    assert(
      !changedSessions.some(
        (s) =>
          deletingSessions.has(s.id) ||
          nativeChanges.has(s.id) ||
          modelChanges.has(s.id) ||
          ['running', 'connecting', 'approval'].includes(s.status),
      ),
      'Сначала остановите активные чаты и дождитесь синхронизации',
      409,
    );
    assert(
      !changedSessions.some((s) => {
        const runtime = runtimes.get(s.id);
        return runtime && !runtime.rpc;
      }),
      'Дождитесь завершения подключения агента после остановки',
      409,
    );
    assert(
      !plan.projects.some((p) => deletingProjects.has(p.id)) &&
        !deletingMachines.has(plan.id),
      'Объект уже удаляется',
      409,
    );
    assertRemovalJobs(store, plan);
    if (plan.kind === 'machine') {
      assert(
        !openingTasks.has(plan.id) &&
          ![...tasks.values()].some(
            (t) => t.machineId === plan.id && t.status === 'running',
          ),
        'Сначала завершите установку или вход агента на машине',
        409,
      );
      assert(
        ![...nativeChanges].some((key) => {
          try {
            return JSON.parse(key)[0] === plan.id;
          } catch {
            return false;
          }
        }),
        'Дождитесь подключения истории с машины',
        409,
      );
    }
    for (const s of changedSessions) deletingSessions.add(s.id);
    for (const p of plan.projects) deletingProjects.add(p.id);
    if (plan.kind === 'machine') deletingMachines.add(plan.id);
    try {
      for (const runtime of [...runtimes.values()].filter(
        (r) =>
          changedSessions.some((s) => s.id === r.sessionId) ||
          (plan.kind === 'machine' && r.machineId === plan.id),
      )) {
        runtime.cancelled = true;
        await releaseRuntime(runtime).catch(() => {});
        runtimes.delete(runtime.key);
      }
      // Re-read credential targets: closing a runtime may just have saved rotated OAuth credentials.
      const current = removalPlan(store, plan.kind, plan.id, {
        deleteChats: plan.deleteChats,
      });
      assert(
        current.revision === plan.revision,
        'Состав объекта изменился. Закройте окно и подтвердите удаление заново.',
        409,
      );
      assertRemovalJobs(store, current);
      if (plan.kind === 'machine')
        assert(
          !current.targets.some((t) => t.credentialPresent) ||
            body.allowUnclearedCredentials === true,
          'На машине остаются копии доступа к агентам. Подключите её и отключите аккаунты либо подтвердите удаление без очистки профилей.',
          409,
        );
      store.db.exec('BEGIN IMMEDIATE');
      let result;
      try {
        result = commitRemoval(store, current);
        store.db.exec('COMMIT');
      } catch (error) {
        store.db.exec('ROLLBACK');
        throw error;
      }
      services.forgetServices(result.deletedServices);
      store.events.emit('change', 'hub');
      store.events.emit('change', 'state');
      for (const id of result.deletedChats) releaseStagedFiles(id);
      if (plan.kind === 'machine') {
        services.forgetMachine(plan.id);
        connectors.revoke(plan.id);
        for (const provider of Object.keys(providers))
          modelCatalog.invalidate(plan.id, provider);
        agentLimits.invalidateMachine(plan.id);
        accounts.invalidateMachine(plan.id);
        for (const [id, t] of tasks)
          if (t.machineId === plan.id) tasks.delete(id);
      } else if (current.targets.some((t) => t.credentialPresent)) {
        const m = store.get('servers', current.chats[0]?.machineId);
        if (m) void accounts.cleanupMachine(m).catch(() => {});
      }
      return result;
    } finally {
      for (const s of changedSessions) deletingSessions.delete(s.id);
      for (const p of plan.projects) deletingProjects.delete(p.id);
      if (plan.kind === 'machine') deletingMachines.delete(plan.id);
    }
  }
  function workspaceLocation(id, kind) {
    const work = load(id, kind);
    const target = machine(work.machineId);
    assert(!deletingSessions.has(id) && !deletingProjects.has(id), 'Рабочая папка удаляется из панели', 409);
    const cwd = work.path || work.cwd ||
      (work.projectId ? load(work.projectId, 'workspace').path : undefined);
    return { target, cwd };
  }
  async function handle(path, method, body, send, ownerId, attachments = [], delegated, query = new URLSearchParams()) {
    if (!path.startsWith('/api/hub')) return false;
    if (path === '/api/hub/notifications/push') {
      push.handle(method, body, ownerId, send);
      return true;
    }
    const preview = path.match(/^\/api\/hub\/sessions\/([a-f0-9-]+)\/notice-preview$/);
    if (preview && method === 'GET') {
      const session = load(preview[1], 'session');
      send({
        reply: { version: session.replyVersion, preview: session.secret.replyPreview },
        request: pendingChatRequest(session),
      });
      return true;
    }
    const browse = path.match(/^\/api\/hub\/machines\/([a-f0-9-]+)\/files\/(browse|roots)$/);
    if (browse && method === 'POST') {
      send(await inspect(machine(browse[1]), browse[2], body));
      return true;
    }
    const files = path.match(/^\/api\/hub\/(projects|sessions)\/([a-f0-9-]+)\/files\/(tree|file|git|patch)$/);
    if (files && method === 'POST') {
      const [, kind, id, operation] = files;
      const { target, cwd } = workspaceLocation(id, kind === 'projects' ? 'workspace' : 'session');
      send(await inspect(target, operation, { ...body, root: cwd || await resolveHome(target) }));
      return true;
    }
    const history = path.match(/^\/api\/hub\/sessions\/([a-f0-9-]+)\/changes(?:\/([a-f0-9-]+))?$/);
    if (history && method === 'GET') {
      const { secret } = load(history[1], 'session');
      if (history[2]) {
        const turn = secret.fileChanges?.find((item) => item.id === history[2]);
        assert(turn, 'Отчёт об изменениях больше не доступен', 404);
        send(turn);
      } else send({ turns: agentChangeSummaries({
        fileChanges: secret.fileChanges,
        messages: (secret.fileChanges || []).map(({ id }) => store.history.find(history[1], id)).filter(Boolean),
      }) });
      return true;
    }
    const removal = path.match(
      /^\/api\/hub\/removals\/(chat|project|service|machine)\/([a-f0-9-]+)$/,
    );
    if (removal && ['GET', 'DELETE'].includes(method)) {
      const plan = removalPlan(store, removal[1], removal[2], {
        deleteChats: body.deleteChats === true,
      });
      if (method === 'GET') send(removalPreview(plan));
      else send(await removeObject(plan, body));
      return true;
    }
    if (await accounts.handle(path, method, body, send)) return true;
    delegated?.check();
    if (await services.handle(path, method, body, send)) return true;
    if (path === '/api/hub/service-updates' && method === 'GET') {
      const ids = new Set(query.getAll('id'));
      assert(ids.size > 0 && ids.size <= 64, 'Invalid service selection');
      send({ services: services.list().filter((s) => ids.has(s.id)) });
      return true;
    }
    if (path === '/api/hub' && method === 'GET') {
      send(snapshot());
      return true;
    }
    if (path === '/api/hub/host/service-user' && method === 'POST') {
      assert(body.confirm === true, 'Подтвердите смену пользователя службы');
      assert(!sessions().some((s) => ['running', 'connecting', 'approval'].includes(s.status)) &&
        !openingTasks.size && ![...tasks.values()].some((task) => task.status === 'running') &&
        !store.list('jobs').some((job) => ['pending', 'deploying'].includes(job.status)),
        'Дождитесь завершения активных задач перед перезапуском MayPlane', 409);
      await scheduleServiceUser(body.user, findMachine(body.machineId) ? machine(body.machineId) : null);
      send({ accepted: true }, 202);
      return true;
    }
    if (
      ['/api/hub/local', '/api/hub/host'].includes(path) &&
      method === 'POST'
    ) {
      assert(
        body.name === undefined ||
          (typeof body.name === 'string' &&
            body.name.trim() &&
            body.name.length <= 64),
        'Название хоста: от 1 до 64 символов',
      );
      let m = store.list('servers').find((s) => s.transport === 'local');
      if (!m) {
        m = {
          id: randomUUID(),
          name: body.name?.trim() || `Хост панели · ${os.hostname()}`,
          host: '127.0.0.1',
          port: 0,
          username: os.userInfo().username,
          region: 'Хост панели',
          transport: 'local',
          ...localMetrics(),
        };
        saveMachine(m);
      }
      send(m, 201);
      return true;
    }
    if (path === '/api/hub/pair' && method === 'POST') {
      send(connectors.pair(body.name), 201);
      return true;
    }
    const nativeMatch = path.match(
      /^\/api\/hub\/machines\/([a-f0-9-]+)\/agents\/(codex|opencode|claude)\/native-sessions$/,
    );
    if (nativeMatch && method === 'POST') {
      const m = machine(nativeMatch[1]);
      const provider = nativeMatch[2];
      const result = await nativeSessions.list(m, provider, {
        cursor: body.cursor || null,
        cwd: body.cwd,
      });
      const imported = new Map(
        machineNativeSessions(m.id, provider)
          .filter((s) => s.nativeSource)
          .map((s) => [s.nativeId, s.id]),
      );
      send({
        ...result,
        sessions: result.sessions.map((s) => ({
          ...s,
          importedSessionId: imported.get(s.nativeId) || null,
        })),
      });
      return true;
    }
    if (path === '/api/hub/sessions/import' && method === 'POST') {
      assert(
        body.mode === undefined || nativeAccessModes.includes(body.mode),
        'Некорректный режим доступа',
      );
      const m = machine(body.machineId),
        provider = body.provider;
      const viewing = body.openForReading === true && body.stopped !== true;
      assert(
        viewing || body.stopped === true,
        'Завершите активный ход в исходном приложении и подтвердите переход',
      );
      const key = JSON.stringify([m.id, provider, body.nativeId]);
      assert(!nativeChanges.has(key), 'Этот диалог уже подключается', 409);
      nativeChanges.add(key);
      try {
        const existing = machineNativeSessions(m.id, provider).find(
          (s) => s.nativeId === body.nativeId,
        );
        if (existing) {
          const saved = load(existing.id, 'session');
          const busy = ['running', 'connecting', 'approval'].includes(
            saved.status,
          );
          if (viewing && busy) {
            send(publicRecord(saved));
            return true;
          }
          assert(
            !busy,
            'Диалог уже выполняется в панели',
            409,
          );
          send(
            publicRecord(
              await syncNative(
                {
                  ...saved,
                  cwd:
                    body.cwd ||
                    saved.cwd ||
                    (saved.projectId
                      ? load(saved.projectId, 'workspace').path
                      : undefined),
                },
                { importing: true, allowActive: viewing, mode: body.mode },
              ),
            ),
          );
          return true;
        }
        const data = await nativeSessions.read(
          m,
          provider,
          body.nativeId,
          body.cwd,
          { allowActive: viewing },
        );
        const project = records('workspace').find(
          (p) => p.machineId === m.id && sameWorkspaceDirectory(p.path, data.cwd, m.platform),
        );
        const session = {
          id: randomUUID(),
          recordType: 'session',
          machineId: m.id,
          provider,
          projectId: project?.id || null,
          cwd: data.cwd,
          nativeId: data.nativeId,
          nativeModelProvider: data.modelProvider,
          accountId: null,
          model: '',
          reasoning: '',
          mode:
            provider === 'codex'
              ? (!viewing && body.mode) || 'read-only'
              : 'workspace-write',
          title: data.title,
          customTitle: true,
          nativeSource: true,
          ...(viewing ? { nativeHandoffPending: true } : {}),
          nativeSyncedAt: now(),
          status: 'idle',
          archived: false,
          createdAt: now(),
          updatedAt: now(),
          secret: { messages: data.messages, approvals: [] },
        };
        save(session);
        send(publicRecord(session), 201);
        return true;
      } finally {
        nativeChanges.delete(key);
      }
    }
    const pairing = path.match(/^\/api\/hub\/pair\/([a-f0-9-]+)$/);
    if (pairing && ['GET', 'DELETE'].includes(method)) {
      send(connectors.pairStatus(pairing[1], method === 'DELETE'));
      return true;
    }
    if (path === '/api/hub/projects' && method === 'POST') {
      const m = machine(body.machineId);
      assert(
        typeof body.name === 'string' &&
          body.name.trim() &&
          body.name.length <= 80,
        'Укажите название проекта',
      );
      const path = projectPath(body.path, m.platform || 'linux');
      assert(
        !records('workspace').some(
          (p) => p.machineId === m.id && sameWorkspaceDirectory(p.path, path, m.platform),
        ),
        'Этот каталог уже добавлен',
        409,
      );
      const project = {
        id: randomUUID(),
        recordType: 'workspace',
        name: body.name.trim(),
        machineId: m.id,
        path,
        repo: String(body.repo || '').slice(0, 500),
        createdAt: now(),
      };
      if (project.repo) {
        const url = new URL(project.repo);
        assert(
          url.protocol === 'https:' &&
            !url.username &&
            !url.password &&
            !url.search &&
            !url.hash,
          'Репозиторий: HTTPS URL без секретов',
        );
      }
      save(project);
      send(project, 201);
      return true;
    }
    const projectMatch = path.match(/^\/api\/hub\/projects\/([a-f0-9-]+)$/);
    if (projectMatch && method === 'PATCH') {
      const p = load(projectMatch[1], 'workspace');
      assert(
        typeof body.name === 'string' &&
          body.name.trim() &&
          body.name.length <= 80,
        'Название проекта: от 1 до 80 символов',
      );
      p.name = body.name.trim();
      save(p);
      send(p);
      return true;
    }
    if (projectMatch && method === 'DELETE') {
      const deleteChats = body.deleteChats === true;
      const result = await removeObject(
        removalPlan(store, 'project', projectMatch[1], { deleteChats }),
        deleteChats ? body : { ...body, confirm: true },
      );
      send(deleteChats ? result : { ok: true });
      return true;
    }
    if (path === '/api/hub/sessions' && method === 'POST') {
      const location = body.serviceId ? locationForService(body.serviceId) : null;
      const projectId = location ? location.projectId : body.projectId;
      const p = projectId ? load(projectId, 'workspace') : null;
      const m = machine(location?.machineId || p?.machineId || body.machineId);
      const sshTarget = body.sshTarget === undefined ? null : chatReference(body.sshTarget);
      if (sshTarget) {
        assert(
          !location && m.transport === 'local' && chatTargets.resolve(sshTarget).binding,
          'Для чата на хосте выберите SSH-сервер или его сервис',
        );
      }
      if (location && Object.hasOwn(body, 'serviceCwd'))
        assert(body.serviceCwd === location.cwd || sameWorkspaceDirectory(body.serviceCwd, location.cwd, m.platform),
          'Рабочая папка сервиса изменилась. Откройте создание чата ещё раз.', 409);
      const accountId = Object.hasOwn(body, 'accountId')
        ? body.accountId
        : m.agentAccounts?.[body.provider] || null;
      if (accountId) accounts.connected(accountId, body.provider);
      if ((p || location) && body.machineId)
        assert(
          m.id === body.machineId,
          'Рабочая папка находится на другой машине',
        );
      assert(providers[body.provider], 'Выберите агента');
      assert(
        ['read-only', 'workspace-write'].includes(
          body.mode || 'workspace-write',
        ),
        'Выберите режим',
      );
      assert(
        body.provider === 'codex' || body.mode !== 'read-only',
        'Для этого агента используйте его штатные подтверждения инструментов',
      );
      if (delegated && body.agentMode !== undefined)
        assert(mcpAgentModes(body.provider).includes(body.agentMode),
          'Этот режим агента недоступен для задач MCP.', 403);
      const session = {
        id: randomUUID(),
        recordType: 'session',
        projectId: p?.id || null,
        machineId: m.id,
        ...(location ? { serviceId: body.serviceId } : {}),
        ...(delegated ? { mcpConnectionId: delegated.id, mcpConnectionName: delegated.name } : {}),
        ...(delegated?.grantId ? { mcpGrantId: delegated.grantId } : {}),
        ...(delegated && body.agentMode ? { agentMode: body.agentMode } : {}),
        ...(sshTarget ? { sshTarget } : {}),
        cwd: projectPath(p?.path || location?.cwd || (!location && body.cwd) || (await resolveHome(m)), m.platform || 'linux'),
        provider: body.provider,
        accountId: accountId || null,
        mode:
          body.mode ||
          (!p && body.provider === 'codex' ? 'read-only' : 'workspace-write'),
        model: body.model ?? '',
        reasoning: body.reasoning ?? '',
        title: 'Новый чат',
        status: 'idle',
        archived: false,
        createdAt: now(),
        updatedAt: now(),
        secret: { messages: [], approvals: [] },
      };
      if (session.accountId) session.profileId = session.id;
      if (session.model || session.reasoning) {
        const catalog = await modelCatalog.get(
          m,
          session.provider,
          session.cwd,
          { model: session.model, accountId: session.accountId, check: delegated?.check },
        );
        validateSelection(catalog, session.model, session.reasoning);
      } else
        validateSelection({ models: [] }, session.model, session.reasoning);
      if (location) assert(JSON.stringify(locationForService(body.serviceId)) === JSON.stringify(location),
        'Рабочая папка сервиса изменилась. Откройте создание чата ещё раз.', 409);
      delegated?.check();
      save(session);
      send(publicRecord(session), 201);
      return true;
    }
    const syncMatch = path.match(/^\/api\/hub\/sessions\/([a-f0-9-]+)\/sync$/);
    if (syncMatch && method === 'POST') {
      send(
        publicRecord(
          await syncNative(load(syncMatch[1], 'session'), { allowActive: true }),
        ),
      );
      return true;
    }
    const customizationMatch = path.match(
      /^\/api\/hub\/sessions\/([a-f0-9-]+)\/service-customizations\/([a-f0-9-]+)\/apply$/,
    );
    if (customizationMatch && method === 'POST') {
      const [, sessionId, draftId] = customizationMatch;
      const session = load(sessionId, 'session');
      assert(!session.archived && !deletingSessions.has(sessionId) && !deletingMachines.has(session.machineId) &&
        !nativeChanges.has(sessionId) && !['running', 'connecting', 'approval'].includes(session.status),
        'Дождитесь ответа агента или восстановите чат из архива.', 409);
      const draft = session.secret.serviceCustomizations?.find((entry) => entry.id === draftId);
      assert(hasServiceCustomizationChanges(draft), 'Предложение не найдено', 404);
      let appliedAt = draft.appliedAt;
      if (!appliedAt) {
        assert(!draft.replaced, 'В чате есть более новое предложение для этого сервиса.', 409);
        const service = services.get(draft.serviceId);
        appliedAt = now();
        services.saveCustomization(service, draft, () => {
          updateSession(sessionId, (record) => {
            record.secret.serviceCustomizations.find((entry) => entry.id === draftId).appliedAt = appliedAt;
          });
        });
      }
      send({ serviceId: draft.serviceId, appliedAt });
      return true;
    }
    const serviceChatMatch = path.match(
      /^\/api\/hub\/sessions\/([a-f0-9-]+)\/service-drafts(?:\/([a-f0-9-]+)\/save)?$/,
    );
    if (serviceChatMatch && method === (serviceChatMatch[2] ? 'POST' : 'PATCH')) {
      const [, sessionId, batchId] = serviceChatMatch;
      delegated?.check();
      const s = load(sessionId, 'session');
      assert(
        !s.archived &&
          !deletingSessions.has(s.id) &&
          !deletingMachines.has(s.machineId) &&
          !nativeChanges.has(s.id) &&
          !['running', 'connecting', 'approval'].includes(s.status),
        'Дождитесь ответа агента или восстановите чат из архива.',
        409,
      );
      if (!batchId) {
        assert(typeof body?.active === 'boolean' || body?.serviceCardId === null, 'Укажите режим оформления');
        send(publicRecord(updateSession(s.id, (x) => {
          if (typeof body.active === 'boolean') {
            x.serviceDrafting = body.active;
            if (!body.active) {
              delete x.secret.serviceDraftTargets;
              delete x.secret.mcpDraftMentions;
            }
          }
          if (body.serviceCardId === null) x.serviceCardId = null;
        })));
        return true;
      }
      const batch = s.secret.serviceBatches?.find((entry) => entry.id === batchId);
      assert(batch, 'Черновики не найдены', 404);
      const ids = body?.ids;
      assert(
        Array.isArray(ids) && ids.length > 0 && ids.length <= 8 &&
          new Set(ids).size === ids.length,
        'Выберите карточки для сохранения',
      );
      const cards = batch.cards.filter((card) => ids.includes(card.id));
      assert(cards.length === ids.length, 'Черновик карточки не найден', 404);
      if (cards.every((card) => card.result)) {
        send({ results: cards.map((card) => ({ id: card.id, ...card.result })) });
        return true;
      }
      assert(
        !batch.replaced,
        'Агент подготовил более новые черновики. Откройте последний ответ.',
        409,
      );
      const results = services.saveChatDrafts(s.machineId, cards, (receipts) => {
        updateSession(s.id, (x) => {
          const saved = x.secret.serviceBatches.find((entry) => entry.id === batchId);
          for (const { id, ...result } of receipts)
            saved.cards.find((card) => card.id === id).result = result;
          if (saved.cards.every((card) => card.result)) {
            x.serviceDrafting = false;
            delete x.secret.serviceDraftTargets;
            delete x.secret.mcpDraftMentions;
          }
        });
      });
      send({ results });
      return true;
    }
    const sm = path.match(
      /^\/api\/hub\/sessions\/([a-f0-9-]+)(?:\/(message|stop|approval|execution|extensions|modes|fork))?$/,
    );
    if (sm) {
      const id = sm[1];
      const binding = sessionBinding.get(id);
      assert(binding, 'Объект не найден', 404);
      assert(
        !deletingSessions.has(id) && !deletingMachines.has(binding.machineId),
        'Чат удаляется',
        409,
      );
      const reading = !sm[2] && method === 'GET';
      if (reading && query.has('tool')) {
        send({ content: store.history.tool(id, Number(query.get('tool'))) });
        return true;
      }
      const page = reading && (query.has('limit') || query.has('before') || query.has('since'))
        ? store.history.window(id, query) : null;
      if (page && (page.unchanged || page.messagesOnly || query.has('before'))) {
        send({ id, ...page });
        return true;
      }
      const s = load(id, 'session');
      if (!sm[2] && method === 'DELETE') {
        send(await removeObject(removalPlan(store, 'chat', s.id), body));
        return true;
      }
      if (reading) {
        send({
          ...publicRecord(s),
          serviceCardId: inheritedServiceCard(s),
          sshTargets: findMachine(s.machineId)?.transport === 'local'
            ? chatTargets.restore(s).map(({ kind, id, name, unavailable }) => ({ kind, id, name, unavailable }))
            : [],
          cwd:
            s.cwd ||
            (s.projectId ? load(s.projectId, 'workspace').path : undefined),
          ...(page || { messages: store.history.recentMessages(s.id) }),
          changedTurns: (s.secret.fileChanges || []).map((item) => item.id),
          serviceBatches: s.secret.serviceBatches || [],
          serviceCustomizations: s.secret.serviceCustomizations || [],
          usage: s.secret.usage || null,
          errorMessage: s.secret.errorMessage || null,
          approvals: s.secret.approvals,
          agentExtensions: s.secret.agentExtensions?.scope === extensionScope(s)
            ? s.secret.agentExtensions.extensions : null,
        });
        return true;
      }
      if (sm[2] === 'fork' && method === 'POST') {
        assert(canUpdateSession(s.id) && !s.archived && !s.nativeHandoffPending &&
          !modelChanges.has(s.id) && !nativeChanges.has(s.id) &&
          !['running', 'connecting', 'approval'].includes(s.status),
        'Дождитесь завершения хода и откройте активный чат', 409);
        const index = s.secret.messages.findIndex((message) =>
          message.id === body.messageId && message.role === 'user');
        assert(index !== -1, 'Сообщение для редактирования не найдено', 404);
        if (s.accountId) accounts.connected(s.accountId, s.provider);
        const messages = forkHistory(s.secret.messages.slice(0, index));
        const id = randomUUID();
        const at = now();
        const editedTitle = s.secret.messages[index].content.trim().split('\n')[0]
          || s.secret.messages[index].attachments?.[0]?.name || s.title;
        const fork = {
          id, recordType: 'session', projectId: s.projectId, machineId: s.machineId,
          cwd: s.cwd, provider: s.provider, model: s.model, reasoning: s.reasoning,
          accountId: s.accountId || null, ...(s.accountId ? { profileId: id } : {}),
          nativeModelProvider: s.nativeModelProvider, mode: s.mode,
          serviceId: s.serviceId, sshTarget: s.sshTarget,
          harnessEnabled: s.harnessEnabled, title: `↳ ${editedTitle.slice(0, 66)}`,
          customTitle: true, status: 'idle', archived: false, createdAt: at, updatedAt: at,
          secret: {
            messages, approvals: [],
            ...(messages.length ? { forkContext: messages.map(({ role, content }) => ({ role, content })) } : {}),
          },
        };
        save(fork);
        send(publicRecord(fork), 201);
        return true;
      }
      if (sm[2] === 'extensions' && method === 'POST') {
        const checking = extensionChecks.get(s.id);
        if (checking) {
          await checking;
          const current = load(s.id, 'session');
          send(current.secret.agentExtensions?.scope === extensionScope(current)
            ? current.secret.agentExtensions.extensions : null);
          return true;
        }
        assert(!s.archived && !s.nativeHandoffPending && !nativeChanges.has(s.id) &&
          !modelChanges.has(s.id) && !['running', 'connecting', 'approval'].includes(s.status),
          'Расширения можно обновить, когда чат свободен и подключён к MayPlane.', 409);
        const target = machine(s.machineId);
        modelChanges.add(s.id);
        const check = Promise.withResolvers();
        extensionChecks.set(s.id, check.promise);
        let runtime, extensions;
        const existing = runtimes.get(s.id);
        try {
          runtime = await runtimeFor(target, s.provider, s);
          await runtime.ready;
          if (runtime.provider === 'codex')
            saveExtensions(runtime, await discoverCodexExtensions(runtime));
          else {
            await waitForAcpCommands(runtime);
            if (!runtime.commands) saveExtensions(runtime, { commands: null });
          }
          extensions = load(s.id, 'session').secret.agentExtensions?.extensions ?? null;
        } finally {
          try {
            await releaseSessionProbe(runtime, s, existing);
          } finally {
            modelChanges.delete(s.id);
            extensionChecks.delete(s.id);
            check.resolve();
          }
        }
        send(extensions);
        return true;
      }
      if (sm[2] === 'modes' && method === 'POST') {
        assert(!s.archived && !s.nativeHandoffPending && !nativeChanges.has(s.id) &&
          !modelChanges.has(s.id) && !['running', 'connecting', 'approval'].includes(s.status) &&
          !agentMaintenance(s.machineId, s.provider),
        'Режим агента можно изменить, когда чат свободен и подключён к MayPlane.', 409);
        const { modeId } = body;
        assert(modeId == null || (typeof modeId === 'string' && modeId.length <= 160),
          'Выберите режим агента');
        modelChanges.add(s.id);
        const existing = runtimes.get(s.id);
        let runtime, modes;
        try {
          runtime = await runtimeFor(machine(s.machineId), s.provider, s);
          await runtime.ready;
          modes = await availableAgentModes(runtime, s.agentMode);
          if (modeId !== undefined) {
            if (modeId === null) {
              assert(!modes.options.some(({ id }) => id === s.agentMode),
                'Выберите доступный режим агента');
            } else {
              const choice = modes.options.find(({ id }) => id === modeId);
              assert(choice, 'Этот режим больше недоступен. Обновите список режимов.', 409);
              assert(!choice.dangerous || body.confirmBypass === true,
                'Подтвердите режим обхода разрешений');
              if (s.provider !== 'codex') await setAcpMode(runtime, modeId);
            }
            assert(canUpdateSession(s.id) && !runtime.rpc.dead, 'Связь с агентом прервана', 409);
            updateSession(s.id, (current) => {
              if (modeId === null) delete current.agentMode;
              else current.agentMode = modeId;
            });
            modes = await availableAgentModes(runtime, modeId);
          }
        } finally {
          try {
            await releaseSessionProbe(runtime, s, existing);
          } finally {
            modelChanges.delete(s.id);
          }
        }
        send(modes);
        return true;
      }
      if (sm[2] === 'execution' && method === 'PATCH') {
        assert(!delegated, 'Только владелец может изменить режим выполнения.', 403);
        // A delayed confirmation must never become the persistent setting of
        // an ordinary chat or apply to a later message in this chat.
        if (Object.hasOwn(body, 'mcpTurnId') ||
            (activeMcpTurn(s) && Object.hasOwn(body, 'autoApprove'))) {
          assert(activeMcpTurn(s) && !s.archived &&
            s.mcpTurnId && body.mcpTurnId === s.mcpTurnId,
            'Ход MCP изменился. Обновите чат.', 409);
          assert(typeof body.autoApprove === 'boolean' && !Object.hasOwn(body, 'harnessEnabled'),
            'Укажите режим подтверждения для текущего хода.');
          if (body.autoApprove) {
            assert(body.confirmAutoApprove === true, 'Подтвердите включение автоаппрува');
            checkTurnAccess(s);
          }
          send(publicRecord(updateSession(s.id, (session) => {
            session.mcpAutoApprove = body.autoApprove;
          })));
          return true;
        }
        const changes = {};
        for (const key of ['harnessEnabled', 'autoApprove']) {
          if (!Object.hasOwn(body, key)) continue;
          assert(
            typeof body[key] === 'boolean',
            'Укажите состояние переключателя',
          );
          if (body[key] !== (s[key] === true)) changes[key] = body[key];
        }
        const keys = Object.keys(changes);
        assert(
          Object.hasOwn(body, 'harnessEnabled') || Object.hasOwn(body, 'autoApprove'),
          'Выберите режим выполнения',
        );
        if (!keys.length) {
          send(publicRecord(s));
          return true;
        }
        assert(!s.archived, 'Восстановите чат из архива', 409);
        const onlyRevoking = keys.length === 1 && changes.autoApprove === false;
        if (!onlyRevoking)
          assert(
            !nativeChanges.has(s.id) &&
              (changes.harnessEnabled === undefined ||
                (!modelChanges.has(s.id) && !['running', 'connecting', 'approval'].includes(s.status))),
            'Дождитесь завершения хода или остановите чат',
            409,
          );
        if (changes.autoApprove === true)
          assert(
            body.confirmAutoApprove === true,
            'Подтвердите включение автоаппрува',
          );
        send(publicRecord(updateSession(s.id, (session) => {
          Object.assign(session, changes);
        })));
        return true;
      }
      if (!sm[2] && method === 'PATCH') {
        assert(
          !nativeChanges.has(s.id),
          'Дождитесь синхронизации диалога',
          409,
        );
        const accountChanged =
          Object.hasOwn(body, 'accountId') &&
          (body.accountId || null) !== (s.accountId || null);
        assert(!modelChanges.has(s.id), 'Дождитесь сохранения модели', 409);
        if (body.title !== undefined)
          assert(
            typeof body.title === 'string' &&
              body.title.trim() &&
              body.title.length <= 100,
            'Название: от 1 до 100 символов',
          );
        assert(
          !['running', 'connecting', 'approval'].includes(s.status),
          'Сначала остановите диалог',
          409,
        );
        if (Object.hasOwn(body, 'accountId')) {
          const accountId = body.accountId || null;
          if (accountId) accounts.connected(accountId, s.provider);
          assert(
            !s.profileId || accountId,
            'Для этого чата выберите сохранённый аккаунт. Аккаунт машины доступен в новом чате.',
            409,
          );
          if (accountId && !s.profileId) {
            assert(
              !s.secret.historyHints?.hasAgent,
              'Этот чат использует прежний профиль машины. Создайте новый чат с выбранным аккаунтом; история этого чата сохранится.',
              409,
            );
            s.profileId = s.id;
            s.nativeId = null;
            s.nativeSource = false;
            delete s.nativeHandoffPending;
          }
          s.accountId = accountId;
          s.model = '';
          s.reasoning = '';
          s.authError = null;
          s.secret.errorMessage = null;
        }
        if (
          Object.hasOwn(body, 'model') ||
          Object.hasOwn(body, 'reasoning') ||
          accountChanged
        ) {
          assert(!modelChanges.has(s.id), 'Настройки модели уже меняются', 409);
          assert(
            !Object.hasOwn(body, 'projectId'),
            'Сначала перенесите чат, затем выберите модель',
          );
          modelChanges.add(s.id);
          try {
            let model = body.model ?? s.model ?? '';
            const reasoning =
              body.reasoning ?? (model === s.model ? s.reasoning || '' : '');
            const catalog =
              model || reasoning || (accountChanged && s.accountId)
                ? await modelCatalog.get(
                    machine(s.machineId),
                    s.provider,
                    s.cwd ||
                      (s.projectId
                        ? load(s.projectId, 'workspace').path
                        : await resolveHome(machine(s.machineId))),
                    { model, accountId: s.accountId || null },
                  )
                : { models: [] };
            if (!model && accountChanged && s.accountId)
              model = catalog.defaultModelId || '';
            validateSelection(catalog, model, reasoning);
            assert(
              load(s.id, 'session').updatedAt === s.updatedAt &&
                !['running', 'connecting', 'approval'].includes(
                  load(s.id, 'session').status,
                ),
              'Диалог изменился. Повторите выбор модели.',
              409,
            );
            s.model = model;
            s.reasoning = reasoning;
          } finally {
            modelChanges.delete(s.id);
          }
        }
        if (body.title) {
          s.title = body.title.trim();
          s.customTitle = true;
        }
        if (Object.hasOwn(body, 'projectId')) {
          const target = body.projectId
            ? load(body.projectId, 'workspace')
            : null;
          assert(
            !target || target.machineId === s.machineId,
            'Диалог можно перенести только в проект на той же машине',
            409,
          );
          const oldCwd =
            s.cwd ||
            (s.projectId
              ? load(s.projectId, 'workspace').path
              : await resolveHome(machine(s.machineId)));
          s.projectId = target?.id || null;
          assert(
            !s.nativeSource || !target || target.path === oldCwd,
            'Диалог машины продолжает работу в исходной папке. Выберите проект с той же папкой.',
            409,
          );
          s.cwd = target?.path || oldCwd;
          if (s.cwd !== oldCwd && s.secret.historyHints?.hasMessages)
            store.history.edit(s, {
              id: randomUUID(),
              role: 'system',
              content: `Рабочая папка диалога изменена: ${s.cwd}`,
              createdAt: now(),
            });
        }
        if (body.clearSshTargets === true) s.secret.sshTargets = [];
        if (typeof body.archived === 'boolean') s.archived = body.archived;
        // Preserve settings saved through /execution while an edit was awaiting a probe.
        const latest = load(s.id, 'session');
        for (const key of ['harnessEnabled', 'autoApprove']) {
          if (Object.hasOwn(latest, key)) s[key] = latest[key];
        }
        runtimes.get(s.id)?.rpc?.close();
        save(s);
        send(publicRecord(s));
        return true;
      }
      if (method === 'POST' && sm[2] === 'message') {
        const checking = extensionChecks.get(s.id);
        if (checking) {
          await checking;
          assert(canUpdateSession(s.id), 'Чат удаляется', 409);
          Object.assign(s, load(s.id, 'session'));
        }
        const files = attachments;
        assert(
          typeof body?.message === 'string' &&
            (body.message.trim() || files.length) &&
            body.message.length <= 32000,
          'Введите сообщение до 32 000 символов или прикрепите файл.',
        );
        assert(
          !nativeChanges.has(s.id),
          'Дождитесь синхронизации истории',
          409,
        );
        if (s.nativeSource) {
          if (s.nativeHandoffPending) {
            assert(
              body.confirmNativeHandoff === true,
              'Завершите текущий ход на машине и подтвердите продолжение',
              409,
            );
            assert(
              body.nativeMode === undefined ||
                (s.provider === 'codex' &&
                  nativeAccessModes.includes(body.nativeMode)),
              'Некорректный режим доступа',
            );
          }
          await syncNative(s);
          Object.assign(s, load(s.id, 'session'));
          if (s.nativeHandoffPending && body.nativeMode) s.mode = body.nativeMode;
        }
        assert(!modelChanges.has(s.id), 'Дождитесь сохранения модели', 409);
        assert(!s.archived, 'Восстановите диалог из архива', 409);
        const sessionMachine = machine(s.machineId);
        assert(!agentMaintenance(s.machineId, s.provider),
          'Дождитесь окончания установки или обновления агента на этой машине', 409);
        assert(
          !['running', 'connecting', 'approval'].includes(s.status),
          'Дождитесь ответа или остановите выполнение',
          409,
        );
        // Only the in-process MCP adapter can supply this context. Never infer
        // SSH targets, service fields or arbitrary commands from external text.
        const serviceRequest = serviceChatRequest(body.message);
        if (delegated) {
          delegated.check();
          delegated = { targets: [s.machineId], ...delegated };
          assert(
            s.mcpConnectionId === delegated.id && s.mcpGrantId === delegated.grantId &&
            !s.nativeSource && !s.autoApprove &&
            body.serviceFields === undefined && body.customizeServiceId === undefined &&
            !(serviceRequest || body.message.trim()).startsWith('/') &&
            (s.agentMode === undefined || mcpAgentModes(s.provider).includes(s.agentMode)),
            'Для этой задачи нужен отдельный обычный чат без автоподтверждения.', 403,
          );
        }
        const command = serviceRequest ? serviceChatCommand : undefined;
        const message = serviceRequest || body.message.trim();
        const compact = !command && s.provider === 'codex' && /^\/compact(?:\s|$)/u.test(message);
        if (compact)
          assert(message === '/compact' && !files.length && !body.customizeServiceId,
            'Команда /compact запускается без аргументов и вложений.');
        if (body.serviceFields !== undefined)
          assert(message && (!message.startsWith('/') || command),
            'Чтобы передать поля, отправьте текстовый запрос вместо команды агента.');
        let agentCommand;
        const { targets, mentions: rawMentions, defaultTargets, selection, instructions } = chatTargets.prepare(
          body.message,
          body.mentions,
          s,
          sessionMachine.transport === 'local',
          !delegated,
        );
        if (delegated) {
          assert(rawMentions.every(({ machineId }) => delegated.targets.includes(machineId)),
            'Цель упоминания изменилась.', 409);
        }
        // MCP uses the same batch proposal for one card and for many. Never
        // infer a service from @text or load an owner's customization context.
        const referencedCards = rawMentions.filter(({ kind }) => kind === 'service');
        const selectedCard = delegated && referencedCards.length === 1 ? referencedCards[0].id : undefined;
        const inheritedCardId = delegated ? null : inheritedServiceCard(s);
        const cardIds = !delegated && (serviceRequest || !message.startsWith('/'))
          ? mentionedServiceCards(body.message, rawMentions,
              body.message.includes('@') && !rawMentions.some(({ kind }) => kind === 'service') ? services.list() : [])
          : [];
        const multiCard = cardIds.length > 1;
        const cardId = multiCard ? null : cardIds[0] || body.customizeServiceId || inheritedCardId;
        let cardTarget = null;
        if (cardId) {
          try {
            cardTarget = customizationTarget(cardId);
          } catch (error) {
            if (cardIds.length || body.customizeServiceId || error.status !== 404) throw error;
          }
        }
        const customization = !serviceRequest && !message.startsWith('/') &&
          (!s.serviceDrafting || body.customizeServiceId || cardIds.length === 1) ? cardTarget : null;
        // The chat stores the trimmed message, with an attached slash command removed.
        const messageOffset = body.message.trimEnd().length - message.length;
        const mentions = rawMentions.map(({ start, end, ...mention }) => ({
          ...mention, start: start - messageOffset, end: end - messageOffset,
        }));
        if (s.accountId) accounts.connected(s.accountId, s.provider);
        const userMessageId = randomUUID();
        updateSession(s.id, (x) => {
          if (x.nativeHandoffPending) {
            x.mode = s.mode;
            delete x.nativeHandoffPending;
          }
          if (x.mcpConnectionId) {
            x.mcpTurn = !!delegated;
            x.mcpContextIds = [...new Set([
              ...(x.mcpContextIds || []), s.machineId,
              ...[...rawMentions, ...defaultTargets].map(({ machineId }) => machineId).filter(Boolean),
              ...(cardTarget ? [cardTarget.selected.id] : []),
            ])];
            delete x.secret.mcpDraftTurnId;
            delete x.secret.mcpDraftMentions;
            if (delegated?.turn) {
              x.mcpTurnId = userMessageId;
              x.mcpAutoApprove = delegated.turn.autoApprove;
              x.secret.mcpDraftTurnId = userMessageId;
              if (serviceRequest || s.serviceDrafting)
                x.secret.mcpDraftMentions = rawMentions.map(({ kind, id }) => ({ kind, id }));
              // Never turn external references into implicit SSH authority for
              // the next message typed by the owner.
              x.secret.sshTargets = [];
              x.serviceCardId = null;
            }
            // Report the approved turn, never later edits by the owner.
            if (delegated) x.mcpSelection = {
              accountId: x.accountId || 'native', model: x.model || null,
              reasoning: x.reasoning || null, agentMode: x.agentMode || null, mode: x.mode,
            };
            else delete x.mcpSelection;
          }
          x.status = 'connecting';
          x.authError = null;
          x.secret.errorMessage = null;
          if (serviceRequest || multiCard) x.serviceDrafting = true;
          else if (customization) {
            x.serviceDrafting = false;
            delete x.secret.serviceDraftTargets;
          }
          if (multiCard || cardTarget) x.serviceCardId = cardTarget?.service.id ?? null;
          if (
            !x.customTitle &&
            !x.secret.historyHints?.hasUser
          )
            x.title = (message || files[0]?.name || 'Диалог').slice(0, 70);
        });
        if (delegated?.turn) {
          mcpTurns.set(s.id, { ...delegated.turn, id: userMessageId });
          const verify = delegated.check;
          delegated = { ...delegated, check() {
            assert(mcpTurns.get(s.id)?.id === userMessageId, 'Ход MCP завершён или доступ отозван.', 409);
            verify();
          } };
        }
        const transfer = files.length ? new AbortController() : null;
        if (transfer) pendingFiles.set(s.id, transfer);
        const existingRuntime = runtimes.get(s.id);
        let connectingRuntime, staged, sharedFields, collaborationMode;
        try {
          connectingRuntime = await runtimeFor(
            sessionMachine,
            s.provider,
            s,
            delegated?.check,
          );
          const ready = await connectingRuntime.ready;
          if (load(s.id, 'session').status !== 'connecting') {
            await releaseRuntime(ready).catch(() => {});
            throw Object.assign(
              new Error('Отправка отменена. Черновик можно отправить снова.'),
              { status: 409 },
            );
          }
          if (s.agentMode && !compact) {
            if (s.provider === 'codex') {
              if (!s.model && !ready.codexModel)
                ready.codexModel = (await codexModels(ready.rpc)).defaultModelId;
              collaborationMode = await codexCollaborationMode(ready, s);
            } else await setAcpMode(ready, s.agentMode);
            assert(canUpdateSession(s.id) && !ready.rpc.dead && load(s.id, 'session').status === 'connecting',
              'Связь с агентом прервана. Черновик можно отправить снова.', 409);
          }
          if (!command && message.startsWith('/')) {
            if (s.provider !== 'codex') await waitForAcpCommands(ready);
            agentCommand = await resolveAgentCommand(ready, message);
            assert(canUpdateSession(s.id) && !ready.rpc.dead && load(s.id, 'session').status === 'connecting',
              'Связь с агентом прервана. Черновик можно отправить снова.', 409);
          }
          if (transfer) {
            const signal = AbortSignal.any([transfer.signal, AbortSignal.timeout(45000)]);
            try {
              staged = await stageChatFiles(sessionMachine, files, connectors, signal);
            } catch (error) {
              if (error.status) throw error;
              assert(false, 'Не удалось передать вложения на машину агента.', 502);
            }
            transfer.signal.throwIfAborted();
            assert(canUpdateSession(s.id) && !ready.rpc.dead && load(s.id, 'session').status === 'connecting',
              'Связь с агентом прервана. Черновик можно отправить снова.', 409);
          }
          if (body.serviceFields !== undefined)
            sharedFields = services.readInputFieldSelection(body.serviceFields);
          delegated?.check();
          if (delegated) checkDelegatedRuntime(ready, s);
          const metadata = {
            ...(command ? { command } : {}),
            ...(mentions.length ? { mentions: visibleChatMentions(mentions) } : {}),
            ...(staged ? { attachments: files.map(chatFileMetadata) } : {}),
            ...(sharedFields ? { serviceFieldLabels: sharedFields.fields.map(({ label }) => label) } : {}),
          };
          if (staged) {
            store.db.exec('BEGIN IMMEDIATE');
            try {
              for (const file of files) store.saveChatAttachment(s.id, file);
              addMessage(s.id, 'user', message, userMessageId, false, metadata);
              store.db.exec('COMMIT');
            } catch (error) {
              store.db.exec('ROLLBACK');
              throw error;
            }
            const previous = stagedFiles.get(s.id) || new Map();
            previous.set(userMessageId, staged.release);
            stagedFiles.set(s.id, previous);
          } else {
            addMessage(s.id, 'user', message, userMessageId, false, metadata);
          }
        } catch (error) {
          if (staged) void staged.release().catch(() => {});
          if (delegated && connectingRuntime)
            await releaseSessionProbe(connectingRuntime, s, existingRuntime).catch(() => {});
          if (connectingRuntime?.cancelled || transfer?.signal.aborted)
            throw Object.assign(
              new Error('Отправка отменена. Черновик можно отправить снова.'),
              { status: 409 },
            );
          if (canUpdateSession(s.id))
            updateSession(s.id, (x) => {
              x.status = 'error';
              x.authError = error.status === 403 ? error.message : null;
              x.secret.errorMessage = error.message?.slice(0, 2000);
            });
          throw error;
        } finally {
          if (transfer && pendingFiles.get(s.id) === transfer) pendingFiles.delete(s.id);
        }
        // Accept promptly; native agent events update the durable session asynchronously.
        void (async () => {
          let runningRuntime, messageId;
          try {
            const r = await (
              await runtimeFor(machine(s.machineId), s.provider, s, delegated?.check)
            ).ready;
            if (load(s.id, 'session').status !== 'connecting') return;
            updateSession(s.id, (x) => {
              x.status = 'running';
              if (selection && !delegated) x.secret.sshTargets = selection;
            });
            runningRuntime = r;
            r.cancelled = false;
            r.turnId = null;
            messageId = randomUUID();
            r.messageId = messageId;
            const changeTurn = {
              id: userMessageId,
              at: now(),
              cwd: r.cwd,
              machineId: sessionMachine.id,
              pending: new Map(),
              replyMessages: new Set(),
            };
            r.changeTurn = changeTurn;
            trackWorkspaceTurn(changeTurn, sessionMachine.platform);
            if (!changeTurn.sharedWorkspace)
              changeTurn.baseline = await inspect(sessionMachine, 'snapshot', { root: r.cwd }).catch(() => null);
            if (r.cancelled || r.rpc.dead || r.changeTurn !== changeTurn || !canUpdateSession(s.id)) {
              workspaceTurns.delete(changeTurn);
              return;
            }
            r.autoApproved = 0;
            r.subagentReplies = new Set();
            const acpCommand = agentCommand && s.provider !== 'codex';
            const drafting = !customization && !agentCommand && !compact &&
              (!!serviceRequest || multiCard || !!s.serviceDrafting);
            const scoped = acpCommand ? null : customization;
            const passive = !drafting && !scoped && !agentCommand && !compact &&
              (rawMentions.length > 0 || defaultTargets.some(({ machineId }) => machineId));
            const serviceTurn = drafting || scoped || passive ? {
              messages: new Set(),
              customization: scoped || null,
              delegated,
            } : null;
            r.serviceTurn = serviceTurn;
            let guide = '';
            if (serviceTurn) {
              if (delegated || sessionMachine.transport === 'local') {
                delegated?.check();
                const selected = delegated
                  ? rawMentions.length
                    ? rawMentions.map(({ machineId, kind, id }) => ({
                        machineId, ...(kind === 'project' ? { projectId: id } : {}),
                      }))
                    : [{ machineId: s.machineId }]
                  : serviceConversationTargets(
                      message, s, store.list('servers').filter(({ id }) => !deletingMachines.has(id)),
                      rawMentions, defaultTargets, cardTarget?.selected.id,
                    );
                if (!delegated && (drafting || s.mcpConnectionId)) updateSession(s.id, (x) => {
                  if (drafting) x.secret.serviceDraftTargets = selected;
                  if (s.mcpConnectionId)
                    x.mcpContextIds = [...new Set([...(x.mcpContextIds || []), ...selected.map(({ machineId }) => machineId)])];
                });
                const inventory = new AbortController();
                serviceTurn.inventory = inventory;
                serviceTurn.panelTargets = await inspectConversationTargets(
                  selected, sessionMachine, findMachine, drafting ? services.discover : null, inventory.signal,
                );
                delete serviceTurn.inventory;
                if (r.cancelled || r.rpc.dead || r.serviceTurn !== serviceTurn || !canUpdateSession(s.id)) return;
              } else {
                serviceTurn.sessionTarget = {
                  machineId: sessionMachine.id,
                  manualOnly: sessionMachine.transport === 'connector',
                };
              }
              const projects = records('workspace').filter(
                ({ machineId }) => !delegated || serviceTurn.panelTargets.has(machineId),
              );
              if (delegated) serviceTurn.projectMachines = new Map(projects.map(({ id, machineId }) => [id, machineId]));
              const registry = services.list().filter((service) => delegated
                ? serviceTurn.panelTargets.has(service.machineId)
                : service.id === cardTarget?.service.id || service.machineId === sessionMachine.id || serviceTurn.panelTargets?.has(service.machineId));
              serviceTurn.registry = new Map(registry.map((service) => [service.id, service]));
              if (!scoped) guide = serviceConversationGuide(
                message, s, sessionMachine,
                s.projectId ? load(s.projectId, 'workspace') : null,
                delegated ? registry.map((entry) => serviceTurn.projectMachines.get(entry.projectId) === entry.machineId
                  ? entry : { ...entry, projectId: undefined }) : registry,
                serviceTurn.panelTargets,
                projects,
                selectedCard || cardTarget?.service.id,
              );
            }
            const task = acpCommand ? agentCommand.text
              : scoped ? customizeServiceInput(
                  agentCommand?.text ?? message, scoped.service, scoped.selected, s,
                  services.inputFieldDefinitions(scoped.service.id),
                  records('workspace').filter(({ machineId }) => machineId === scoped.selected.id),
                )
              : drafting ? serviceChatInput(guide, message, command)
              : agentCommand?.text ?? message;
            const hasSshTools = r.sshMcpSupported && targets.size > 0;
            const sshUnavailable = targets.size > 0 && !hasSshTools;
            const agentContext = (items) => sshUnavailable
              ? items.map(({ target: _target, ...item }) => item)
              : items;
            const targetInstructions = sshUnavailable
              ? 'Эта версия агента не поддерживает SSH-инструменты MayPlane. Можно подготовить карточку для указанной машины: панель проверит её источники отдельно. Для выполнения команд через SSH нужна поддержка MCP по HTTP.'
              : instructions;
            const input = !acpCommand && (mentions.length || defaultTargets.length)
              ? chatTargetsInput({
                  mentions: agentContext(mentions),
                  defaultTargets: agentContext(defaultTargets),
                  instructions: passive ? targetInstructions + '\n\n' + guide : targetInstructions,
                }, task)
              : task;
            r.harnessTurn = s.harnessEnabled === true && !acpCommand && !compact
              ? beginHarnessTurn(s, r.cwd, input)
              : null;
            const text = r.harnessTurn?.input ?? input;
            const inherited = !acpCommand && !compact ? s.secret.forkContext : null;
            const withHistory = inherited ? forkPrompt(inherited, text) : text;
            const agentInput = sharedFields ? serviceFieldContext(withHistory, userMessageId, sharedFields) : withHistory;
            const prompt = chatPromptWithFiles(agentInput, userMessageId, files, staged?.paths, s.provider, r.supportsImages, !!acpCommand);
            if (agentCommand?.skill) prompt.push(agentCommand.skill);
            if (delegated) {
              delegated.check();
              checkDelegatedRuntime(r, s);
            }
            if (hasSshTools) {
              r.sshTurn = { targets, controller: new AbortController(), approvals: new Map(), calls: 0 };
              if (delegated) r.sshTurn.check = (tool) => {
                delegated.check();
                const rules = delegated.rules;
                // SSH writes still require the broker's exact owner decision.
                // Log reads have no such prompt, so require explicit auto-read.
                assert((tool !== 'server_exec' || rules.machines === 'ask') &&
                  (tool !== 'service_control' || ['ask', 'auto'].includes(rules.services)) &&
                  (tool !== 'service_logs' || rules.logs === 'auto'),
                  'Для этого действия используйте отдельный запрос MCP с разрешения владельца.', 403);
              };
            }
            scheduleTurnTimeout(r);
            if (compact) {
              await r.rpc.request('thread/compact/start', { threadId: r.nativeId });
            } else if (s.provider === 'codex') {
              const result = await r.rpc.request('turn/start', {
                threadId: r.nativeId,
                input: prompt,
                ...(s.model ? { model: s.model } : {}),
                effort: s.reasoning || r.defaultReasoning || null,
                ...(collaborationMode ? { collaborationMode } : {}),
              });
              if (inherited && !r.cancelled && canUpdateSession(s.id))
                updateSession(s.id, (x) => { delete x.secret.forkContext; });
              if (
                r.messageId === messageId &&
                r.turnTimer && r.changeTurn === changeTurn &&
                (!serviceTurn || r.serviceTurn === serviceTurn)
              ) {
                r.turnId = result.turn?.id;
                if (serviceTurn) serviceTurn.id = r.turnId;
              }
            } else {
              const result = await r.rpc.request(
                'session/prompt',
                {
                  sessionId: r.nativeId,
                  prompt,
                },
                null,
              );
              if (r.messageId !== messageId) return;
              const recording = startTurnCompletion(r);
              if (recording) await recording;
              if (result.stopReason === 'end_turn') await checkConversationSources(r, serviceTurn);
              r.finishingTurn = false;
              if (r.changeTurn === changeTurn) r.changeTurn = null;
              if (r.accountId) await releaseRuntime(r);
              if (
                canUpdateSession(s.id) &&
                !r.cancelled &&
                r.messageId === messageId
              )
                updateSession(s.id, (x) => {
                  if (inherited && result.stopReason !== 'cancelled')
                    delete x.secret.forkContext;
                  closeHarnessTurn(
                    r,
                    x,
                    result.stopReason === 'end_turn' && x.status !== 'interrupted',
                  );
                  finishServiceTurn(
                    r,
                    x,
                    serviceTurn,
                    result.stopReason === 'end_turn',
                    result.stopReason === 'max_tokens'
                      ? 'Агент остановился на лимите ответа. Продолжите оформление следующим сообщением.'
                      : result.stopReason !== 'cancelled'
                        ? 'Агент не завершил оформление. Продолжите в этом чате.'
                        : undefined,
                  );
                  if (x.status !== 'interrupted')
                    x.status =
                      result.stopReason === 'cancelled'
                        ? 'interrupted'
                        : 'idle';
                  if (x.status === 'idle') markCompletedReply(x, changeTurn);
                  x.secret.approvals = [];
                });
            }
          } catch (error) {
            if (
              closed ||
              deletingSessions.has(s.id) ||
              !store.get('settings', s.id)
            )
              return;
            if (runningRuntime && runningRuntime.messageId !== messageId)
              return;
            const failed = runningRuntime || runtimes.get(s.id);
            clearTurnTimer(failed);
            if (failed) failed.serviceTurn = null;
            if (failed?.accountId) await releaseRuntime(failed).catch(() => {});
            const recording = recordWorkspaceChanges(failed);
            if (recording) await recording;
            if (failed) failed.changeTurn = null;
            if (runningRuntime?.cancelled || !canUpdateSession(s.id)) return;
            const stopped = load(s.id, 'session').status === 'interrupted';
            if (!stopped) {
              updateSession(s.id, (x) => {
                closeHarnessTurn(failed, x);
                x.status = 'error';
                if (authorizationError(error.message)) x.authError = signInHelp;
                x.secret.approvals = [];
              });
              addMessage(
                s.id,
                'system',
                authorizationError(error.message) ? signInHelp : sharedFields ? redact(
                  error.message,
                  sharedFields.fields.map(({ value }) => value),
                ) : error.message,
              );
            }
          }
        })();
        send({ accepted: true }, 202);
        return true;
      }
      if (method === 'POST' && sm[2] === 'stop') {
        // The MCP grant or the active turn can change during route dispatch.
        delegated?.check();
        pendingFiles.get(s.id)?.abort();
        const r = runtimes.get(s.id);
        const closeAfterStop = r?.serviceTurn || r?.harnessTurn || r?.sshTurn ||
          r?.autoApproved > 0 || s.autoApprove === true || s.mcpTurn;
        if (r) {
          r.cancelled = true;
          r.serviceTurn?.inventory?.abort();
          r.serviceTurn = null;
          clearTurnTimer(r);
        }
        if (r?.rpc) {
          try {
            if (s.provider === 'codex' && r.turnId)
              await r.rpc.request('turn/interrupt', {
                threadId: r.nativeId,
                turnId: r.turnId,
              });
            else if (s.provider !== 'codex')
              r.rpc.notify('session/cancel', { sessionId: r.nativeId });
            else r.rpc.close();
          } catch {
            r.rpc.close();
          }
        }
        if (closeAfterStop && r?.rpc && !r.rpc.dead)
          await releaseRuntime(r).catch(() => {});
        const recording = recordWorkspaceChanges(r);
        if (recording) await recording;
        if (r) r.changeTurn = null;
        updateSession(s.id, (x) => {
          closeHarnessTurn(r, x);
          x.status = 'interrupted';
          x.secret.approvals = [];
        });
        send({ ok: true });
        return true;
      }
      if (method === 'POST' && sm[2] === 'approval') {
        const a = s.secret.approvals.find((a) =>
          a.id === body.id && (body.version === undefined || a.version === body.version));
        assert(a, 'Запрос уже закрыт', 409);
        const r = runtimes.get(s.id);
        assert(r?.rpc && !r.rpc.dead, 'Связь с агентом потеряна', 409);
        if (a.kind === 'ssh') {
          const pending = r.sshTurn?.approvals.get(a.id);
          assert(
            pending && !pending.signal.aborted && !pending.answered,
            'Запрос уже закрыт',
            409,
          );
          assert(['accept', 'decline'].includes(body.decision), 'Некорректное решение');
          pending.answered = true;
          noteTurnActivity(r);
          pending.resolve(body.decision === 'accept');
          send({ ok: true });
          return true;
        }
        let response;
        if (a.kind === 'authorization') {
          assert(['accept', 'decline', 'cancel'].includes(body.decision), 'Некорректное решение');
          response = { action: body.decision };
        } else if (a.kind === 'input') {
          const answers = {};
          for (const q of a.params.questions || []) {
            const answer = body.answers?.[q.id];
            assert(
              typeof answer === 'string' && answer.length <= 8000,
              'Ответьте на вопросы агента',
            );
            answers[q.id] = { answers: [answer] };
          }
          response = { answers };
        } else {
          response = permissionResponse(a.method, a.params, body.decision);
          assert(response, 'Выберите доступный вариант подтверждения');
          if (a.choices?.some(({ value, persistent }) => persistent && value === body.decision))
            assert(body.confirmPersistent === true && body.version === a.version,
              'Подтвердите постоянное правило для этого запроса');
        }
        updateSession(s.id, (x) => {
          x.secret.approvals = x.secret.approvals.filter((y) => y.id !== a.id);
          x.status = x.secret.approvals.length ? 'approval' : 'running';
        });
        noteTurnActivity(r);
        r.rpc.respond(a.rpcId, response);
        send({ ok: true });
        return true;
      }
    }
    if (path === '/api/hub/machines/order' && method === 'PATCH') {
      const current = store.orderedServers().map(({ id }) => id);
      assert(Array.isArray(body.previousIds) &&
        JSON.stringify(body.previousIds) === JSON.stringify(current),
      'Список серверов изменился. Обновите порядок и повторите.', 409);
      const requested = new Set(Array.isArray(body.ids) ? body.ids : []);
      assert(Array.isArray(body.ids) && body.ids.length === current.length &&
        requested.size === current.length && current.every((id) => requested.has(id)),
      'Укажите порядок всех серверов');
      store.save('settings', { id: 'machine-order', ids: body.ids }, {});
      store.events.emit('change', 'state');
      send({ ok: true });
      return true;
    }
    const mm = path.match(
      /^\/api\/hub\/machines\/([a-f0-9-]+)\/(metrics|credentials|revoke|metadata)$/,
    );
    if (mm) {
      const m = machine(mm[1]);
      if (mm[2] === 'metadata' && method === 'PATCH') {
        if (body.name !== undefined) m.name = serverName(body.name);
        if (body.notes !== undefined) m.notes = serverNotes(body.notes);
        saveMachine(m);
        send(publicRecord(m));
        return true;
      }
      if (mm[2] === 'metrics' && method === 'POST') {
        send(await sample(m.id));
        return true;
      }
      if (mm[2] === 'credentials' && method === 'POST') {
        assert(body.reveal === true, 'Подтвердите показ пароля');
        assert(
          m.secret?.password,
          'Для этой машины используется ключ или коннектор',
          404,
        );
        send({ password: m.secret.password });
        return true;
      }
      if (mm[2] === 'revoke' && method === 'POST') {
        assert(
          m.transport === 'connector',
          'Отзыв доступен только для коннектора',
        );
        m.secret.connectorToken = randomUUID();
        m.status = 'offline';
        saveMachine(m);
        connectors.revoke(m.id);
        send({ ok: true });
        return true;
      }
    }
    const am = path.match(
      /^\/api\/hub\/machines\/([a-f0-9-]+)\/agents\/(codex|opencode|claude)(?:\/(install|update|updates|login|logout|models|limits|account|subscription))?$/,
    );
    if (am) {
      const m = machine(am[1]),
        provider = am[2];
      if (method === 'GET' && am[3] === 'updates') {
        send(await updatesFor(m, provider));
        return true;
      }
      if (am[3] === 'subscription') {
        assert(
          provider === 'claude',
          'Этот способ входа доступен для Claude',
          400,
        );
        assert(
          ['GET', 'POST'].includes(method),
          'Метод не поддерживается',
          405,
        );
        if (method === 'POST')
          assert(
            body.confirm === true,
            'Подтвердите использование подписки на машине',
          );
        const native = await claudeStatus(m, openProcess, connectors);
        if (method === 'GET') {
          send(native);
          return true;
        }
        assert(
          native.ready && isClaudeSubscription(native.account),
          'Войдите в Claude с подпиской на этой машине. API-ключ не является подпиской.',
          403,
        );
        const current = machine(m.id);
        current.agentAccounts = { ...current.agentAccounts, claude: null };
        saveMachine(current);
        modelCatalog.invalidate(m.id, provider);
        agentLimits.invalidateMachine(m.id, provider);
        send({ ok: true, account: native.account });
        return true;
      }
      if (method === 'POST' && am[3] === 'account') {
        const accountId = body.accountId || null;
        if (accountId) accounts.connected(accountId, provider);
        m.agentAccounts = { ...m.agentAccounts, [provider]: accountId };
        saveMachine(m);
        for (const r of runtimes.values())
          if (r.machineId === m.id && r.provider === provider && !r.sessionId)
            r.rpc?.close();
        modelCatalog.invalidate(m.id, provider);
        agentLimits.invalidateMachine(m.id, provider);
        send({ ok: true, accountId });
        return true;
      }
      if (method === 'POST' && ['models', 'limits'].includes(am[3])) {
        const session = body.sessionId ? load(body.sessionId, 'session') : null;
        const project = body.projectId
          ? load(body.projectId, 'workspace')
          : null;
        assert(
          !session ||
            (session.machineId === m.id && session.provider === provider),
          'Агент чата находится на другой машине',
        );
        assert(
          !project || project.machineId === m.id,
          'Проект находится на другой машине',
        );
        const accountId = Object.hasOwn(body, 'accountId')
          ? body.accountId
          : session
            ? session.accountId || null
            : m.agentAccounts?.[provider] || null;
        assert(
          accountId == null || typeof accountId === 'string',
          'Некорректный аккаунт',
        );
        if (accountId) accounts.connected(accountId, provider);
        if (am[3] === 'limits') {
          const limits = await agentLimits.get(m, provider, {
            accountId,
            refresh: body.refresh === true,
          });
          if (accountId) accounts.connected(accountId, provider);
          send(limits);
          return true;
        }
        const location = body.serviceId && !session ? locationForService(body.serviceId) : null;
        assert(!location || location.machineId === m.id, 'Сервис использует рабочую папку на другой машине');
        const cwd = projectPath(
          session?.cwd || location?.cwd || project?.path ||
            (!session && !location && body.cwd) || (await resolveHome(m)),
          m.platform || 'linux',
        );
        const catalog = await modelCatalog.get(m, provider, cwd, {
          model: body.model ?? '',
          refresh: body.refresh === true,
          accountId,
          includeAgentModes: !!delegated,
          check: delegated?.check,
        });
        delegated?.check();
        if (accountId) accounts.connected(accountId, provider);
        send(delegated ? {
          ...catalog,
          agentModes: mcpAgentModes(provider).filter((mode) => catalog.agentModes.includes(mode)),
        } : catalog);
        return true;
      }
      if (method === 'GET' && !am[3]) {
        send(await status(m, provider));
        return true;
      }
      if (method === 'POST' && am[3] === 'login' && provider === 'codex') {
        const r = await (await runtimeFor(m, provider)).ready;
        r.login = null;
        const result = await r.rpc.request('account/login/start', {
          type: 'chatgptDeviceCode',
        });
        const url = new URL(result.verificationUrl);
        assert(
          url.protocol === 'https:' &&
            ['auth.openai.com', 'auth0.openai.com', 'chatgpt.com'].includes(
              url.hostname,
            ) &&
            !url.username &&
            !url.password,
          'Агент вернул недопустимый адрес входа',
        );
        const login = {
          type: 'chatgptDeviceCode',
          verificationUrl: url.href,
          userCode: String(result.userCode || '').slice(0, 128),
        };
        r.login = login;
        send(login);
        return true;
      }
      if (method === 'POST' && am[3] === 'logout') {
        if (provider === 'claude') {
          assert(body.confirm === true, 'Подтвердите выход из аккаунта машины');
          assert(
            !sessions().some(
              (s) =>
                s.machineId === m.id &&
                ['running', 'connecting', 'approval'].includes(s.status),
            ),
            'Сначала остановите активные чаты',
            409,
          );
          send(await task(m, provider, 'logout'), 202);
          return true;
        }
        assert(provider === 'codex', 'Выйдите из OpenCode через его терминал');
        assert(
          !sessions().some(
            (s) =>
              s.machineId === m.id &&
              s.provider === provider &&
              ['running', 'connecting', 'approval'].includes(s.status),
          ),
          'Сначала остановите диалоги',
          409,
        );
        const r = await (await runtimeFor(m, provider)).ready;
        await r.rpc.request('account/logout');
        r.rpc.close();
        agentLimits.invalidateMachine(m.id, provider);
        send({ ok: true });
        return true;
      }
      if (method === 'POST' && ['install', 'update', 'login'].includes(am[3])) {
        assert(body.confirm === true, 'Подтвердите запуск на выбранной машине');
        assert(
          !sessions().some(
            (s) =>
              s.machineId === m.id &&
              s.provider === provider &&
              ['running', 'connecting', 'approval'].includes(s.status),
          ),
          'Сначала остановите активные диалоги этого агента на выбранной машине',
          409,
        );
        send(await task(m, provider, am[3]), 202);
        return true;
      }
    }
    const tm = path.match(
      /^\/api\/hub\/tasks\/([a-f0-9-]+)(?:\/(input|stop))?$/,
    );
    if (tm) {
      const t = tasks.get(tm[1]);
      assert(t, 'Операция не найдена. Проверьте установку на машине.', 404);
      if (method === 'GET') {
        const {
          process: _process,
          timer: _timer,
          secrets: _secrets,
          ...data
        } = t;
        send(data);
        return true;
      }
      if (method === 'POST' && tm[2] === 'input') {
        assert(
          t.status === 'running' && t.operation === 'login',
          'Ввод закрыт',
        );
        assert(
          typeof body.input === 'string' && body.input.length <= 4096,
          'Слишком длинный ввод',
        );
        if (body.input.length >= 4) {
          t.secrets.push(body.input);
          t.output = redact(t.output, t.secrets);
        }
        t.process.input.write(
          body.input + (t.provider === 'claude' ? '\r' : '\n'),
        );
        send({ ok: true });
        return true;
      }
      if (method === 'POST' && tm[2] === 'stop') {
        t.status = 'error';
        store.events.emit('change', 'hub');
        clearTimeout(t.timer);
        t.process.close();
        send({ ok: true });
        return true;
      }
    }
    send({ error: 'Маршрут не найден' }, 404);
    return true;
  }
  const sampler = setInterval(() => {
    for (const m of store.list('servers'))
      if (
        m.transport === 'local' ||
        ((!m.transport || m.transport === 'ssh') &&
          Date.now() - new Date(m.checkedAt || 0).getTime() > 30000)
      )
        void sample(m.id).catch(() => {});
  }, 10000);
  sampler.unref();
  return {
    handle,
    mcp: {
      services,
      revokeTurnAccess,
      notify: (id) => {
        store.events.emit('change', 'hub');
        return push.publish({kind:'mcp',id,version:1,provider:'MayPlane'});
      },
      withMachine: serviceOptions.withMachine,
      async dispatch(path, method, body, delegated) {
        let response;
        const handled = await handle('/api/hub/' + path, method, body,
          (value) => { response = value; }, undefined, [], delegated);
        assert(handled, 'Операция недоступна', 404);
        return response;
      },
    },
    sessionLocation: (id) => workspaceLocation(id, 'session'),
    connectors,
    close() {
      nativeSessions.close();
      if (closed) return;
      for (const id of fragments.keys()) flushFragments(id);
      store.events.emit('shutdown');
      closed = true;
      push.close();
      sshMcp.close();
      services.close();
      modelCatalog.close();
      agentLimits.close();
      accounts.close();
      clearInterval(sampler);
      for (const r of runtimes.values()) r.rpc?.close();
      workspaceTurns.clear();
      mcpTurns.clear();
      for (const transfer of pendingFiles.values()) transfer.abort();
      for (const id of stagedFiles.keys()) releaseStagedFiles(id);
      for (const t of tasks.values()) {
        clearTimeout(t.timer);
        t.process.close();
      }
      connectors.close();
    },
  };
}
