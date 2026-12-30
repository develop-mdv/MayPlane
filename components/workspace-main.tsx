'use client';

import { useLanguage } from '@/components/language';
import { WorkspaceSelect } from './workspace-select';
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
} from 'react';
import {
  Activity,
  ArrowLeft,
  ArrowUpRight,
  Bell,
  Boxes,
  ChevronRight,
  FileDiff,
  FolderGit2,
  FolderInput,
  FolderOpen,
  Menu,
  MessageSquare,
  Monitor,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Plus,
  Search,
  Server,
  Settings2,
  ShieldCheck,
  SquarePen,
  Terminal,
  LoaderCircle,
  WifiOff,
  X,
} from 'lucide-react';
import { Dialog as Drawer } from '@base-ui/react/dialog';
import { Tooltip } from '@base-ui/react/tooltip';
import { useIsMobile } from '@/hooks/use-mobile';
import { useReplyNotifications } from '@/hooks/use-reply-notifications';
import { ReplyBanner } from './reply-notifications';
import { AgentIcon } from './agent-icon';
import { usePanelAuth } from './panel-auth';
import { useWorkspace } from '@/lib/use-workspace';
import type { Server as Machine } from '@/lib/domain';
import {
  activeSession,
  providerNames,
  sessionLabels,
  useHub,
  type AgentSession,
  type HubProject,
  type HubService,
  type RemovalTarget,
} from '@/lib/hub';
import { serviceProjects } from '@/lib/service-workspace.mjs';
import { WindowedList } from './windowed-list';
import type { SettingsSection } from './workspace-forms';
import {
  ProjectNavigation,
  ProjectActions,
  ChatActions,
} from './project-navigation';
import type { ServiceView } from './services-panel';
import type { MachineChatSource } from './machine-chats';
import { CopyButton, ErrorText, Field, Modal, Submit, Toast } from './hub-ui';
import { RemoveObject } from './remove-object';
import type { WorkspaceFileReference, WorkspaceMode } from '@/lib/workspace-files';

const AgentChat = lazy(() => import('./agent-chat').then(m => ({ default: m.AgentChat })));
const NewSession = lazy(() => import('./agent-chat').then(m => ({ default: m.NewSession })));
const ApprovalCenter = lazy(() => import('./approval-center').then(m => ({ default: m.ApprovalCenter })));
const NewProject = lazy(() => import('./workspace-forms').then(m => ({ default: m.NewProject })));
const SettingsPanel = lazy(() => import('./workspace-forms').then(m => ({ default: m.SettingsPanel })));
const MachinesPanel = lazy(() => import('./machines-panel').then(m => ({ default: m.MachinesPanel })));
const PairComputer = lazy(() => import('./machines-panel').then(m => ({ default: m.PairComputer })));
const ServerForm = lazy(() => import('./machines-panel').then(m => ({ default: m.ServerForm })));
const ProjectServices = lazy(() => import('./services-panel').then(m => ({ default: m.ProjectServices })));
const ServicesPanel = lazy(() => import('./services-panel').then(m => ({ default: m.ServicesPanel })));
const MachineChats = lazy(() => import('./machine-chats').then(m => ({ default: m.MachineChats })));
const WorkspaceBrowser = lazy(() => import('./workspace-browser').then(m => ({ default: m.WorkspaceBrowser })));
const ConsoleSession = lazy(() => import('./server-console').then(m => ({ default: m.ConsoleSession })));

type View = 'chat' | 'projects' | 'services' | 'servers' | 'approvals' | 'settings';
type ChatTab = 'panel' | 'machine';
const sections = [
  { id: 'chat', label: 'Chats', icon: MessageSquare },
  { id: 'projects', label: 'Projects', icon: FolderGit2 },
  { id: 'services', label: 'Services', icon: Boxes },
  { id: 'servers', label: 'Servers', icon: Server },
] as const;
const settings = { id: 'settings', label: 'Settings', icon: Settings2 } as const;
const approvals = { id: 'approvals', label: 'Approvals', icon: ShieldCheck } as const;

