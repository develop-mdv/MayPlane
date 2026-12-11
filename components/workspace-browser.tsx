'use client';

import { useLanguage } from '@/components/language';
import { WorkspaceSelect } from './workspace-select';
import { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  File,
  FileDiff,
  Folder,
  FolderOpen,
  GitBranch,
  RefreshCw,
  Search,
} from 'lucide-react';
import {
  pathJoin,
  type AgentChangeReport,
  type AgentEdit,
  type ChangeTurn,
  type DirectoryPage,
  type FileEntry,
  type FilePreview,
  type GitFile,
  type GitPatch,
  type GitStatus,
  type Patch,
  type WorkspaceApi,
  type WorkspaceFilePreview,
  type WorkspaceFileReference,
  type WorkspaceMode,
} from '@/lib/workspace-files';
import {
  beforeAfterRows,
  codeLineLimit,
  patchFiles,
  textLines,
  unifiedRows,
  wholeFileRows,
} from '@/lib/workspace-diff';
import { CopyButton, Modal } from './hub-ui';
import { ReadStatus, useWorkspaceRead } from './workspace-read';
import { WorkspaceMedia } from './workspace-media';

type PaneProps = { api: WorkspaceApi; endpoint: string; revision: number };
type TreeProps = PaneProps & {
  path: string;
  selected: string | null;
  revealed?: string;
  onSelect: (path: string) => void;
};

function TreeItem({ entry, ...props }: TreeProps & { entry: FileEntry }) {
  const { path, selected, onSelect, revealed } = props;
  const [open, setOpen] = useState(
    () => revealed?.startsWith(path + '/') ?? false,
  );
  if (entry.kind === 'file')
    return (
      <button
        type="button"
        className="file-row"
        title={path}
        aria-pressed={selected === path}
        onClick={() => onSelect(path)}
      >
        <File size={15} />
        <span>{entry.name}</span>
      </button>
    );
  return (
    <div>
      <button
        type="button"
        className="file-row"
        title={path}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        {open ? (
          <FolderOpen size={15} className="files-folder-icon" />
        ) : (
          <Folder size={15} className="files-folder-icon" />
        )}
        <span>{entry.name}</span>
      </button>
      {open && (
        <div className="tree-children">
          <TreeDirectory {...props} />
        </div>
      )}
    </div>
  );
}

function TreeDirectory({
  offset = 0,
  ...props
}: TreeProps & { offset?: number }) {
  const { t } = useLanguage();
  const { api, endpoint, path, revision, revealed } = props;
  const prefix = path ? path + '/' : '';
  const reveal = revealed?.startsWith(prefix)
    ? revealed.slice(prefix.length).split('/')[0]
    : undefined;
  const list = useWorkspaceRead<DirectoryPage>(
    api,
    `${endpoint}/tree`,
    { path, offset, reveal },
    revision,
  );
  const [more, setMore] = useState<number | null>(null);
  return (
    <div className="tree-directory" aria-busy={list.loading}>
      <ReadStatus loading={list.loading && !list.data} error={list.error} />
      {list.data?.entries.map((entry) => (
        <TreeItem
          key={entry.name}
          {...props}
          entry={entry}
          path={pathJoin(path, entry.name)}
        />
      ))}
      {list.data?.entries.length === 0 && offset === 0 && (
        <p className="files-note">{t('There are no files or folders to view.')}</p>
      )}
      {more !== null ? (
        <TreeDirectory {...props} offset={more} />
      ) : (
        list.data?.next != null && (
          <button
            type="button"
            className="text-button tree-more"
            onClick={() => setMore(list.data?.next ?? null)}
          >{t('Show more')}</button>
        )
      )}
      {offset === 0 && list.data?.limited && (
        <p className="files-note">{t('Part of a large catalogue is shown.')}</p>
      )}
    </div>
  );
}

