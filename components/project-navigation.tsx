'use client';

import { useLanguage } from '@/components/language';
import { useMemo, useState } from 'react';
import {
  Archive,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderInput,
  MessageSquare,
  Info,
  FileDiff,
  MoreHorizontal,
  Pencil,
  Plus,
  Trash2,
} from 'lucide-react';
import {
  activeSession,
  providerNames,
  type AgentSession,
  type HubProject,
} from '@/lib/hub';
import type { Server } from '@/lib/domain';
import { AgentIcon } from './agent-icon';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from './ui/dropdown-menu';

const visibleChatLimit = 4;

export function ChatActions({
  session,
  onRename,
  onMove,
  onArchive,
  onDelete,
  onInfo,
  onChanges,
}: {
  session: AgentSession;
  onRename: () => void;
  onMove: () => void;
  onArchive: () => void;
  onDelete: () => void;
  onInfo?: () => void;
  onChanges?: () => void;
}) {
  const { t } = useLanguage();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        className="icon-button chat-actions-trigger"
        aria-label={t('Actions for chat {0}', session.title)}
      >
        <MoreHorizontal size={15} />
      </DropdownMenuTrigger>
      <DropdownMenuContent className="workspace-menu" align="end">
        {onChanges && (
          <DropdownMenuItem onClick={onChanges}>
            <FileDiff />{t('Chat changes')}</DropdownMenuItem>
        )}
        {onInfo && (
          <DropdownMenuItem onClick={onInfo}>
            <Info />{t('Chat context')}</DropdownMenuItem>
        )}
        <DropdownMenuItem onClick={onRename} disabled={activeSession(session)}>
          <Pencil />{t('Rename')}</DropdownMenuItem>
        <DropdownMenuItem onClick={onMove} disabled={activeSession(session)}>
          <FolderInput />{t('Move the project')}</DropdownMenuItem>
        <DropdownMenuItem onClick={onArchive} disabled={activeSession(session)}>
          <Archive />
          {session.archived ? t('Restore chat') : t('Archive chat')}
        </DropdownMenuItem>
        <DropdownMenuItem
          onClick={onDelete}
          variant="destructive"
          disabled={activeSession(session)}
        >
          <Trash2 />{t('Delete the chat')}</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function ProjectActions({
  project,
  onRename,
  onRemove,
}: {
  project: HubProject;
  onRename: () => void;
  onRemove: () => void;
}) {
  const { t } = useLanguage();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        className="icon-button"
        aria-label={t('Actions for project {0}', project.name)}
      >
        <MoreHorizontal size={14} />
      </DropdownMenuTrigger>
      <DropdownMenuContent className="workspace-menu" align="end">
        <DropdownMenuItem onClick={onRename}>
          <Pencil />{t('Rename the project')}</DropdownMenuItem>
        <DropdownMenuItem variant="destructive" onClick={onRemove}>
          <Trash2 />{t('Delete the project')}</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function ProjectNavigation({
  projects,
  sessions,
  unread,
  machines,
  selectedSession,
  scope,
  archive,
  disabled,
  onToggleArchive,
  onNewProject,
  onNewChat,
  onSelectProject,
  onOpenSession,
  onRename,
  onMove,
  onArchive,
  onRenameProject,
  onRemoveProject,
  onDeleteChat,
}: {
  projects: HubProject[];
  sessions: AgentSession[];
  unread: Set<string>;
  machines: Server[];
  selectedSession: string | null;
  scope: string;
  archive: boolean;
  disabled: boolean;
  onToggleArchive: () => void;
  onNewProject: () => void;
  onNewChat: (id: string | null) => void;
  onSelectProject: (id: string | null) => void;
  onOpenSession: (s: AgentSession) => void;
  onRename: (s: AgentSession) => void;
  onMove: (s: AgentSession) => void;
  onArchive: (s: AgentSession) => void;
  onRenameProject: (p: HubProject) => void;
  onRemoveProject: (p: HubProject) => void;
  onDeleteChat: (s: AgentSession) => void;
}) {
  const { t } = useLanguage();
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [expandedChats, setExpandedChats] = useState<Set<string>>(new Set());
  const byProject = useMemo(() => {
    const groups = new Map<string | null, AgentSession[]>();
    for (const chat of sessions) {
      if (!!chat.archived !== archive) continue;
      const key = chat.projectId || null;
      const group = groups.get(key);
      if (group) group.push(chat);
      else groups.set(key, [chat]);
    }
    return groups;
  }, [archive, sessions]);
  const selectedProject = sessions.find(
    (s) => s.id === selectedSession,
  )?.projectId;
  const [previousSession, setPreviousSession] = useState(selectedSession);
  const [previousProject, setPreviousProject] = useState(selectedProject);
  if (
    selectedSession !== previousSession ||
    selectedProject !== previousProject
  ) {
    setPreviousSession(selectedSession);
    setPreviousProject(selectedProject);
    if (selectedProject && collapsed.has(selectedProject)) {
      const next = new Set(collapsed);
      next.delete(selectedProject);
      setCollapsed(next);
    }
  }
  function toggle(id: string) {
    setCollapsed((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  function chatList(projectId: string | null, emptyLabel: string) {
    const items = byProject.get(projectId) || [];
    const listKey = `${archive}:${projectId ?? 'loose'}`;
    const showAll =
      expandedChats.has(listKey) ||
      items.findIndex((s) => s.id === selectedSession) >= visibleChatLimit;
    const visible = showAll ? items : items.slice(0, visibleChatLimit);

    return (
      <div className="tree-project-chats">
        {!items.length && <p className="tree-empty">{emptyLabel}</p>}
        {visible.map((s) => {
          const title = s.title || t('Untitled chat');
          const machineName = projectId
            ? undefined
            : machines.find((m) => m.id === s.machineId)?.name;
          const details = [providerNames[s.provider], machineName, s.mcpConnectionName && 'MCP · ' + s.mcpConnectionName]
            .filter(Boolean)
            .join(' · ');
          return (
            <div
              className={`tree-chat-row ${s.id === selectedSession ? 'selected' : ''}`}
              key={s.id}
            >
              <button
                className="tree-chat-main"
                aria-current={s.id === selectedSession ? 'page' : undefined}
                title={`${title} · ${details}`}
                onClick={() => onOpenSession(s)}
              >
                <span className="tree-agent-mark" aria-hidden="true">
                  <AgentIcon provider={s.provider} size={15} />
                  <i className={`session-dot ${s.status}`} />
                </span>
                <strong
                  className={unread.has(s.id) ? 'has-unread-reply' : undefined}
                >
                  {unread.has(s.id) && (
                    <span className="sr-only">{t('Unread answer.') + ' '}</span>
                  )}
                  {title}
                </strong>
                <span className="sr-only">
                  {details}
                  {s.status === 'approval' &&
                    ' · ' +
                      (s.pendingRequest?.kind === 'approval'
                        ? t('I need confirmation')
                        : t("The agent's waiting for an answer"))}
                </span>
              </button>
              <ChatActions
                session={s}
                onRename={() => onRename(s)}
                onMove={() => onMove(s)}
                onArchive={() => onArchive(s)}
                onDelete={() => onDeleteChat(s)}
              />
            </div>
          );
        })}
        {visible.length < items.length && (
          <button
            type="button"
            className="tree-chat-more"
            onClick={() =>
              setExpandedChats((previous) => new Set(previous).add(listKey))
            }
          >
            {t('Show more')}
          </button>
        )}
      </div>
    );
  }
  return (
    <div className="project-tree">
      <div className="sidebar-section-heading">
        <span>{archive ? t('CHAT ARCHIVE') : t('PROJECTS AND CHATS')}</span>
        <div>
          <button
            className={`icon-button ${archive ? 'is-active' : ''}`}
            aria-label={
              archive ? t('Show active chats') : t('Show the chat archive')
            }
            onClick={onToggleArchive}
          >
            <Archive size={14} />
          </button>
          <button
            className="icon-button"
            aria-label={t('Add project')}
            disabled={disabled}
            onClick={onNewProject}
          >
            <Plus size={15} />
          </button>
        </div>
      </div>
      {projects.map((p) => {
        const machineName = machines.find((m) => m.id === p.machineId)?.name;
        return (
          <section className="tree-project" key={p.id}>
            <div
              className={`tree-project-heading ${scope === p.id ? 'selected' : ''}`}
            >
              <button
                className="tree-collapse"
                aria-label={t(
                  '{0} project {1}',
                  collapsed.has(p.id) ? t('Deploy') : t('Swerve'),
                  p.name,
                )}
                aria-expanded={!collapsed.has(p.id)}
                onClick={() => toggle(p.id)}
              >
                {collapsed.has(p.id) ? (
                  <ChevronRight size={13} />
                ) : (
                  <ChevronDown size={13} />
                )}
              </button>
              <button
                className="tree-project-name"
                onClick={() => onSelectProject(p.id)}
                title={[p.name, machineName, p.path]
                  .filter(Boolean)
                  .join(' · ')}
              >
                <Folder size={15} />
                <span className="tree-project-label">
                  <span>{p.name}</span>
                  {machineName && (
                    <span className="tree-project-machine">{machineName}</span>
                  )}
                </span>
              </button>
              <button
                className="icon-button"
                aria-label={t('New chat in {0}', p.name)}
                disabled={disabled || archive}
                onClick={() => onNewChat(p.id)}
              >
                <Plus size={14} />
              </button>
              <ProjectActions
                project={p}
                onRename={() => onRenameProject(p)}
                onRemove={() => onRemoveProject(p)}
              />
            </div>
            {!collapsed.has(p.id) &&
              chatList(
                p.id,
                archive ? t('No archive chats') : t('No chats yet'),
              )}
          </section>
        );
      })}
      {!projects.length && (
        <p className="sidebar-empty">
          {t('Add a work folder,')}
          <br />
          {t('to put her chats together.')}
        </p>
      )}
      <section className="tree-project loose-chats">
        <div
          className={`tree-project-heading ${scope === 'loose' ? 'selected' : ''}`}
        >
          <button
            className="tree-collapse"
            aria-label={t('Turn off or deploy chats without a project')}
            aria-expanded={!collapsed.has('loose')}
            onClick={() => toggle('loose')}
          >
            {collapsed.has('loose') ? (
              <ChevronRight size={13} />
            ) : (
              <ChevronDown size={13} />
            )}
          </button>
          <button
            className="tree-project-name"
            onClick={() => onSelectProject(null)}
          >
            <MessageSquare size={15} />
            <span>{t('No project')}</span>
          </button>
          <button
            className="icon-button"
            disabled={disabled || archive}
            aria-label={t('New chat without a project')}
            onClick={() => onNewChat(null)}
          >
            <Plus size={14} />
          </button>
        </div>
        {!collapsed.has('loose') &&
          chatList(
            null,
            archive
              ? t('Archive is empty')
              : t('Start a chat outside a project'),
          )}
      </section>
    </div>
  );
}
