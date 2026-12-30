'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Workspace } from './use-workspace';

export type HubProject = {
  id: string;
  name: string;
  machineId: string;
  path: string;
  repo: string;
  createdAt: string;
};
export type AgentProvider = 'codex' | 'opencode' | 'claude';
export const agentProviders = ['codex', 'opencode', 'claude'] as const;
export type AgentCommand = {
  name: string;
  title?: string;
  description: string;
  hint?: string;
  kind?: 'skill';
};
export type AgentExtensions = {
  commands: AgentCommand[] | null;
  plugins?: string[];
  agents?: string[];
  hooks?: { event: string; source: string; enabled: boolean; status: string }[];
  mcp?: { name: string; status: string; tools: string[] }[];
};
export type RemovalKind = 'chat' | 'project' | 'service' | 'machine';
export type RemovalTarget = { kind: RemovalKind; id: string; name: string };
export type RemovalPreview = RemovalTarget & {
  revision: string;
  projects: number;
  chats: number;
  services: number;
  detachedServices: number;
  pendingCredentials: number;
};
export type RemovalResult = {
  ok: boolean;
  removedId: string;
  deletedChats: string[];
  deletedProjects: string[];
  deletedServices: string[];
  deletedMachines: string[];
};
export type ChatReference = { kind: 'machine' | 'service' | 'project'; id: string };
export type ChatMention = ChatReference & {
  name: string;
  machineName?: string;
  text: string;
  start?: number;
  end?: number;
};
export type AgentSession = {
  id: string;
  mcpConnectionName?: string;
  mcpTurn?: boolean;
  mcpTurnId?: string;
  mcpAutoApprove?: boolean;
  pendingApprovalCount?: number;
  projectId: string | null;
  serviceId?: string;
  sshTarget?: ChatReference;
  cwd?: string;
  machineId: string;
  provider: AgentProvider;
  title: string;
  model: string;
  replyVersion?: number;
  pendingRequest?: { version: number; kind: 'approval' | 'input' };
  reasoning?: string;
  accountId?: string | null;
  profileId?: string;
  nativeSource?: boolean;
  nativeHandoffPending?: boolean;
  nativeSyncedAt?: string;
  authError?: string | null;
  serviceDrafting?: boolean;
  serviceCardId?: string | null;
  harnessEnabled?: boolean;
  autoApprove?: boolean;
  agentMode?: string;
  mode: string;
  status:
    | 'idle'
    | 'connecting'
    | 'running'
    | 'approval'
    | 'error'
    | 'interrupted';
  archived: boolean;
  createdAt: string;
  updatedAt: string;
};
export type ChatAttachment = {
  id: string;
  name: string;
  size: number;
  imageType: string | null;
};
export type AgentMessage = {
  position: number;
  revision: number;
  appendFrom?: number;
  attachments?: ChatAttachment[];
  serviceFieldLabels?: string[];
  id: string;
  role: 'user' | 'assistant' | 'tool' | 'system';
  content: string;
  createdAt: string;
  serviceOutput?: boolean;
  serviceCustomizationOutput?: boolean;
  harnessOutput?: boolean;
  command?: '/services';
  mentions?: ChatMention[];
};
export type AgentApproval = {
  id: string;
  choices?: { value: string; label: string; primary?: boolean; persistent?: boolean }[];
  subagent?: string;
  version?: number;
  kind: 'permission' | 'input' | 'ssh' | 'authorization';
  method: string;
  params: {
    command?: string | string[];
    reason?: string;
    grantRoot?: string;
    cwd?: string;
    changePreview?: string;
    permissions?: unknown;
    additionalPermissions?: unknown;
    networkApprovalContext?: { host?: string; protocol?: string };
    toolCall?: { title?: string; rawInput?: unknown };
    changes?: unknown;
    authorization?: { url: string; host: string; reason: string; server: string };
    sshOperation?: {
      action: 'exec';
      machine: string;
      address: string;
      command: string;
    } | {
      action: 'start' | 'stop' | 'restart';
      service: string;
      machine: string;
      address: string;
      source: string;
      sourceType: 'docker' | 'compose' | 'systemd';
    };
    questions?: {
      id: string;
      header?: string;
      question: string;
      options?: { label: string; description?: string }[];
    }[];
    options?: { optionId: string; name: string; kind: string }[];
  };
};
export type SessionDetail = AgentSession & {
  epoch: string;
  revision: number;
  delta: boolean;
  hasOlder: boolean;
  agentExtensions?: AgentExtensions | null;
  sshTargets?: (ChatReference & { name?: string; unavailable?: boolean })[];
  changedTurns?: string[];
  usage?: {
    used: number;
    size: number;
    cost: { amount: number; currency: string } | null;
    updatedAt: string;
  } | null;
  errorMessage?: string | null;
  messages: AgentMessage[];
  approvals: AgentApproval[];
  serviceBatches?: ServiceConversationBatch[];
  serviceCustomizations?: ServiceCustomizationDraft[];
};
export type LimitWindow = {
  usedPercent: number;
  windowDurationMins: number | null;
  resetsAt: string | null;
};
export type AgentLimits = {
  machineId: string;
  provider: AgentProvider;
  accountId: string | null;
  status: 'available' | 'unsupported' | 'unauthenticated' | 'unavailable';
  reason?: 'provider' | 'api-key' | 'sign-in' | 'unavailable';
  fetchedAt: string;
  stale?: boolean;
  availableResets: number | null;
  buckets: {
    id: string;
    name: string;
    planType: string | null;
    primary: LimitWindow | null;
    secondary: LimitWindow | null;
    credits: {
      unlimited: boolean;
      hasCredits: boolean | null;
      balance: number | null;
    } | null;
  }[];
};
export type ServiceSource =
  | { type: 'manual' }
  | { type: 'docker'; container: string }
  | { type: 'compose'; stack: string; component: string }
  | { type: 'systemd'; unit: string };