function FileText({
  value,
  added = false,
  line,
}: {
  value: FilePreview;
  added?: boolean;
  line?: number;
}) {
  const { t, locale } = useLanguage();
  const targetLine = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    targetLine.current?.scrollIntoView({ block: 'center', inline: 'nearest' });
  }, [value, line]);
  if (value.kind === 'binary')
    return (
      <p className="files-note">{t('Binary file ·') + ' '}{new Intl.NumberFormat(locale).format(value.size)}{' ' + t('bytes. Text preview unavailable.')}</p>
    );
  if (added)
    return value.text ? (
      <DiffRows
        rows={wholeFileRows(value.text, 'add')}
        truncated={value.truncated}
      />
    ) : (
      <p className="files-note">{t('New empty file.')}</p>
    );
  const lines = textLines(value.text);
  const start =
    line && line <= lines.length && line > codeLineLimit ? line - 20 : 0;
  const visible = lines.slice(start, start + codeLineLimit);
  if (!visible.length) return <p className="files-note">{t('Empty file.')}</p>;
  return (
    <>
      {(value.truncated || lines.length > codeLineLimit) && (
        <p className="files-note">{t('Part of the file is shown.')}</p>
      )}
      {!!line && line > lines.length && (
        <p className="files-note">{t('Line') + ' '}{line}{' ' + t('inaccessible in preview.')}</p>
      )}
      <div className="file-source">
        <pre aria-hidden="true" className="file-line-numbers">
          {visible.map((_, index) => start + index + 1).join('\n')}
        </pre>
        <pre aria-label={t('File contents')}>
          {line && line > start && line <= start + visible.length ? (
            <>
              {visible
                .slice(0, line - start - 1)
                .map((text) => (text || ' ') + '\n')
                .join('')}
              <span className="file-line-target" ref={targetLine}>
                {visible[line - start - 1] || ' '}
              </span>
              {visible
                .slice(line - start)
                .map((text) => '\n' + (text || ' '))
                .join('')}
            </>
          ) : (
            visible.map((text) => text || ' ').join('\n')
          )}
        </pre>
      </div>
    </>
  );
}

function PreviewHeader({
  path,
  onBack,
  title = path,
}: {
  path: string;
  onBack: () => void;
  title?: string;
}) {
  const { t } = useLanguage();
  return (
    <div className="file-preview-title">
      <button
        type="button"
        className="icon-button files-back"
        aria-label={t('Back to the list')}
        onClick={onBack}
      >
        <ArrowLeft size={16} />
      </button>
      <code title={title}>{title}</code>
      <CopyButton value={path} label={t('Copy path to file')} />
    </div>
  );
}

function FilesPane({
  initialFile,
  ...props
}: PaneProps & { initialFile?: WorkspaceFileReference }) {
  const { t } = useLanguage();
  const [selected, setSelected] = useState<WorkspaceFileReference | null>(
    initialFile ?? null,
  );
  const { api, endpoint, revision } = props;
  const file = useWorkspaceRead<WorkspaceFilePreview>(
    api,
    selected ? `${endpoint}/file` : null,
    { path: selected?.path, media: true },
    revision,
  );
  return (
    <div className="workspace-file-pane" data-preview={!!selected}>
      <div className="files-sidebar" aria-label={t('File tree')}>
        <div className="files-sidebar-title">
          <FolderOpen size={15} />{' ' + t('Working directory')}</div>
        <TreeDirectory
          {...props}
          path=""
          selected={selected?.path ?? null}
          revealed={initialFile?.path}
          onSelect={(path) => setSelected({ path })}
        />
      </div>
      <div className="files-preview">
        {selected ? (
          <>
            <PreviewHeader
              path={selected.path}
              onBack={() => setSelected(null)}
            />
            <ReadStatus
              loading={file.loading && file.data?.kind !== 'text'}
              error={file.error}
            />
            {!file.loading && file.data?.kind === 'media' && (
              <WorkspaceMedia
                key={selected.path}
                value={file.data}
                name={selected.path.split('/').at(-1)!}
              />
            )}
            {file.data && file.data.kind !== 'media' && (
              <FileText value={file.data} line={selected.line} />
            )}
          </>
        ) : (
          <PaneEmpty icon="file">{t('Select a file in the tree to view its contents.')}</PaneEmpty>
        )}
      </div>
    </div>
  );
}