function NavigationTooltip({
  label,
  disabled,
  children,
}: {
  label: string;
  disabled?: boolean;
  children: ReactElement;
}) {
  return (
    <Tooltip.Root disabled={disabled}>
      <Tooltip.Trigger render={children} />
      <Tooltip.Portal>
        <Tooltip.Positioner
          className="workspace-nav-tooltip-positioner"
          side="right"
          sideOffset={10}
        >
          <Tooltip.Popup className="workspace-nav-tooltip">{label}</Tooltip.Popup>
        </Tooltip.Positioner>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

const russianPlurals = new Intl.PluralRules('ru');
export default function WorkspaceMain() {
  const { t, locale } = useLanguage();
  function chatCount(count: number) {
    if (locale === 'en') return t(count === 1 ? '{0} chat' : '{0} chats', count);
    const form = russianPlurals.select(count);
    return `${count} ${form === 'one' ? 'чат' : form === 'few' ? 'чата' : 'чатов'}`;
  }
  const [view, setView] = useState<View>('chat'),
    [selectedSession, setSelectedSession] = useState<string | null>(null),
    [selectedMachine, setSelectedMachine] = useState<string | null>(null),
    [scope, setScope] = useState('all');
  const ws = useWorkspace(view === 'servers' ? selectedMachine : null),
    hub = useHub(ws);
  const mobile = useIsMobile();
  const [navigationExpanded, setNavigationExpanded] = useState(false);
  const shellRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLButtonElement>(null);
  const { session: owner } = usePanelAuth();
  const [settingsSection, setSettingsSection] =
    useState<SettingsSection>('accounts');
  const [approvalId, setApprovalId] = useState('');
  const [authorizeId, setAuthorizeId] = useState('');
  const listOrigin = useRef({
    scope: 'all',
    archive: false,
    tab: 'panel' as ChatTab,
  });
  const [chatTab, setChatTab] = useState<ChatTab>('panel');
  const [machineChatSource, setMachineChatSource] = useState<MachineChatSource>(
    { provider: 'codex' },
  );
  const [serviceRoute, setServiceRoute] = useState({
    scope: {} as ServiceView,
    visit: 0,
  });
  const [sessionService, setSessionService] = useState<{
    service: HubService;
    customize: boolean;
  } | null>(null);
  const [sessionMachine, setSessionMachine] = useState<Machine | undefined>();
  const [chatCustomizationId, setChatCustomizationId] = useState<string>();
  const [newProject, setNewProject] = useState(false),
    [newSession, setNewSession] = useState(false),
    [sessionProject, setSessionProject] = useState<string | null>(null),
    [serverForm, setServerForm] = useState<Machine | 'new' | null>(null),
    [pair, setPair] = useState(false),
    [sidebar, setSidebar] = useState(false),
    [info, setInfo] = useState(false),
    [search, setSearch] = useState(false),
    [query, setQuery] = useState(''),
    [archive, setArchive] = useState(false);
  const [toast, setToast] = useState(''),
    [error, setError] = useState(''),
    [edit, setEdit] = useState<{
      kind: 'chat' | 'project';
      id: string;
      title: string;
    } | null>(null),
    [editTitle, setEditTitle] = useState(''),
    [move, setMove] = useState<AgentSession | null>(null),
    [moveProject, setMoveProject] = useState(''),
    [removal, setRemoval] = useState<RemovalTarget | null>(null),
    [modalBusy, setModalBusy] = useState(false),
    [modalError, setModalError] = useState('');
  const [browser, setBrowser] = useState<{
    id: string;
    session: boolean;
    mode: WorkspaceMode;
    turn?: string;
    file?: WorkspaceFileReference;
  } | null>(null);
  const [consoleView, setConsoleView] = useState<'closed' | 'chat' | 'console'>('closed');
  const consoleToggle = useRef<HTMLButtonElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const searchResults = useRef<HTMLDivElement>(null);
  const editTitleInput = useRef<HTMLInputElement>(null);
  const session = hub.data.sessions.find((s) => s.id === selectedSession);
  const openChanges = useCallback((turn: string) => {
    if (selectedSession) setBrowser({ id: selectedSession, session: true, mode: 'agent', turn });
  }, [selectedSession]);
  const openChatFile = useCallback((file: WorkspaceFileReference) => {
    if (selectedSession)
      setBrowser({ id: selectedSession, session: true, mode: 'files', file });
  }, [selectedSession]);
  const project = hub.data.projects.find(
    (p) => p.id === (session ? session.projectId : scope),
  );
  const machine = ws.data.servers.find(
    (m) => m.id === (session?.machineId || project?.machineId),
  );
  const browserChat = browser?.session
    ? hub.data.sessions.find((s) => s.id === browser.id)
    : undefined;
  const browserProject = browser
    ? hub.data.projects.find(
        (p) => p.id === (browser.session ? browserChat?.projectId : browser.id),
      )
    : undefined;
  const browserMachineId = browserChat?.machineId || browserProject?.machineId;
  const connected = !!ws.connection && !ws.error;
  const inConversation = view === 'chat' && !!session;
  const consoleSupported = !!machine && machine.transport !== 'connector';
  const consoleMounted = inConversation && consoleSupported && consoleView !== 'closed';
  const consoleVisible = consoleMounted && (!mobile || consoleView === 'console');
  const consoleLabel = mobile && consoleVisible ? t('Chat') : t('Console');
  const [readingLatest, setReadingLatest] = useState(true);
  const [noticeTarget, setNoticeTarget] = useState<{ id: string; request?: number } | null>(null);
  const notifications = useReplyNotifications(hub.data.sessions, hub.ready,
    inConversation && readingLatest && !(mobile && consoleVisible) && !browser && !search && !newSession && !newProject &&
    !edit && !move && !removal && !(mobile && (sidebar || info)) ? session.id : null,
    hub.api, !!hub.data.capabilities?.replyPush);
  const sectionName =
    t([...sections, approvals, settings].find((item) => item.id === view)?.label || settings.label);
  const ownerName = owner.user?.username || t('Owner');
  const connectionLabel = ws.reconnecting
    ? t('Reconnecting…')
    : ws.initializing
      ? t('Connection…')
      : connected
        ? t('Panel online')
        : t('No connection');
  const listLoading =
    (ws.initializing && !ws.error) || (connected && !hub.ready && !hub.error);
  const closeToast = useCallback(() => setToast(''), []);
  const allChats = scope === 'all' && !archive;
  const showMachineChats = allChats && chatTab === 'machine';
  const visible = hub.data.sessions.filter(
    (s) =>
      !!s.archived === archive &&
      (scope === 'all' ||
        (scope === 'loose' ? !s.projectId : s.projectId === scope)),
  );
  const running = hub.data.sessions.filter(activeSession).length;
  const pending = hub.data.sessions.reduce((count, s) => count +
    (s.pendingApprovalCount ?? (s.status === 'approval' || s.pendingRequest ? 1 : 0)),
    hub.data.mcpPending || 0);
  const approvalsLabel = pending ? t('Approvals · {0} pending', pending) : t('Approvals');
  const serverCount = ws.data.servers.length;
  const showCreateChat =
    view === 'chat' &&
    !session &&
    !archive &&
    (visible.length > 0 || showMachineChats);
  useEffect(() => {
    const listener = (e: KeyboardEvent) => {
      if (e.target instanceof Element && e.target.closest('.ssh-terminal')) return;
      if (
        (e.ctrlKey || e.metaKey) &&
        (e.code === 'KeyK' || e.key.toLowerCase() === 'k')
      ) {
        if (document.querySelector('[role="dialog"]') && !search) return;
        e.preventDefault();
        setSidebar(false);
        setQuery('');
        setSearch((value) => !value);
      }
    };
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, [search]);
  useEffect(() => {
    if (search) searchInput.current?.focus();
  }, [search]);
  useEffect(() => {
    const shell = shellRef.current;
    const viewport = window.visualViewport;
    if (!mobile || !consoleVisible || !shell || !viewport) return;
    const resize = () => {
      if (viewport.scale === 1)
        shell.style.setProperty('--chat-console-height', `${viewport.height}px`);
    };
    resize();
    viewport.addEventListener('resize', resize);
    return () => {
      viewport.removeEventListener('resize', resize);
      shell.style.removeProperty('--chat-console-height');
    };
  }, [mobile, consoleVisible]);
  function closeConsole() {
    setConsoleView('closed');
  }
  function toggleConsole() {
    if (mobile && consoleMounted) {
      setConsoleView(consoleVisible ? 'chat' : 'console');
    } else if (consoleMounted) {
      closeConsole();
    } else {
      setInfo(false);
      setConsoleView('console');
    }
  }
  function navigate(next: View, services: ServiceView = {}) {
    closeConsole();
    if (next !== 'approvals') setApprovalId('');
    if (next !== 'settings') setAuthorizeId('');
    setView(next);
    setInfo(false);
    if (next === 'services')
      setServiceRoute(({ visit }) => ({ scope: services, visit: visit + 1 }));
    setSidebar(false);
    setError('');
  }
  function focusSearchResult(event: ReactKeyboardEvent<HTMLButtonElement>) {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const button = event.currentTarget;
    const next =
      event.key === 'ArrowDown'
        ? button.nextElementSibling
        : button.previousElementSibling;
    if (next instanceof HTMLButtonElement) next.focus();
    else if (event.key === 'ArrowUp') searchInput.current?.focus();
  }
  function openSearch() {
    setSidebar(false);
    setQuery('');
    setSearch(true);
  }
  function openAccounts() {
    setSettingsSection('accounts');
    navigate('settings');
  }
  function openMcp(id = '') {
    setSettingsSection('mcp');
    setAuthorizeId(id);
    navigate('settings');
  }
  function openSection(next: View) {
    if (next === 'chat') return openChatList();
    if (next === 'servers') setSelectedMachine(null);
    navigate(next);
  }
  function backToChats() {
    const origin = listOrigin.current;
    setScope(origin.scope);
    setArchive(origin.archive);
    setChatTab(origin.tab);
    setSelectedSession(null);
    navigate('chat');
  }
  function openChatList(tab: ChatTab = 'panel') {
    setScope('all');
    setArchive(false);
    setSelectedSession(null);
    setChatTab(tab);
    navigate('chat');
  }
  function openSession(
    s: AgentSession,
    customizeServiceId?: string,
    tab: ChatTab = 'panel',
  ) {
    setReadingLatest(true);
    setNoticeTarget(null);
    listOrigin.current =
      tab === 'machine'
        ? { scope: 'all', archive: false, tab }
        : view === 'chat' && !session
          ? { scope, archive, tab: chatTab }
          : { scope: s.projectId || 'all', archive: s.archived, tab: 'panel' };
    setSelectedSession(s.id);
    setChatCustomizationId(customizeServiceId);
    setChatTab(tab);
    setScope(s.projectId || 'loose');
    setArchive(!!s.archived);
    setSearch(false);
    setQuery('');
    navigate('chat');
  }
  function openNotice(target?: AgentSession, request = target?.pendingRequest?.version) {
    setBrowser(null);
    if (!target) return openChatList();
    openSession(target);
    setNoticeTarget({ id: target.id, request });
  }
  const followNoticeLink = useEffectEvent(async () => {
    const hash = window.location.hash;
    if (!hub.ready || ws.initializing || !hash) return;
    const params = new URLSearchParams(hash.slice(1));
    if (hash !== '#replies' && !hash.startsWith('#reply=')) {
      const clearLink = () => history.replaceState(history.state, '', location.pathname + location.search);
      if (hash === '#mcp' || params.has('mcp-authorize')) {
        clearLink();
        return openMcp(params.get('mcp-authorize') || '');
      }
      if (hash === '#approvals' || params.has('approval')) {
        clearLink();
        setApprovalId(params.get('approval') || '');
        return navigate('approvals');
      }
      if (!['chat', 'project', 'server', 'service'].some((key) => params.has(key))) return;
      clearLink();
      const chat = hub.data.sessions.find((item) => item.id === params.get('chat'));
      if (chat) return openSession(chat);
      const targetProject = hub.data.projects.find((item) => item.id === params.get('project'));
      if (targetProject) return selectProject(targetProject.id);
      const server = ws.data.servers.find((item) => item.id === params.get('server'));
      if (server) {
        setSelectedMachine(server.id);
        return navigate('servers');
      }
      const service = hub.data.services.find((item) => item.id === params.get('service'));
      if (service) return navigate('services', { serviceId: service.id });
      return setError(t('The requested item is no longer available.'));
    }
    const chatId = params.get('reply');
    const request = Number(params.get('request'));
    const requestVersion = Number.isSafeInteger(request) && request > 0 ? request : undefined;
    let target = hub.data.sessions.find((s) => s.id === chatId);
    if (chatId && (!target || (requestVersion && target.pendingRequest?.version !== requestVersion))) {
      const refreshed = await hub.refresh().catch(() => null);
      if (refreshed) target = refreshed.sessions.find((s) => s.id === chatId);
    }
    if (location.hash !== hash) return;
    history.replaceState(history.state, '', location.pathname + location.search);
    openNotice(target, requestVersion);
  });
  useEffect(() => {
    const follow = () => { void followNoticeLink(); };
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type !== 'mayplane:open-reply' || typeof event.data.hash !== 'string' ||
          !/^#(?:replies|approval=[a-f0-9-]{36}|reply=[a-zA-Z0-9-]+(?:&request=\d+)?)$/.test(event.data.hash)) return;
      history.replaceState(history.state, '', event.data.hash);
      follow();
    };
    follow();
    window.addEventListener('hashchange', follow);
    navigator.serviceWorker?.addEventListener('message', onMessage);
    return () => {
      window.removeEventListener('hashchange', follow);
      navigator.serviceWorker?.removeEventListener('message', onMessage);
    };
  }, [hub.ready, ws.initializing]);
  function selectProject(id: string | null, archived = false) {
    setArchive(archived);
    setScope(id || 'loose');
    setSelectedSession(null);
    setChatTab('panel');
    navigate('chat');
  }
  function startSession(id?: string | null) {
    setSidebar(false);
    setSessionService(null);
    setSessionMachine(undefined);
    setSessionProject(
      id === undefined ? (view === 'chat' ? project?.id || null : null) : id,
    );
    setNewSession(true);
  }
  function startServiceChat(service: HubService, customize = false) {
    setSessionProject(null);
    setSessionMachine(undefined);
    setSessionService({ service, customize });
    setNewSession(true);
  }
  function startMachineChat(machine: Machine) {
    setSessionProject(null);
    setSessionService(null);
    setSessionMachine(machine);
    setNewSession(true);
  }
  function servicesInProject(project: HubProject) {
    return hub.data.services.filter(
      (service) =>
        serviceProjects(
          service,
          [project],
          ws.data.servers.find((item) => item.id === service.machineId)
            ?.platform,
        ).length > 0,
    );
  }
  function renameChat(s: AgentSession) {
    setSidebar(false);
    setEdit({ kind: 'chat', id: s.id, title: s.title });
    setEditTitle(s.title);
    setModalError('');
  }
  function renameProject(p: HubProject) {
    setSidebar(false);
    setEdit({ kind: 'project', id: p.id, title: p.name });
    setEditTitle(p.name);
    setModalError('');
  }
  function moveChat(s: AgentSession) {
    setSidebar(false);
    setInfo(false);
    setMove(s);
    setMoveProject(s.projectId || '');
    setModalError('');
  }
  async function archiveChat(s: AgentSession) {
    try {
      await hub.mutate(`/sessions/${s.id}`, { archived: !s.archived }, 'PATCH');
      setToast(s.archived ? t('Chat restored') : t('Chat in archive'));
      if (s.id === selectedSession) setSelectedSession(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }
  function removeFolder(p: HubProject) {
    setSidebar(false);
    setRemoval({ kind: 'project', id: p.id, name: p.name });
  }
  function deleteChat(s: AgentSession) {
    setSidebar(false);
    setRemoval({ kind: 'chat', id: s.id, name: s.title });
  }
  const contextPath = session?.cwd || project?.path;
  const scopeTitle =
    (archive && project ? t('Archive · {0}', project.name) : project?.name) ||
    (scope === 'loose' ? t('Chats without a project') : archive ? t('Chat archive') : t('Chats'));
  const searchTerm = query.trim().toLocaleLowerCase('ru');
  const searchProjects = !search ? [] : hub.data.projects.filter((p) =>
    p.name.toLocaleLowerCase('ru').includes(searchTerm),
  );
  const searchChats = !search ? [] : hub.data.sessions.filter((s) =>
    s.title.toLocaleLowerCase('ru').includes(searchTerm),
  );
  const searchMachines = !search ? [] : ws.data.servers.filter((m) =>
    m.name.toLocaleLowerCase('ru').includes(searchTerm),
  );
  const searchServices = !search ? [] : hub.data.services.filter((s) =>
    s.name.toLocaleLowerCase('ru').includes(searchTerm),
  );
  const inspectorBody =
    info && session ? (
      <>
        <span className="inspector-project-icon">
          <FolderGit2 size={27} />
        </span>
        <h3>{project?.name || t('No project')}</h3>
        <div className="inspector-field">
          <span>{t('Machine')}</span>
          <button
            className="text-button"
            onClick={() => {
              setSelectedMachine(session.machineId);
              navigate('servers');
            }}
          >
            <Monitor size={14} />
            {machine?.name}
            <ArrowUpRight size={13} />
          </button>
        </div>
        <div className="inspector-field">
          <span>{t('Working directory')}</span>
          <div className="copy-code">
            <code>{contextPath}</code>
            {contextPath && <CopyButton value={contextPath} />}
          </div>
        </div>
        <div className="inspector-field">
          <span>{t('Agent')}</span>
          <strong>{providerNames[session.provider]}</strong>
        </div>
        {session.mcpConnectionName && (
          <div className="inspector-field">
            <span>{t('Created via MCP')}</span>
            <strong><bdi>{session.mcpConnectionName}</bdi></strong>
          </div>
        )}
        <div className="inspector-field">
          <span>{t('Access')}</span>
          <p>
            <ShieldCheck size={14} />
            {session.mode === 'read-only'
              ? t('Read-only')
              : t('Additional rights upon request')}
          </p>
        </div>
        <button
          className="hub-button"
          disabled={activeSession(session)}
          onClick={() => moveChat(session)}
        >
          <FolderInput size={14} />{t('Edit project')}</button>
        <p className="inspector-note">{t('The project defines the working folder. To transfer to another machine, create a new chat.')}</p>
      </>
    ) : null;
  const sidebarContents = (
    <>
      <div className="brand-row">
        <button
          className="brand"
          aria-label={t('MayPlane is the main')}
          onClick={() => openChatList()}
        >
          <span className="workspace-brand-mark" aria-hidden="true" />
          <span>
            MayPlane<span className="brand-period">.</span>
          </span>
        </button>
        <button
          className="icon-button sidebar-close"
          aria-label={t('Close menu')}
          onClick={() => setSidebar(false)}
        >
          <X size={18} />
        </button>
      </div>
      <button
        className={`new-chat-button${showCreateChat ? ' is-primary' : ''}`}
        disabled={!connected}
        onClick={() => startSession()}
      >
        <SquarePen size={17} />{t('New chat')}</button>
      <ProjectNavigation
        projects={hub.data.projects}
        sessions={hub.data.sessions}
        unread={notifications.unread}
        machines={ws.data.servers}
        selectedSession={view === 'chat' ? selectedSession : null}
        scope={view === 'chat' ? scope : ''}
        archive={archive}
        disabled={!connected}
        onToggleArchive={() => {
          setScope('all');
          setArchive((v) => !v);
          setSelectedSession(null);
          navigate('chat');
        }}
        onNewProject={() => {
          setSidebar(false);
          setNewProject(true);
        }}
        onNewChat={startSession}
        onSelectProject={(id) => selectProject(id, archive)}
        onOpenSession={openSession}
        onRename={renameChat}
        onMove={moveChat}
        onArchive={(s) => void archiveChat(s)}
        onRenameProject={renameProject}
        onRemoveProject={removeFolder}
        onDeleteChat={deleteChat}
      />
      {mobile && (
        <div className="sidebar-bottom">
          <button type="button" className="workspace-rail-button mobile-approvals"
            aria-label={approvalsLabel} onClick={() => openSection('approvals')}>
            <ShieldCheck size={18} />
            {t('Approvals')}
            {!!pending && <span className="approval-count">{pending}</span>}
          </button>
          <button
            className={`workspace-owner ${view === 'settings' ? 'active' : ''}`}
            aria-label={t('Settings')}
            aria-current={view === 'settings' ? 'page' : undefined}
            onClick={() => openSection('settings')}
          >
            <span className="owner-avatar" aria-hidden="true">
              {ownerName.slice(0, 1).toLocaleUpperCase('ru')}
            </span>
            <span className="owner-summary">
              <strong>{ownerName}</strong>
              <small>
                <i className={connected && !ws.reconnecting ? 'live-dot' : 'offline-dot'} />
                {connectionLabel}
              </small>
            </span>
            <Settings2 size={17} />
          </button>
        </div>
      )}
    </>
  );
  const navigationToggle = navigationExpanded
    ? t('Collapse navigation')
    : t('Expand navigation');
  return (
    <div className="workspace-app" ref={shellRef}>
      {mobile ? (
        <Drawer.Root open={sidebar} onOpenChange={setSidebar}>
          <Drawer.Portal container={shellRef}>
            <Drawer.Backdrop className="sidebar-scrim" />
            <Drawer.Popup
              className="workspace-sidebar mobile-open"
              finalFocus={menuRef}
            >
              <Drawer.Title className="sr-only">{t('Workspace menu')}</Drawer.Title>
              {sidebarContents}
            </Drawer.Popup>
          </Drawer.Portal>
        </Drawer.Root>
      ) : (
        <>
          <div className="workspace-rail" data-expanded={navigationExpanded}>
            <Tooltip.Provider delay={0}>
              <NavigationTooltip label={navigationToggle}>
                <button
                  type="button"
                  className="workspace-rail-button rail-toggle"
                  aria-label={navigationToggle}
                  aria-expanded={navigationExpanded}
                  aria-controls="workspace-navigation"
                  onClick={() => setNavigationExpanded((open) => !open)}
                >
                  {navigationExpanded ? (
                    <PanelLeftClose size={18} />
                  ) : (
                    <PanelLeftOpen size={18} />
                  )}
                </button>
              </NavigationTooltip>
              <nav
                id="workspace-navigation"
                className="workspace-rail-nav"
                aria-label={t('Main navigation')}
              >
                {[...sections, approvals].map(({ id, label, icon: Icon }) => (
                  <NavigationTooltip
                    key={id}
                    label={id === 'approvals' ? approvalsLabel : id === 'servers' ? `${t(label)} · ${serverCount}` : t(label)}
                    disabled={navigationExpanded}
                  >
                    <button
                      type="button"
                      className="workspace-rail-button"
                      aria-label={id === 'approvals' ? approvalsLabel : t(label)}
                      aria-current={view === id ? 'page' : undefined}
                      onClick={() => openSection(id)}
                    >
                      <Icon size={18} />
                      {navigationExpanded && <span>{t(label)}</span>}
                      {id === 'approvals' && !!pending && (
                        <span className="approval-count" aria-hidden="true">{pending > 99 ? '99+' : pending}</span>
                      )}
                      {id === 'servers' && navigationExpanded && (
                        <small>{serverCount}</small>
                      )}
                      {id === 'chat' &&
                        running > 0 &&
                        (navigationExpanded ? (
                          <span className="running-count" title={t('Active chats')}>
                            {running}
                          </span>
                        ) : (
                          <i className="rail-status live-dot" aria-hidden="true" />
                        ))}
                    </button>
                  </NavigationTooltip>
                ))}
                <div className="workspace-rail-footer">
                  <NavigationTooltip
                    label={`${t(settings.label)} · ${ownerName} · ${connectionLabel}`}
                  >
                    <button
                      type="button"
                      className="workspace-rail-button"
                      aria-label={t(settings.label)}
                      aria-current={view === 'settings' ? 'page' : undefined}
                      onClick={() => openSection('settings')}
                    >
                      <settings.icon size={18} />
                      <i
                        className={`rail-status ${connected && !ws.reconnecting ? 'live-dot' : 'offline-dot'}`}
                        aria-hidden="true"
                      />
                      {navigationExpanded && <span>{t(settings.label)}</span>}
                    </button>
                  </NavigationTooltip>
                </div>
              </nav>
            </Tooltip.Provider>
          </div>
          <aside className="workspace-sidebar desktop-sidebar">{sidebarContents}</aside>
        </>
      )}
      <main className="workspace-main">
        <header className="workspace-header">
          <div className="header-breadcrumb">
            {inConversation ? (
              <button
                type="button"
                className="icon-button chat-back"
                aria-label={t('Back to the chat list')}
                title={t('Back to chats')}
                onClick={backToChats}
              >
                <ArrowLeft size={18} />
              </button>
            ) : (
              <button
                ref={menuRef}
                className="icon-button mobile-menu"
                aria-label={t('Open menu')}
                aria-expanded={sidebar}
                aria-haspopup="dialog"
                onClick={() => setSidebar(true)}
              >
                <Menu size={20} />
              </button>
            )}
            <span className="breadcrumb-home">
              {inConversation
                ? project?.name || t('Chats')
                : t('Workspace')}
            </span>
            <ChevronRight size={13} aria-hidden="true" />
            {inConversation ? (
              <>
                <AgentIcon provider={session.provider} labeled />
                <h1 className="conversation-title" title={session.title}>
                  {session.title}
                </h1>
              </>
            ) : (
              <strong className="section-crumb">
                {mobile
                  ? 'MayPlane'
                  : view === 'chat'
                    ? scopeTitle
                    : sectionName}
              </strong>
            )}
            {view === 'chat' && machine && (
              <span className="header-machine">
                <Monitor size={13} />
                {machine.name}
              </span>
            )}
          </div>
          <div className="header-actions">
            {ws.reconnecting && (
              <output className="panel-reconnect">
                <button
                  type="button"
                  title={t('Retry connection now')}
                  aria-label={t('Reconnecting…') + ' ' + t('Retry connection now')}
                  onClick={ws.feed.retry}
                >
                  <WifiOff aria-hidden="true" size={15} />
                  <span>{t('Reconnecting…')}</span>
                </button>
              </output>
            )}
            {mobile && !inConversation && view !== 'approvals' && (
              <button type="button" className="icon-button mobile-approvals"
                aria-label={approvalsLabel} title={approvalsLabel}
                onClick={() => openSection('approvals')}>
                <ShieldCheck size={18} />
                {!!pending && <span className="approval-count">{pending > 99 ? '99+' : pending}</span>}
              </button>
            )}
            {view === 'chat' && !session && notifications.offerPermission && (
              <button type="button" className="icon-button reply-permission-trigger"
                aria-label={t('Enable push notifications')} title={t('Enable push notifications')}
                onClick={() => {
                  const showSettings = () => {
                    setSettingsSection('notifications');
                    navigate('settings');
                  };
                  void notifications.change('desktop', true).then((enabled) => {
                    if (!enabled) showSettings();
                  }).catch(showSettings);
                }}>
                <Bell size={17} />
                {!mobile && <span>{t('Enable push notifications')}</span>}
              </button>
            )}
            {view === 'chat' && session ? (
              <>
                <span className={`session-state ${session.status}`}>
                  <i />
                  {t(sessionLabels[session.status])}
                </span>
                <button
                  type="button"
                  className="icon-button workspace-header-files"
                  aria-label={t('Chat files')}
                  title={t('Chat files')}
                  disabled={!connected}
                  onClick={() =>
                    setBrowser({ id: session.id, session: true, mode: 'files' })
                  }
                >
                  <FolderOpen size={17} />
                  <span>{t('Files')}</span>
                </button>
                {!mobile && (
                  <button
                    type="button"
                    className="icon-button workspace-header-files"
                    aria-label={t('Chat changes')}
                    title={t('Chat changes')}
                    disabled={!connected}
                    onClick={() =>
                      setBrowser({
                        id: session.id,
                        session: true,
                        mode: 'agent',
                      })
                    }
                  >
                    <FileDiff size={17} />
                    <span>{t('Changes')}</span>
                  </button>
                )}
                <button
                  type="button"
                  className="icon-button workspace-header-files chat-console-toggle"
                  ref={consoleToggle}
                  aria-expanded={consoleVisible}
                  aria-controls={consoleMounted ? 'chat-console' : undefined}
                  aria-label={consoleLabel}
                  title={consoleSupported ? consoleLabel : t('The console is not available for this machine')}
                  disabled={!consoleMounted && (!connected || !consoleSupported)}
                  onClick={toggleConsole}
                >
                  {mobile && consoleVisible ? <MessageSquare size={17} /> : <Terminal size={17} />}
                  <span>{consoleLabel}</span>
                </button>
                <ChatActions
                  session={session}
                  onInfo={() => setInfo(true)}
                  onChanges={
                    mobile && connected
                      ? () =>
                          setBrowser({
                            id: session.id,
                            session: true,
                            mode: 'agent',
                          })
                      : undefined
                  }
                  onRename={() => renameChat(session)}
                  onMove={() => moveChat(session)}
                  onArchive={() => void archiveChat(session)}
                  onDelete={() => deleteChat(session)}
                />
              </>
            ) : (
              <button
                type="button"
                className="workspace-search"
                aria-label={t('Search workspace')}
                aria-keyshortcuts="Control+K Meta+K"
                title={t('Search workspace (Ctrl or ⌘ + K)')}
                onClick={openSearch}
              >
                <Search size={16} />
                <span>{t('Search workspace')}</span>
                <kbd>Ctrl / ⌘ K</kbd>
              </button>
            )}
          </div>
        </header>
        {(ws.error || hub.error) && (
          <div className="connection-banner" role="alert">
            <Activity size={16} />
            <span>{t(ws.error || hub.error)}</span>
            <button
              onClick={() => {
                if (ws.error)
                  void ws
                    .connect('', '')
                    .catch((reason: Error) => setError(reason.message));
                else
                  void hub
                    .refresh()
                    .catch((reason: Error) => setError(reason.message));
              }}
            >{t('Repeat') + ' '}<ArrowUpRight size={13} />
            </button>
          </div>
        )}
        {error && (
          <div className="connection-banner" role="alert">
            <span>{t(error)}</span>
            <button aria-label={t('Closing the mistake')} onClick={() => setError('')}>
              <X size={15} />
            </button>
          </div>
        )}
        <div
          className={`workspace-content ${info && view === 'chat' && session ? 'with-info' : ''}`}
        >
          <Suspense fallback={<output className="workspace-loading"><LoaderCircle className="spin" size={19} />{t('Loading up the workspace…')}</output>}>
          {listLoading && view !== 'settings' ? (
            <output className="workspace-loading">
              <LoaderCircle className="spin" size={19} />{' ' + t('Loading up the workspace…')}</output>
          ) : view === 'servers' ? (
            <MachinesPanel
              key={selectedMachine}
              onAccounts={openAccounts}
              ws={ws}
              hub={hub}
              selectedId={selectedMachine}
              onSelect={setSelectedMachine}
              onAdd={(s) => setServerForm(s || 'new')}
              onPair={() => setPair(true)}
              onNewChat={startMachineChat}
              onServices={(machineId) => navigate('services', { machineId })}
              onRemove={(m) =>
                setRemoval({ kind: 'machine', id: m.id, name: m.name })
              }
            />
          ) : view === 'approvals' ? (
            <ApprovalCenter hub={hub} machines={ws.data.servers} approvalId={approvalId}
              onOpenChat={openSession} onMcp={() => openMcp()} />
          ) : view === 'settings' ? (
            <SettingsPanel
              ws={ws}
              hub={hub}
              notifications={notifications}
              section={settingsSection}
              authorizeId={authorizeId}
              onApprovals={() => openSection('approvals')}
              onSection={(next) => {
                setAuthorizeId('');
                setSettingsSection(next);
              }}
              onMachine={(id) => {
                setSelectedMachine(id);
                navigate('servers');
              }}
            />
          ) : view === 'services' ? (
            <ServicesPanel
              key={serviceRoute.visit}
              hub={hub}
              machines={ws.data.servers}
              scope={serviceRoute.scope}
              onProject={selectProject}
              onMachines={() => openSection('servers')}
              onOpenChat={openSession}
              onNewChat={startServiceChat}
              connected={connected}
              onMachine={(id) => {
                setSelectedMachine(id);
                navigate('servers');
              }}
              onRemove={(s) =>
                setRemoval({ kind: 'service', id: s.id, name: s.name })
              }
            />
          ) : view === 'projects' ? (
            <div className="hub-page projects-page">
              <div className="page-heading">
                <div>
                  <h1>{t('Projects')}<span className="heading-count">
                      {hub.data.projects.length}
                    </span>
                  </h1>
                </div>
                {hub.data.projects.length > 0 && (
                  <button
                    className="hub-button primary"
                    disabled={!connected}
                    onClick={() => setNewProject(true)}
                  >
                    <Plus size={16} />{t('Add project')}</button>
                )}
              </div>
              {hub.data.projects.length ? (
                <div className="projects-grid">
                  {hub.data.projects.map((p) => (
                    <article className="project-card" key={p.id}>
                      <div className="project-card-heading">
                        <span className="project-icon">
                          <FolderGit2 size={22} />
                        </span>
                        <h2>{p.name}</h2>
                        <span className="connection-pill">
                          <Monitor size={12} />
                          {
                            ws.data.servers.find((m) => m.id === p.machineId)
                              ?.name
                          }
                        </span>
                      </div>
                      <div className="project-path">
                        <code>{p.path}</code>
                        <CopyButton value={p.path} />
                      </div>
                      <div className="project-links">
                        <span className="project-dialogs">
                          <MessageSquare size={14} />
                          {chatCount(
                            hub.data.sessions.filter(
                              (s) => s.projectId === p.id && !s.archived,
                            ).length,
                          )}
                        </span>
                        <button
                          type="button"
                          className="text-button project-service-link"
                          onClick={() =>
                            navigate('services', { projectId: p.id })
                          }
                        >
                          <Boxes size={14} />{' ' + t('Services')}<span>{servicesInProject(p).length}</span>
                        </button>
                        {/^https:\/\//i.test(p.repo) && (
                          <a
                            className="text-button project-repo"
                            href={p.repo}
                            target="_blank"
                            rel="noreferrer"
                          >{t('Repository') + ' '}<ArrowUpRight size={14} />
                          </a>
                        )}
                      </div>
                      <footer>
                        <button
                          className="hub-button"
                          onClick={() => selectProject(p.id)}
                        >{t('Open chat rooms')}<ChevronRight size={14} />
                        </button>
                        <button
                          type="button"
                          className="icon-button"
                          title={t('Files and Git')}
                          aria-label={t('Project files for {0}', p.name)}
                          disabled={!connected}
                          onClick={() =>
                            setBrowser({
                              id: p.id,
                              session: false,
                              mode: 'files',
                            })
                          }
                        >
                          <FolderOpen size={16} />
                        </button>
                        <ProjectActions
                          project={p}
                          onRename={() => renameProject(p)}
                          onRemove={() => removeFolder(p)}
                        />
                      </footer>
                    </article>
                  ))}
                </div>
              ) : (
                <div className="empty-state">
                  <div className="empty-icon">
                    <FolderGit2 size={30} />
                  </div>
                  <h2>{t('Add a work folder')}</h2>
                  <p>{t('The project will have its own chats with any agents.')}</p>
                  <button
                    className="hub-button primary"
                    disabled={!connected}
                    onClick={() => setNewProject(true)}
                  >
                    <Plus size={16} />{t('Add project')}</button>
                  <button
                    className="text-button"
                    disabled={!connected}
                    onClick={() => startSession(null)}
                  >{t('Start a chat without a project')}</button>
                </div>
              )}
            </div>
          ) : session ? (
            <div className="chat-split" data-console-visible={consoleVisible && !mobile}>
              <div className="chat-split-conversation" hidden={mobile && consoleVisible}>
                <AgentChat
                  key={session.id}
                  session={session}
                  project={project}
                  machine={machine}
                  machines={ws.data.servers}
                  initialCustomizeServiceId={chatCustomizationId}
                  noticeTarget={noticeTarget?.id === session.id ? noticeTarget : null}
                  onReadingLatest={setReadingLatest}
                  hub={hub}
                  onNewProject={() => setNewProject(true)}
                  onNewSession={() => startSession()}
                  onOpenSession={(fork) => openSession(fork)}
                  onAccounts={openAccounts}
                  onOpenService={(serviceId) => navigate('services', { serviceId })}
                  onOpenFile={openChatFile}
                  onOpenChanges={openChanges}
                  disabled={!connected}
                />
              </div>
              {consoleMounted && machine && (
                <section
                  className="chat-console"
                  id="chat-console"
                  aria-labelledby="chat-console-title"
                  hidden={!consoleVisible}
                >
                  <div className="chat-console-heading">
                    <Terminal size={17} aria-hidden="true" />
                    <div>
                      <h2 id="chat-console-title">{t('Console')}</h2>
                      <p title={contextPath}>
                        {machine.name} · {contextPath || t('Home folder')}
                      </p>
                    </div>
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={t('End the console session')}
                      title={t('End the console session')}
                      onClick={() => {
                        closeConsole();
                        consoleToggle.current?.focus();
                      }}
                    >
                      <X size={16} />
                    </button>
                  </div>
                  <ConsoleSession
                    key={`${session.id}:${machine.id}:${contextPath || ''}`}
                    serverId={machine.id}
                    ws={ws}
                    sessionId={session.id}
                  />
                </section>
              )}
            </div>
          ) : (
            <div className="hub-page chat-home" key={scope + String(archive)}>
              <div className="page-heading">
                <div>
                  <h1>
                    {scopeTitle}
                    {!showMachineChats && (
                      <span className="heading-count">{visible.length}</span>
                    )}
                  </h1>
                  {project ? (
                    <p className="context-path">
                      <Monitor size={12} />
                      {machine?.name} · <code>{project.path}</code>
                      <CopyButton value={project.path} />
                    </p>
                  ) : archive && visible.length > 0 ? (
                    <p>{t('Restore the chat to continue the dialogue.')}</p>
                  ) : null}
                </div>
                <div className="heading-actions">
                  {project && (
                    <button
                      type="button"
                      className="hub-button"
                      disabled={!connected}
                      onClick={() =>
                        setBrowser({
                          id: project.id,
                          session: false,
                          mode: 'files',
                        })
                      }
                    >
                      <FolderOpen size={16} />{' ' + t('Files and Git')}</button>
                  )}
                  {project && (
                    <button
                      className="hub-button"
                      onClick={() => renameProject(project)}
                    >
                      <Pencil size={14} />{t('Rename')}</button>
                  )}
                  {mobile && showCreateChat && (
                    <button
                      className="hub-button primary"
                      disabled={!connected}
                      onClick={() => startSession()}
                    >
                      <Plus size={16} />{' ' + t('New chat')}</button>
                  )}
                </div>
              </div>
              {project && (
                <ProjectServices
                  services={servicesInProject(project)}
                  machines={ws.data.servers}
                  disabled={!connected}
                  onOpen={(serviceId) =>
                    navigate('services', { projectId: project.id, serviceId })
                  }
                  onAdd={() =>
                    navigate('services', {
                      projectId: project.id,
                      create: true,
                    })
                  }
                  onAll={() => navigate('services', { projectId: project.id })}
                />
              )}
              {allChats && (
                <fieldset className="chat-source-bar">
                  <legend className="sr-only">{t('Chat source')}</legend>
                  <button
                    type="button"
                    aria-pressed={chatTab === 'panel'}
                    onClick={() => setChatTab('panel')}
                  >{t('In the panel')}</button>
                  <button
                    type="button"
                    aria-pressed={chatTab === 'machine'}
                    onClick={() => setChatTab('machine')}
                  >
                    <Monitor size={15} aria-hidden="true" />{' ' + t('On machines')}</button>
                </fieldset>
              )}
              {showMachineChats ? (
                <MachineChats
                  hub={hub}
                  machines={ws.data.servers}
                  source={machineChatSource}
                  disabled={!connected}
                  onSourceChange={setMachineChatSource}
                  onConnect={() => setPair(true)}
                  onOpened={(s) => openSession(s, undefined, 'machine')}
                />
              ) : visible.length ? (
                <div className="chat-home-list">
                  <WindowedList items={visible}>{(s) => (
                    <article key={s.id} className="chat-list-row">
                      <button onClick={() => openSession(s)}>
                        <span
                          className={`chat-row-icon ${s.status}`}
                          aria-hidden="true"
                        >
                          <AgentIcon provider={s.provider} size={18} />
                        </span>
                        <span className="chat-row-copy">
                          <strong className={notifications.unread.has(s.id) ? 'has-unread-reply' : undefined}>
                            {notifications.unread.has(s.id) && <span className="sr-only">{t('Unread answer.') + ' '}</span>}
                            {s.title}
                          </strong>
                          <small>
                            {providerNames[s.provider]} ·{' '}
                            {s.mcpConnectionName && <>MCP · {s.mcpConnectionName} · </>}
                            {hub.data.projects.find((p) => p.id === s.projectId)
                              ?.name || t('No project')}{' '}
                            ·{' '}
                            {
                              ws.data.servers.find((m) => m.id === s.machineId)
                                ?.name
                            }
                          </small>
                        </span>
                        {s.status !== 'idle' && (
                          <span className={`row-status ${s.status}`}>
                            {s.pendingRequest?.kind === 'approval' ? t('Approval required') : t(sessionLabels[s.status])}
                          </span>
                        )}
                        <time
                          dateTime={s.updatedAt}
                          title={new Date(s.updatedAt).toLocaleString(locale)}
                        >
                          {new Date(s.updatedAt).toLocaleDateString(locale, {
                            day: 'numeric',
                            month: 'short',
                          })}
                        </time>
                      </button>
                      <ChatActions
                        session={s}
                        onRename={() => renameChat(s)}
                        onMove={() => moveChat(s)}
                        onArchive={() => void archiveChat(s)}
                        onDelete={() => deleteChat(s)}
                      />
                    </article>
                  )}</WindowedList>
                </div>
              ) : project && !archive ? (
                <section
                  className="detail-card project-chat-empty"
                  aria-labelledby="project-chat-empty-title"
                >
                  <div className="project-chat-empty-copy">
                    <h2 id="project-chat-empty-title">
                      <MessageSquare size={17} aria-hidden="true" />{t('The first chat in the project')}</h2>
                    <p>{t('The agent will work in the folder of this project.')}</p>
                  </div>
                  <button
                    type="button"
                    className="hub-button primary"
                    disabled={!connected}
                    onClick={() => startSession(project.id)}
                  >
                    <SquarePen size={16} aria-hidden="true" />{t('Start chatting')}</button>
                </section>
              ) : (
                <div className="empty-state">
                  <div className="empty-icon">
                    <MessageSquare size={30} />
                  </div>
                  <h2>{archive ? t('The archive is empty') : t('Start the first chat')}</h2>
                  <p>
                    {archive
                      ? t('There will be chat rooms that you will send to the archive.')
                      : t('For a regular chat project is not necessary to create.')}
                  </p>
                  <button
                    className="hub-button primary"
                    disabled={!connected}
                    onClick={() => (archive ? openChatList() : startSession())}
                  >
                    {archive ? (
                      <ArrowLeft size={16} />
                    ) : (
                      <SquarePen size={16} />
                    )}
                    {archive ? t('Back to chats') : t('Start chatting')}
                  </button>
                  {!project && !archive && (
                    <button
                      className="text-button"
                      disabled={!connected}
                      onClick={() => setNewProject(true)}
                    >{t('Add the project work folder')}</button>
                  )}
                </div>
              )}
            </div>
          )}
          </Suspense>
          {info &&
            inConversation &&
            (mobile || consoleVisible ? (
              <Modal title={t('Chat context')} onClose={() => setInfo(false)}>
                <div className="project-inspector inspector-dialog">
                  {inspectorBody}
                </div>
              </Modal>
            ) : (
              <aside className="project-inspector">
                <div className="inspector-heading">
                  <h2>{t('Chat context')}</h2>
                  <button
                    className="icon-button"
                    aria-label={t('Close the information')}
                    onClick={() => setInfo(false)}
                  >
                    <X size={16} />
                  </button>
                </div>
                {inspectorBody}
              </aside>
            ))}
        </div>
        {!inConversation && (
          <nav className="mobile-sections" aria-label={t('Workspace sections')}>
            {[...sections, settings].map(({ id, label, icon: Icon }) => (
              <button
                type="button"
                key={id}
                aria-current={view === id ? 'page' : undefined}
                onClick={() => openSection(id)}
              >
                <Icon size={19} />
                <span>{t(label)}</span>
              </button>
            ))}
          </nav>
        )}
      </main>
      <Suspense fallback={<output className="workspace-loading"><LoaderCircle className="spin" size={18} /></output>}>
      {browser && (browser.session ? browserChat : browserProject) && (
        <WorkspaceBrowser
          key={`${browser.id}:${browserChat?.cwd || browserProject?.path || ''}`}
          api={hub.api}
          id={browser.id}
          session={browser.session}
          title={browserChat?.title || browserProject?.name || t('Working directory')}
          path={browserChat?.cwd || browserProject?.path}
          active={activeSession(browserChat)}
          machineName={
            ws.data.servers.find((m) => m.id === browserMachineId)?.name
          }
          initialMode={browser.mode}
          initialTurn={browser.turn}
          initialFile={browser.file}
          onClose={() => setBrowser(null)}
        />
      )}
      {newProject && (
        <NewProject
          hub={hub}
          machines={ws.data.servers}
          onClose={() => setNewProject(false)}
          onAddMachine={() => {
            setNewProject(false);
            setPair(true);
          }}
          onSaved={(p) => {
            setNewProject(false);
            selectProject(p.id);
            setToast(t('Project added'));
          }}
        />
      )}
      {newSession && (
        <NewSession
          hub={hub}
          projects={hub.data.projects}
          machines={ws.data.servers}
          initialProject={sessionProject || undefined}
          initialMachine={sessionMachine}
          service={sessionService?.service}
          onClose={() => setNewSession(false)}
          onAccounts={() => {
            setNewSession(false);
            openAccounts();
          }}
          onCreated={(s) => {
            setNewSession(false);
            openSession(
              s,
              sessionService?.customize ? sessionService.service.id : undefined,
            );
          }}
        />
      )}
      {serverForm && (
        <ServerForm
          ws={ws}
          existing={serverForm === 'new' ? undefined : serverForm}
          onClose={() => setServerForm(null)}
          onSaved={() => {
            setServerForm(null);
            navigate('servers');
            setToast(t('Connection saved'));
            void hub.refresh();
          }}
        />
      )}
      {pair && (
        <PairComputer
          hub={hub}
          ws={ws}
          onClose={() => setPair(false)}
          onPaired={(machineId) => {
            setPair(false);
            navigate('servers');
            if (machineId) setSelectedMachine(machineId);
            setToast(t('Computer added'));
          }}
        />
      )}
      {edit && (
        <Modal
          title={
            edit.kind === 'chat' ? t('Rename chat') : t('Rename the project')
          }
          onClose={() => setEdit(null)}
          initialFocus={editTitleInput}
        >
          <form
            className="hub-form"
            onSubmit={async (e) => {
              e.preventDefault();
              setModalBusy(true);
              setModalError('');
              try {
                await hub.mutate(
                  edit.kind === 'chat'
                    ? `/sessions/${edit.id}`
                    : `/projects/${edit.id}`,
                  edit.kind === 'chat'
                    ? { title: editTitle }
                    : { name: editTitle },
                  'PATCH',
                );
                setEdit(null);
              } catch (e) {
                setModalError((e as Error).message);
              } finally {
                setModalBusy(false);
              }
            }}
          >
            <Field label={t('Name')}>
              <input
                ref={editTitleInput}
                required
                maxLength={edit.kind === 'chat' ? 100 : 80}
                value={editTitle}
                onChange={(e) => setEditTitle(e.target.value)}
              />
            </Field>
            <ErrorText error={modalError} />
            <Submit busy={modalBusy}>{t('Save')}</Submit>
          </form>
        </Modal>
      )}
      {move && (
        <Modal
          title={t('Change chat project')}
          description={t('Chat history and agent settings are preserved. Choose a project on the same machine.')}
          onClose={() => setMove(null)}
        >
          <form
            className="hub-form"
            onSubmit={async (e) => {
              e.preventDefault();
              setModalBusy(true);
              setModalError('');
              try {
                const next = await hub.mutate<AgentSession>(
                  `/sessions/${move.id}`,
                  { projectId: moveProject || null },
                  'PATCH',
                );
                setMove(null);
                openSession(next);
                setToast(t('The chat project changed'));
              } catch (e) {
                setModalError((e as Error).message);
              } finally {
                setModalBusy(false);
              }
            }}
          >
            <Field label={t('Project')}>
              <WorkspaceSelect
                aria-label={t('Project')}
                value={moveProject}
                onValueChange={setMoveProject}
                options={[
                  { value: '', label: t('No project') },
                  ...hub.data.projects
                    .filter((p) => p.machineId === move.machineId)
                    .map((p) => ({
                      value: p.id,
                      label: `${p.name} · ${p.path}`,
                    })),
                ]}
              />
            </Field>
            <p className="hub-note">
              {moveProject
                ? t('The following messages will be executed in the folder of the selected project.')
                : t('The chat will remain in the current work folder and move to No Project.')}
            </p>
            <ErrorText error={modalError} />
            <Submit busy={modalBusy}>{t('Move chat')}</Submit>
          </form>
        </Modal>
      )}
      {removal && (
        <RemoveObject
          key={`${removal.kind}/${removal.id}`}
          target={removal}
          ws={ws}
          hub={hub}
          onClose={() => setRemoval(null)}
          onRemoved={(result) => {
            setRemoval(null);
            if (
              selectedSession &&
              result.deletedChats.includes(selectedSession)
            )
              setSelectedSession(null);
            if (result.deletedProjects.includes(scope)) setScope('loose');
            if (
              selectedMachine &&
              result.deletedMachines.includes(selectedMachine)
            )
              setSelectedMachine(null);
            setToast(t('Removed from the panel'));
          }}
        />
      )}
      {search && (
        <Modal
          title={t('Search')}
          description={t('Projects, chats, services and machines')}
          onClose={() => setSearch(false)}
        >
          <div className="command-search">
            <Search size={18} />
            <input
              ref={searchInput}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                const first = searchResults.current?.querySelector('button');
                if (!first) return;
                if (event.key === 'ArrowDown') {
                  event.preventDefault();
                  first.focus();
                }
                if (event.key === 'Enter') {
                  event.preventDefault();
                  first.click();
                }
              }}
              placeholder={t('The name or part of the name…')}
              aria-label={t('Search')}
            />
          </div>
          <div className="search-results" ref={searchResults}>
            {searchProjects.map((p) => (
              <button
                onKeyDown={focusSearchResult}
                key={p.id}
                onClick={() => {
                  setSearch(false);
                  selectProject(p.id);
                }}
              >
                <FolderGit2 size={17} />
                <span>{p.name}</span>
                <small>{t('Project')}</small>
              </button>
            ))}
            {searchChats.map((s) => (
              <button
                key={s.id}
                onKeyDown={focusSearchResult}
                onClick={() => openSession(s)}
              >
                <AgentIcon provider={s.provider} size={17} labeled={s.archived} />
                <span>{s.title}</span>
                <small>
                  {s.archived ? t('Archive') : providerNames[s.provider]}
                </small>
              </button>
            ))}
            {searchMachines.map((m) => (
              <button
                onKeyDown={focusSearchResult}
                key={m.id}
                onClick={() => {
                  setSelectedMachine(m.id);
                  setSearch(false);
                  navigate('servers');
                }}
              >
                <Server size={17} />
                <span>{m.name}</span>
                <small>{t('Machine')}</small>
              </button>
            ))}
            {searchServices.map((s) => (
              <button
                key={s.id}
                onKeyDown={focusSearchResult}
                onClick={() => {
                  setSearch(false);
                  setQuery('');
                  navigate('services', { serviceId: s.id });
                }}
              >
                <Boxes size={17} />
                <span>{s.name}</span>
                <small>{t('Service')}</small>
              </button>
            ))}
            {!searchProjects.length &&
              !searchChats.length &&
              !searchMachines.length &&
              !searchServices.length && (
                <p className="muted">{t('Nothing found')}</p>
              )}
          </div>
        </Modal>
      )}
      </Suspense>
      <Toast message={toast} onClose={closeToast} />
      {hub.ready && notifications.banners.length > 0 && (
        <ReplyBanner notices={notifications.banners} sessions={hub.data.sessions}
          onOpen={openNotice} onDismiss={notifications.dismiss} />
      )}
    </div>
  );
}