export type ServiceStatus =
  | 'running'
  | 'stopped'
  | 'failed'
  | 'starting'
  | 'degraded'
  | 'missing'
  | 'unknown'
  | 'unconfigured';
export const serviceStatusLabels: Record<ServiceStatus, string> = {
  running: 'Работает',
  stopped: 'Остановлен',
  failed: 'Ошибка',
  starting: 'Запускается',
  degraded: 'Часть экземпляров недоступна',
  missing: 'Источник не найден',
  unknown: 'Не проверено',
  unconfigured: 'Ручная карточка',
};
export type ServiceHealth = 'healthy' | 'unhealthy' | 'starting';
export type ServiceHttpStatus = 'ok' | 'failed' | 'unknown';
export type ServiceCardField = {
  label: string;
  value: string;
  type?: 'text' | 'link' | 'badge' | 'note' | 'code';
  url?: string;
  tone?: 'neutral' | 'good' | 'warning' | 'danger';
};
export type ServiceInputFieldDefinition = {
  label: string;
  type: 'text' | 'secret';
};
export type ServiceInputField = ServiceInputFieldDefinition & {
  id: string;
  revision: string;
  hasValue: boolean;
};
export type ServiceCardMetric = {
  label: string;
  path: string;
  unit: string;
  source?: 'runtime';
  url?: string;
  warningAt?: number;
  criticalAt?: number;
  alertWhen?: 'above' | 'below';
};
export type ServiceCardSection = {
  title: string;
  description?: string;
  layout: 'rows' | 'grid';
  fields: ServiceCardField[];
  metrics: ServiceCardMetric[];
};
export type ServiceCustomization = {
  fields: ServiceCardField[];
  metrics: ServiceCardMetric[];
  sections?: ServiceCardSection[];
  metricsUrl: string;
  metricsMachineId?: string;
  design?: { html: string; css: string };
};
export type ServiceCustomizationDraft = {
  id: string;
  messageId: string;
  serviceId: string;
  serviceName: string;
  configuration?: ServiceCustomization;
  inputFields?: ServiceInputFieldDefinition[];
  card?: ServiceCardDetails & Partial<Pick<ServiceFields,
    'directory' | 'healthUrl' | 'page' | 'projectId' | 'source' | 'additionalSources'
  >>;
  removedDesign?: boolean;
  removedFields?: string[];
  removedMetrics?: string[];
  removedSections?: string[];
  warning?: string;
  replaced?: boolean;
  appliedAt?: string;
};
export type ServicePage =
  | { type: 'panel'; label: string }
  | { type: 'external'; label: string; url: string }
  | { type: 'ssh'; label: string; port: number; path: string };