function DiffRows({
  rows,
  truncated,
}: {
  rows: ReturnType<typeof unifiedRows>;
  truncated?: boolean;
}) {
  const { t } = useLanguage();
  return (
    <>
      {(truncated || rows.length > codeLineLimit) && (
        <p className="files-note">{t('Part of the change is shown.')}</p>
      )}
      {rows.length ? (
        <div className="diff-rows" aria-label={t('Comparison of lines')}>
          {rows.slice(0, codeLineLimit).map((row, i) => (
            <div key={i} className={`diff-line diff-${row.kind}`}>
              <span className="diff-number" aria-hidden="true">
                {row.old}
              </span>
              <span className="diff-number" aria-hidden="true">
                {row.new}
              </span>
              <span
                className="diff-symbol"
                aria-label={
                  row.kind === 'add'
                    ? t('Added')
                    : row.kind === 'delete'
                      ? t('Deleted')
                      : undefined
                }
              >
                {row.kind === 'add' ? '+' : row.kind === 'delete' ? '−' : ''}
              </span>
              <code>{row.text || ' '}</code>
            </div>
          ))}
        </div>
      ) : (
        <p className="files-note">{t('No line changes.')}</p>
      )}
    </>
  );
}

function DiffText({ patch, kind }: { patch: Patch; kind?: AgentEdit['kind'] }) {
  const rows = unifiedRows(patch.text);
  const rawFile =
    kind &&
    kind !== 'update' &&
    !rows.some((row) => /^(?:diff --git |@@ |--- |\+\+\+ )/.test(row.text));
  return (
    <DiffRows
      rows={rawFile ? wholeFileRows(patch.text, kind) : rows}
      truncated={patch.truncated}
    />
  );
}

function PaneEmpty({
  children,
  icon = 'diff',
}: {
  children: string;
  icon?: 'file' | 'diff';
}) {
  const Icon = icon === 'file' ? File : FileDiff;
  return (
    <div className="files-pane-empty">
      <Icon size={29} />
      <p>{children}</p>
    </div>
  );
}

function Filter({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}) {
  const { t } = useLanguage();
  return (
    <div className="files-filter">
      <Search size={14} />
      <input
        type="search"
        aria-label={t('Filter along the way')}
        placeholder={t('Filter along the way')}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  );
}

function ChangeRow({
  path,
  old,
  status,
  pressed,
  onClick,
}: {
  path: string;
  old?: string;
  status: string;
  pressed: boolean;
  onClick: () => void;
}) {
  const { t } = useLanguage();
  const title = old ? `${old} → ${path}` : path;
  return (
    <button
      type="button"
      className="file-row change-row"
      title={title}
      aria-pressed={pressed}
      onClick={onClick}
    >
      <span className="changed-path">
        {path}
        {old && <small>{t('from') + ' '}{old}</small>}
      </span>
      <span className="file-status" data-status={status}>
        {status}
      </span>
    </button>
  );
}

const gitMissing = (reason: 'no-git' | 'not-repo') =>
  reason === 'no-git'
    ? 'The selected machine does not have Git installed or is not available from PATH.'
    : 'This work folder is not in the Git repository.';

