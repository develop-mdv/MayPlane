'use client';

import { useLanguage } from '@/components/language';
import { useState } from 'react';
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
  const selectedProject = sessions.find(
    (s) => s.id === selectedSession,
  )?.projectId;
  const [previousSession, setPreviousSession] = useState(selectedSession);
  const [previousProject, setPreviousProject] = useState(selectedProject);
  if (selectedSession !== previousSession || selectedProject !== previousProject) {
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
  function chats(projectId: string | null) {
    return sessions.filter(
      (s) => (s.projectId || null) === projectId && !!s.archived === archive,
    );
  }
  function rows(items: AgentSession[]) {
    return items.map((s) => (
      <div
        className={`tree-chat-row ${s.id === selectedSession ? 'selected' : ''}`}
        key={s.id}
      >
        <button className="tree-chat-main" aria-labelledby={`chat-label-${s.id}`} onClick={() => onOpenSession(s)}>
          <span className="tree-agent-mark">
            <AgentIcon provider={s.provider} />
            <i className={`session-dot ${s.status}`} aria-hidden="true" />
          </span>
          <span id={`chat-label-${s.id}`}>
            <strong className={unread.has(s.id) ? 'has-unread-reply' : undefined}>
              {unread.has(s.id) && <span className="sr-only">{t('Unread answer.') + ' '}</span>}
              {s.title || t('Untitled chat')}
            </strong>
            <small>
              {providerNames[s.provider]} ·{' '}
              {machines.find((m) => m.id === s.machineId)?.name || t('Machine')}
              {s.status === 'approval' && (
                <span className="sr-only">
                  {s.pendingRequest?.kind === 'approval' ? t('I need confirmation') : t('The agent\'s waiting for an answer')}
                </span>
              )}
            </small>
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
    ));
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
      {projects.map((p) => (
        <section className="tree-project" key={p.id}>
          <div
            className={`tree-project-heading ${scope === p.id ? 'selected' : ''}`}
          >
            <button
              className="tree-collapse"
              aria-label={t('{0} project {1}', collapsed.has(p.id) ? t('Deploy') : t('Swerve'), p.name)}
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
              title={`${p.path} · ${machines.find((m) => m.id === p.machineId)?.name}`}
            >
              <Folder size={15} />
              <span>{p.name}</span>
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
          {!collapsed.has(p.id) && (
            <div className="tree-project-chats">
              {chats(p.id).length ? (
                rows(chats(p.id))
              ) : (
                <p className="tree-empty">
                  {archive ? t('No archive chats') : t('No chats yet')}
                </p>
              )}
            </div>
          )}
        </section>
      ))}
      {!projects.length && (
        <p className="sidebar-empty">{t('Add a work folder,')}<br />{t('to put her chats together.')}</p>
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
        {!collapsed.has('loose') && (
          <div className="tree-project-chats">
            {chats(null).length ? (
              rows(chats(null))
            ) : (
              <p className="tree-empty">
                {archive ? t('Archive is empty') : t('Start a chat outside a project')}
              </p>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