export type ServiceFields = {
  name: string;
  projectId: string | null;
  machineId: string;
  description: string;
  environment: string;
  directory: string;
  url: string;
  repo?: string;
  healthUrl: string;
  notes: string;
  source: ServiceSource;
  additionalSources?: ServiceSource[];
  page?: ServicePage | null;
  customization?: ServiceCustomization;
};
export type ServiceCardDetails = Partial<Pick<ServiceFields,
  'name' | 'description' | 'environment' | 'notes' | 'url' | 'repo'
>>;
export type HubService = ServiceFields & {
  id: string;
  status: ServiceStatus;
  legacy?: boolean;
  checkedAt?: string;
  attemptedAt?: string;
  error?: string;
  startedAt?: string | null;
  restarts?: number | null;
  instances?: { running: number; found: number };
  unitState?: string;
  cpuCores?: number | null;
  memoryBytes?: number | null;
  metricsError?: string;
  customMetricValues?: Record<string, number>;
  customMetricError?: string;
  health?: ServiceHealth | null;
  http?: { status: ServiceHttpStatus; code: number | null };
  components?: {
    source: ServiceSource;
    status: ServiceStatus;
    health?: ServiceHealth | null;
    error?: string;
    cpuCores?: number | null;
    memoryBytes?: number | null;
    metricsError?: string;
  }[];
};
export type ServiceConversationCard = {
  id: string;
  fields: ServiceFields & { inputFields?: ServiceInputFieldDefinition[] };
  edit?: { serviceId: string; configurationChanged?: boolean; clearCustomization?: boolean; pageChanged?: boolean };
  result?: { serviceId: string; existing: boolean; updated?: boolean };
};
export type ServiceConversationBatch = {
  id: string;
  messageId: string;
  cards: ServiceConversationCard[];
  warnings: string[];
  replaced?: boolean;
};
export type ServiceEvent = {
  at: string;
  status: ServiceStatus;
  health: ServiceHealth | null;
  http: ServiceHttpStatus | null;
};
export type ServiceCandidate = Pick<HubService, 'source' | 'name' | 'description' | 'directory' | 'status'> & {
  serviceId?: string;
};
export type ServiceDraft = {
  status: 'collecting' | 'analysing' | 'ready' | 'failed';
  warning?: string;
  error?: string;
  suggestion?: Pick<ServiceFields, 'name' | 'description' | 'environment' | 'notes' | 'directory' | 'projectId'>;
};
export type ServiceLogs = {
  lines: { at: string | null; source: string; text: string }[];
  warning: string;
};
export type HubSnapshot = {
  mcpPending?: number;
  capabilities?: {
    agentExtensions?: boolean;
    replyPush?: boolean;
    serviceChat?: boolean;
    chatExecution?: boolean;
    chatAgentModes?: boolean;
    chatEditing?: boolean;
    serviceWorkspace?: boolean;
    serviceFieldSharing?: boolean;
    chatMentions?: boolean;
    chatAttachments?: boolean;
    hostSsh?: boolean;
  };
  accounts?: AgentAccount[];
  tasks?: {
    id: string;
    machineId: string;
    provider: AgentProvider;
    operation: string;
    status: string;
  }[];
  services: HubService[];
  projects: HubProject[];
  sessions: AgentSession[];
  localMachineId?: string;
  host?: { name: string; platform: string; username: string; serviceUser?: 'root' | 'mayplane' | null };
  connection?: { connectorUrl: string | null };
};
export type AgentAccount = {
  id: string;
  provider: AgentProvider;
  vendor: string;
  name: string;
  status: 'pending' | 'connected' | 'disconnected' | 'error';
  authType?: 'api' | 'oauth';
  methodName?: string;
  email?: string | null;
  planType?: string | null;
  error?: string;
  pendingCleanup?: number;
  createdAt: string;
  updatedAt: string;
};
export type AccountLogin = AgentAccount & {
  login?: {
    url: string;
    userCode?: string;
    instructions?: string;
    mode: string;
  };
};
export type ModelChoice = { id: string; name: string; description?: string };
export type AgentModel = ModelChoice & {
  group?: string;
  isDefault?: boolean;
  reasoning: ModelChoice[];
  defaultReasoning: string;
};
export type ModelCatalog = {
  models: AgentModel[];
  defaultModelId: string;
  updatedAt: string;
};
export type AgentStatus = {
  installed: boolean;
  adapterVersion?: string | null;
  version?: string;
  ready?: boolean;
  missing?: boolean;
  error?: string;
  account: { type: string; email?: string; planType?: string } | null;
  models: AgentModel[];
  login?: { completed?: boolean; success?: boolean; error?: string };
};
export const providerNames = {
  codex: 'Codex',
  opencode: 'OpenCode',
  claude: 'Claude Code',
};
export const sessionLabels: Record<AgentSession['status'], string> = {
  idle: 'Готов',
  connecting: 'Подключение',
  running: 'Работает',
  approval: 'Нужен ответ',
  error: 'Ошибка',
  interrupted: 'Прерван',
};
export const activeSession = (session?: AgentSession | null) =>
  !!session && ['running', 'connecting', 'approval'].includes(session.status);