function GitDiff({ value }: { value: GitPatch }) {
  const { t } = useLanguage();
  if ('reason' in value)
    return <p className="files-note">{t(gitMissing(value.reason))}</p>;
  return (
    <>
      {value.staged && (
        <section className="diff-block">
          <h3>{t('In the index')}</h3>
          <DiffText patch={value.staged} />
        </section>
      )}
      {value.working && (
        <section className="diff-block">
          <h3>{t('In a working copy')}</h3>
          <DiffText patch={value.working} />
        </section>
      )}
      {value.untracked && (
        <section className="diff-block">
          <h3>{t('New file')}</h3>
          <FileText value={value.untracked} added />
        </section>
      )}
      {!value.staged && !value.working && !value.untracked && (
        <p className="files-note">{t('The changes have already disappeared from the working copy or are available only as Git metadata.')}</p>
      )}
    </>
  );
}

function gitCode(entry: GitFile) {
  if (entry.status === '??') return 'A';
  if (['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'].includes(entry.status))
    return 'U';
  return entry.status.trim();
}

function GitPane({ api, endpoint, revision }: PaneProps) {
  const { t } = useLanguage();
  const [selected, setSelected] = useState<string | null>(null),
    [query, setQuery] = useState('');
  const status = useWorkspaceRead<GitStatus>(
    api,
    `${endpoint}/git`,
    {},
    revision,
  );
  const git = status.data && 'files' in status.data ? status.data : null;
  const entry =
    git?.files.find((file) => file.path === selected) || git?.files[0];
  const patch = useWorkspaceRead<GitPatch>(
    api,
    entry ? `${endpoint}/patch` : null,
    { path: entry?.path, oldPath: entry?.oldPath },
    revision,
  );
  const matches = git?.files.filter((item) =>
    `${item.path} ${item.oldPath || ''}`
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  );
  return (
    <div className="workspace-files-content">
      <p className="files-view-note">{t('All uncommitted changes to this folder, including manual edits.')}</p>
      <div
        className="workspace-file-pane"
        data-preview={!!selected && entry?.path === selected}
      >
        <div className="files-sidebar" aria-label={t('Modified Git files')}>
          <div className="files-sidebar-title">
            <GitBranch size={15} />{' ' + t('Git files')}{' '}
            {git ? (
              <span>
                {git.files.length}
                {git.limited ? '+' : ''}
              </span>
            ) : null}
          </div>
          <ReadStatus
            loading={status.loading && !status.data}
            error={status.error}
          />
          {!!git?.files.length && <Filter value={query} onChange={setQuery} />}
          {matches?.map((item) => (
            <ChangeRow
              key={item.path + ':' + item.status}
              path={item.path}
              old={item.oldPath}
              status={gitCode(item)}
              pressed={entry?.path === item.path}
              onClick={() => setSelected(item.path)}
            />
          ))}
          {matches?.length === 0 && !!git?.files.length && (
            <p className="files-note">{t('No files found.')}</p>
          )}
          {git?.limited && (
            <p className="files-note">{t('Part of the Git list is shown.')}</p>
          )}
          {status.data &&
            ('reason' in status.data || !status.data.files.length) && (
              <p className="files-note files-mobile-message">
                {'reason' in status.data
                  ? t(gitMissing(status.data.reason))
                  : t('No uncommitted changes.')}
              </p>
            )}
        </div>
        <div className="files-preview">
          {entry ? (
            <>
              <PreviewHeader
                path={entry.path}
                title={
                  entry.oldPath
                    ? `${entry.oldPath} → ${entry.path}`
                    : entry.path
                }
                onBack={() => setSelected(null)}
              />
              <ReadStatus
                loading={patch.loading && !patch.data}
                error={patch.error}
              />
              {patch.data && <GitDiff value={patch.data} />}
            </>
          ) : (
            <PaneEmpty>
              {status.data && 'reason' in status.data
                ? t(gitMissing(status.data.reason))
                : git
                  ? t('No uncommitted changes.')
                  : t('Here you will see a comparison after reading Git.')}
            </PaneEmpty>
          )}
        </div>
      </div>
    </div>
  );
}

