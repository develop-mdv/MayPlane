'use client';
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
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        className="icon-button chat-actions-trigger"
        aria-label={`Действия с чатом: ${session.title}`}
      >
        <MoreHorizontal size={15} />
      </DropdownMenuTrigger>
      <DropdownMenuContent className="workspace-menu" align="end">
        {onChanges && (
          <DropdownMenuItem onClick={onChanges}>
            <FileDiff />
            Изменения в чате
          </DropdownMenuItem>
        )}
        {onInfo && (
          <DropdownMenuItem onClick={onInfo}>
            <Info />
            Контекст чата
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onClick={onRename} disabled={activeSession(session)}>
          <Pencil />
          Переименовать
        </DropdownMenuItem>
        <DropdownMenuItem onClick={onMove} disabled={activeSession(session)}>
          <FolderInput />
          Переместить в проект
        </DropdownMenuItem>
        <DropdownMenuItem onClick={onArchive} disabled={activeSession(session)}>
          <Archive />
          {session.archived ? 'Восстановить чат' : 'Архивировать чат'}
        </DropdownMenuItem>
        <DropdownMenuItem
          onClick={onDelete}
          variant="destructive"
          disabled={activeSession(session)}
        >
          <Trash2 />
          Удалить чат
        </DropdownMenuItem>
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
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        className="icon-button"
        aria-label={`Действия с проектом ${project.name}`}
      >
        <MoreHorizontal size={14} />
      </DropdownMenuTrigger>
      <DropdownMenuContent className="workspace-menu" align="end">
        <DropdownMenuItem onClick={onRename}>
          <Pencil />
          Переименовать проект
        </DropdownMenuItem>
        <DropdownMenuItem variant="destructive" onClick={onRemove}>
          <Trash2 />
          Удалить проект
        </DropdownMenuItem>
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
              {unread.has(s.id) && <span className="sr-only">Непрочитанный ответ. </span>}
              {s.title || 'Чат без названия'}
            </strong>
            <small>
              {providerNames[s.provider]} ·{' '}
              {machines.find((m) => m.id === s.machineId)?.name || 'Машина'}
              {s.status === 'approval' && (
                <span className="sr-only">
                  {s.pendingRequest?.kind === 'approval' ? '. Нужно подтверждение' : '. Агент ждёт ответа'}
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
        <span>{archive ? 'АРХИВ ЧАТОВ' : 'ПРОЕКТЫ И ЧАТЫ'}</span>
        <div>
          <button
            className={`icon-button ${archive ? 'is-active' : ''}`}
            aria-label={
              archive ? 'Показать активные чаты' : 'Показать архив чатов'
            }
            onClick={onToggleArchive}
          >
            <Archive size={14} />
          </button>
          <button
            className="icon-button"
            aria-label="Добавить проект"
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
              aria-label={`${collapsed.has(p.id) ? 'Развернуть' : 'Свернуть'} проект ${p.name}`}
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
              aria-label={`Новый чат в проекте ${p.name}`}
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
                  {archive ? 'Нет архивных чатов' : 'Пока нет чатов'}
                </p>
              )}
            </div>
          )}
        </section>
      ))}
      {!projects.length && (
        <p className="sidebar-empty">
          Добавьте рабочую папку,
          <br />
          чтобы собрать её чаты вместе.
        </p>
      )}
      <section className="tree-project loose-chats">
        <div
          className={`tree-project-heading ${scope === 'loose' ? 'selected' : ''}`}
        >
          <button
            className="tree-collapse"
            aria-label="Свернуть или развернуть чаты без проекта"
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
            <span>Без проекта</span>
          </button>
          <button
            className="icon-button"
            disabled={disabled || archive}
            aria-label="Новый чат без проекта"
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
                {archive ? 'Архив пуст' : 'Можно начать с обычного чата'}
              </p>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