const emptyHub: HubSnapshot = { projects: [], sessions: [], services: [] };

export function useHub(ws: Workspace) {
  const { connection, api, feed } = ws;
  const [snapshot, setSnapshot] = useState<{
    source: typeof connection;
    data: HubSnapshot;
  } | null>(null);
  const [error, setError] = useState('');
  const data = snapshot && snapshot.source === connection ? snapshot.data : null;
  const sequence = useRef({ source: connection, version: 0 });
  const refresh = useCallback(async () => {
    const requests = sequence.current;
    const expected = requests.source === connection ? ++requests.version : -1;
    const next = await api<HubSnapshot>('/hub');
    if (expected === requests.version) {
      setSnapshot({ source: connection, data: next });
      setError('');
    }
    return next;
  }, [api, connection]);
  useEffect(() => {
    const requests = sequence.current;
    requests.source = connection;
    if (!connection) return;
    const stop = feed.watch('hub', async (signal, topics) => {
      const expected = requests.version;
      const ids = topics?.filter((item) => item.startsWith('service:')).map((item) => item.slice(8));
      if (ids?.length && ids.length <= 64 && !topics?.includes('hub')) {
        const query = new URLSearchParams();
        for (const id of ids) query.append('id', id);
        const update = await api<{ services: HubService[] }>('/hub/service-updates?' + query, 'GET', undefined, signal);
        const changed = new Map(update.services.map((service) => [service.id, service]));
        if (!signal.aborted && expected === requests.version)
          setSnapshot((prev) => prev?.source === connection ? {
            ...prev, data: { ...prev.data, services: prev.data.services.map((s) => changed.get(s.id) || s) },
          } : prev);
        return;
      }
      const next = await api<HubSnapshot>('/hub', 'GET', undefined, signal);
      if (!signal.aborted && expected === requests.version)
        setSnapshot({ source: connection, data: next });
    }, setError, 4000);
    return () => {
      stop();
      requests.source = null;
      ++requests.version;
    };
  }, [connection, api, feed]);
  const mutate = useCallback(
    async <T>(
      path: string,
      body: Record<string, unknown> | FormData = {},
      method = 'POST',
    ) => {
      const result = await api<T>('/hub' + path, method, body);
      await refresh();
      return result;
    },
    [api, refresh],
  );
  return { data: data || emptyHub, error, ready: !!data, refresh, mutate, api, feed };
}
export type Hub = ReturnType<typeof useHub>;