function agentReportFiles(report?: AgentChangeReport) {
  if (!report) return [];
  const reported = report.aggregate
    ? patchFiles(report.aggregate)
    : report.edits;
  if (!report.workspaceEdits?.length) return reported;
  const windows = /^[a-z]:[\\/]/i.test(report.cwd);
  const normalize = (path: string) =>
    (windows ? path.replaceAll('\\', '/').toLowerCase() : path).replace(
      /^\.\//,
      '',
    );
  const root = normalize(report.cwd).replace(/\/+$/, '') + '/';
  const key = (path: string) => {
    const normalized = normalize(path);
    return normalized.startsWith(root)
      ? normalized.slice(root.length)
      : normalized;
  };
  const edits = new Map(
    report.workspaceEdits.map((edit) => [key(edit.path), edit]),
  );
  for (const edit of reported) {
    const path = key(edit.path);
    const compared = edits.get(path);
    if (!compared || compared.previewUnavailable) edits.set(path, edit);
  }
  return [...edits.values()];
}

const noAgentChanges =
  'There are no edits saved yet. They will appear after a request that changes the files.';

function AgentPane({
  api,
  endpoint,
  revision,
  initialTurn,
}: PaneProps & { initialTurn?: string }) {
  const { t, locale } = useLanguage();
  const [requestedTurn, setRequestedTurn] = useState(initialTurn);
  const [selection, setSelection] = useState<{ turn: string; edit: string }>();
  const turns = useWorkspaceRead<{ turns: ChangeTurn[] }>(
    api,
    endpoint,
    undefined,
    revision,
  );
  const turn =
    turns.data?.turns.find((item) => item.id === requestedTurn) ||
    turns.data?.turns[0];
  const report = useWorkspaceRead<AgentChangeReport>(
    api,
    turn ? `${endpoint}/${turn.id}` : null,
    undefined,
    revision,
  );
  const payload = report.data;
  const files = agentReportFiles(payload);
  const explicit = selection?.turn === turn?.id ? selection?.edit : undefined;
  const current = files.find((edit) => edit.id === explicit) || files[0];
  return (
    <div className="workspace-files-content">
      <p className="files-view-note">{t('Changes to the work folder during the request, including those made through commands.')}</p>
      {turn && (
        <div className="files-turn-picker">
          <label>{t('Request')}{' '}
            <WorkspaceSelect
              aria-label={t('Request')}
              value={turn.id}
              onValueChange={setRequestedTurn}
              options={(turns.data?.turns || []).map((item) => ({
                value: item.id,
                label: `${new Date(item.at).toLocaleString(locale, { dateStyle: 'short', timeStyle: 'short' })} · ${item.title || t('Agent request')}`,
              }))}
            />
          </label>
          <code title={turn.cwd}>{turn.cwd}</code>
        </div>
      )}
      <div
        className="workspace-file-pane"
        data-preview={!!explicit && current?.id === explicit}
      >
        <div
          className="files-sidebar"
          aria-label={t('Files modified during the request')}
        >
          <div className="files-sidebar-title">
            <FileDiff size={15} />{' ' + t('Changes')}{' '}
            {files.length > 0 && <span>{files.length}</span>}
          </div>
          <ReadStatus
            loading={
              (turns.loading && !turns.data) || (report.loading && !payload)
            }
            error={turns.error || report.error}
          />
          {files.map((edit) => (
            <ChangeRow
              key={edit.id}
              path={edit.path}
              old={edit.move}
              status={
                edit.move
                  ? 'R'
                  : edit.kind === 'add'
                    ? 'A'
                    : edit.kind === 'delete'
                      ? 'D'
                      : 'M'
              }
              pressed={current?.id === edit.id}
              onClick={() => {
                if (turn) setSelection({ turn: turn.id, edit: edit.id });
              }}
            />
          ))}
          {payload?.limited && (
            <p className="files-note">{t('Part of the edits to this request have been retained.')}</p>
          )}
          {turns.data?.turns.length === 0 && (
            <p className="files-note files-mobile-message">{t(noAgentChanges)}</p>
          )}
        </div>
        <div className="files-preview">
          {current ? (
            <>
              <PreviewHeader
                path={current.path}
                title={
                  current.move
                    ? `${current.move} → ${current.path}`
                    : current.path
                }
                onBack={() => setSelection(undefined)}
              />
              {current.previewUnavailable ? (
                <p className="files-note">{t('The panel recorded the change in the file. Strip comparison is not available.')}</p>
              ) : current.patch ? (
                <DiffText patch={current.patch} kind={current.kind} />
              ) : (
                <DiffRows
                  rows={beforeAfterRows(
                    current.before?.text ?? '',
                    current.after?.text ?? '',
                  )}
                  truncated={
                    current.before?.truncated || current.after?.truncated
                  }
                />
              )}
            </>
          ) : (
            <PaneEmpty>
              {turns.data?.turns.length === 0
                ? t(noAgentChanges)
                : t('There will be a comparison for the selected request.')}
            </PaneEmpty>
          )}
        </div>
      </div>
    </div>
  );
}

export function WorkspaceBrowser({
  api,
  session,
  id,
  title,
  path,
  machineName,
  active,
  initialMode,
  initialTurn,
  initialFile,
  onClose,
}: {
  api: WorkspaceApi;
  session: boolean;
  id: string;
  title: string;
  path?: string;
  machineName?: string;
  active: boolean;
  initialMode: WorkspaceMode;
  initialTurn?: string;
  initialFile?: WorkspaceFileReference;
  onClose: () => void;
}) {
  const { t } = useLanguage();
  const [mode, setMode] = useState(initialMode);
  const [visited, setVisited] = useState<WorkspaceMode[]>([initialMode]);
  const [revision, setRevision] = useState(0);
  const wasActive = useRef(active);
  useEffect(() => {
    if (wasActive.current && !active) setRevision((n) => n + 1);
    wasActive.current = active;
  }, [active]);
  const endpoint = `/hub/${session ? 'sessions' : 'projects'}/${id}`;
  const props = { api, endpoint: `${endpoint}/files`, revision };
  const modes = [
    { id: 'files', label: t('Files'), icon: FolderOpen },
    ...(session
      ? ([{ id: 'agent', label: t('Agent changes'), icon: FileDiff }] as const)
      : []),
    { id: 'git', label: 'Git', icon: GitBranch },
  ] as const;
  return (
    <Modal
      title={t('Working directory')}
      description={`${title}${machineName ? ` · ${machineName}` : ''}`}
      onClose={onClose}
      className="workspace-files-modal"
    >
      <div className="workspace-files-toolbar">
        <fieldset
          className="workspace-mode-buttons"
          aria-label={t('Viewing the work folder')}
        >
          {modes.map(({ id, label, icon: Icon }) => (
            <button
              type="button"
              key={id}
              aria-pressed={mode === id}
              onClick={() => {
                setMode(id);
                if (!visited.includes(id)) setVisited([...visited, id]);
              }}
            >
              <Icon size={15} />
              {label}
            </button>
          ))}
        </fieldset>
        {path && <code title={path}>{path}</code>}
        <button
          type="button"
          className="icon-button"
          aria-label={t('Update content')}
          title={t('Update content')}
          onClick={() => setRevision((n) => n + 1)}
        >
          <RefreshCw size={16} />
        </button>
      </div>
      {visited.includes('files') && (
        <div className="workspace-files-view" hidden={mode !== 'files'}>
          <FilesPane {...props} initialFile={initialFile} />
        </div>
      )}
      {visited.includes('agent') && (
        <div className="workspace-files-view" hidden={mode !== 'agent'}>
          <AgentPane
            {...props}
            endpoint={`${endpoint}/changes`}
            initialTurn={initialTurn}
          />
        </div>
      )}
      {visited.includes('git') && (
        <div className="workspace-files-view" hidden={mode !== 'git'}>
          <GitPane {...props} />
        </div>
      )}
    </Modal>
  );
}
