'use client';

import { useLanguage } from '@/components/language';
import type { Translate } from '@/lib/i18n/translate.mjs';
import { WorkspaceSelect } from './workspace-select';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowUpRight,
  Boxes,
  ChevronRight,
  Folder,
  MessageSquare,
  Monitor,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  Settings2,
  SlidersHorizontal,
  Trash2,
} from 'lucide-react';
import type { Server } from '@/lib/domain';
import type {
  AgentSession,
  Hub,
  HubProject,
  HubService,
  ServiceEvent,
  ServiceHealth,
  ServiceHttpStatus,
  ServiceLogs,
} from '@/lib/hub';
import { activeSession, providerNames, serviceStatusLabels as statuses } from '@/lib/hub';
import { allServiceMetrics } from '@/lib/service-customization.mjs';
import { serviceHasChat, serviceProjects } from '@/lib/service-workspace.mjs';
import { formatBytes } from '@/lib/machine-metrics.mjs';
import { useNow } from '@/lib/use-now';
import { CopyButton, ErrorText, Field } from './hub-ui';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from './ui/dropdown-menu';
import { ServiceDashboard } from './service-customization';
import { ServiceInputFields } from './service-input-fields';
import {
  ServiceForm,
  serviceSourceLabel,
  serviceSourceNames,
} from './service-form';

const healthLabels: Record<ServiceHealth, string> = {
  healthy: 'Healthy',
  unhealthy: 'Unhealthy',
  starting: 'Starting',
};
const httpLabels: Record<ServiceHttpStatus, string> = {
  ok: 'Responding',
  failed: 'Check failed',
  unknown: 'Unchecked',
};
const formatDate = (at: string, locale: string) =>
  new Date(at).toLocaleString(locale, { dateStyle: 'short', timeStyle: 'medium' });

export type ServiceView = {
  machineId?: string;
  projectId?: string;
  serviceId?: string;
  create?: boolean;
};

function ServicePageAction({ service }: { service: HubService }) {
  const { t } = useLanguage();
  if (!service.page) return null;
  const href = service.page.type === 'external'
    ? service.page.url
    : '/service-page/' + service.id;
  return (
    <a className="hub-button" href={href} target="_blank" rel="noreferrer">
      {service.page.label || t('Open page')}
    </a>
  );
}

function ServiceBadge({ service }: { service: HubService }) {
  const { t } = useLanguage();
  const http = service.http?.status;
  const warning =
    service.health === 'unhealthy' ||
    http === 'failed' ||
    ['failed', 'missing', 'degraded'].includes(service.status);
  let label = t(statuses[service.status]);
  if (service.status === 'unconfigured') {
    if (http) label = 'HTTP · ' + t(httpLabels[http]).toLowerCase();
    else if (service.legacy) label = t('Source needed');
  }
  if (service.status === 'running') {
    if (service.health === 'unhealthy') label = t('Health check failed');
    else if (http === 'failed') label = t('HTTP is not available');
    else if (service.unitState === 'exited') label = t('Active (exited)');
  }
  return (
    <span
      className={
        'state-badge service-badge' +
        (warning
          ? ' service-badge-warning'
          : service.status === 'running' || http === 'ok'
            ? ' online'
            : '')
      }
    >
      {label}
    </span>
  );
}

export function ProjectServices({
  services,
  machines,
  onOpen,
  onAdd,
  onAll,
  disabled,
}: {
  services: HubService[];
  machines: Server[];
  onOpen: (id: string) => void;
  onAdd: () => void;
  onAll: () => void;
  disabled: boolean;
}) {
  const { t } = useLanguage();
  return (
    <section
      className="service-related detail-card"
      aria-label={t('Project services')}
    >
      <div className="service-related-heading">
        <h2>
          <Boxes size={17} />{' ' + t('Services')}{' '}
          <span className="heading-count">{services.length}</span>
        </h2>
        <button
          type="button"
          className="hub-button"
          disabled={disabled}
          onClick={onAdd}
        >
          <Plus size={15} />{' ' + t('Add service')}</button>
      </div>
      {services.length ? (
        <div className="service-related-list">
          {services.slice(0, 3).map((service) => (
            <button
              type="button"
              key={service.id}
              onClick={() => onOpen(service.id)}
            >
              <strong>{service.name}</strong>
              <small>
                {
                  machines.find((machine) => machine.id === service.machineId)
                    ?.name
                }
              </small>
              <ServiceBadge service={service} />
              <ChevronRight size={14} />
            </button>
          ))}
          {services.length > 3 && (
            <button type="button" className="text-button" onClick={onAll}>{t('All project services') + ' '}<ChevronRight size={14} />
            </button>
          )}
        </div>
      ) : (
        <p className="hub-note">{t('Add an app, bot, or service related to the project.')}</p>
      )}
    </section>
  );
}

function ServiceLogViewer({ service, hub }: { service: HubService; hub: Hub }) {
  const { t, locale } = useLanguage();
  const [result, setResult] = useState<ServiceLogs | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(true);
  const [query, setQuery] = useState('');
  const [revision, setRevision] = useState(0);
  const [sourceIndex, setSourceIndex] = useState(0);
  const sources = [service.source, ...(service.additionalSources || [])];
  const api = hub.api;
  useEffect(() => {
    let active = true;
    void api<ServiceLogs>(
      '/hub/services/' + service.id + '/logs/' + sourceIndex,
    )
      .then((data) => {
        if (active) setResult(data);
      })
      .catch((reason: Error) => {
        if (active) setError(reason.message);
      })
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
    };
  }, [api, revision, service.id, sourceIndex]);
  const lines =
    result?.lines.filter(({ text, source }) =>
      (source + ' ' + text).toLowerCase().includes(query.trim().toLowerCase()),
    ) || [];
  return (
    <section className="detail-card service-logs" aria-label={t('Service logs')}>
      <div className="service-log-header">
        {sources.length > 1 && (
          <Field label={t('Component')}>
            <WorkspaceSelect
              aria-label={t('Component')}
              value={String(sourceIndex)}
              onValueChange={(choice) => {
                setBusy(true);
                setError('');
                setResult(null);
                setSourceIndex(Number(choice));
              }}
              options={sources.map((source, index) => ({
                value: String(index),
                label: serviceSourceLabel(source),
              }))}
            />
          </Field>
        )}
        <Field label={t('Search the last 200 lines')}>
          <input
            type="search"
            value={query}
            placeholder={t('Search log text or source')}
            onChange={(event) => setQuery(event.target.value)}
          />
        </Field>
        <button
          type="button"
          className="hub-button"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            setError('');
            setRevision((n) => n + 1);
          }}
        >
          <RefreshCw size={14} className={busy ? 'spin' : undefined} />{' ' + t('Refresh logs')}</button>
        {!!lines.length && (
          <CopyButton
            value={lines
              .map((line) =>
                [line.at, line.source, line.text].filter(Boolean).join(' '),
              )
              .join('\n')}
            label={t('Copy the lines shown')}
          />
        )}
      </div>
      <ErrorText error={error} />
      {result?.warning && <p className="hub-note">{result.warning}</p>}
      {lines.length ? (
        <pre className="service-log-output" aria-label={t('Log output')}>
          {lines.map((line, index) => (
            <span className="service-log-line" key={index}>
              {line.at && (
                <time dateTime={line.at}>
                  {formatDate(line.at, locale)}
                </time>
              )}
              <span className="service-log-source">{line.source}</span>
              {line.text}
              {'\n'}
            </span>
          ))}
        </pre>
      ) : (
        !error && (
          <p className="hub-note">
            {busy
              ? t('Reading a magazine…')
              : query
                ? t('No match.')
                : t('The service log is empty.')}
          </p>
        )
      )}
    </section>
  );
}

function runningFor(t: Translate, startedAt: string, now: number) {
  const minutes = Math.max(
    0,
    Math.floor((now - Date.parse(startedAt)) / 60000),
  );
  if (minutes < 1) return t('Less than a minute');
  if (minutes < 60) return minutes + (' ' + t('min'));
  const hours = Math.floor(minutes / 60);
  return hours < 24
    ? hours + (' ' + t('hr') + ' ') + (minutes % 60) + (' ' + t('min'))
    : Math.floor(hours / 24) + (' ' + t('d') + ' ') + (hours % 24) + (' ' + t('hr'));
}

function ServiceWorkspaceLinks({ projects, chats, onProject, onChat }: {
  projects: HubProject[];
  chats: AgentSession[];
  onProject: (id: string) => void;
  onChat: (session: AgentSession) => void;
}) {
  const { t } = useLanguage();
  return (
    <div className="service-details-grid">
      <section className="detail-card service-detail-card">
        <h2>{t('Projects')}</h2>
        {projects.length ? (
          <div className="service-related-list">
            {projects.map((project) => (
              <button key={project.id} type="button" onClick={() => onProject(project.id)}>
                <Folder size={15} /> <strong>{project.name}</strong>
                <small>{project.path}</small> <ArrowUpRight size={13} />
              </button>
            ))}
          </div>
        ) : <p className="hub-note">{t('There is no project yet in the service directory.')}</p>}
      </section>
      <section className="detail-card service-detail-card">
        <h2>{t('Chats')}</h2>
        {chats.length ? (
          <div className="service-related-list">
            {chats.map((chat) => (
              <button key={chat.id} type="button" onClick={() => onChat(chat)}>
                <MessageSquare size={15} /> <strong>{chat.title}</strong>
                <small>{providerNames[chat.provider]}{chat.archived ? (' ' + t('· Archive')) : ''}</small>
                <ArrowUpRight size={13} />
              </button>
            ))}
          </div>
        ) : <p className="hub-note">{t('Create a chat to work with this service.')}</p>}
      </section>
    </div>
  );
}

function ServiceExtraDetails({ service, api, onCustomize, canCustomize }: {
  service: HubService;
  api: Hub['api'];
  canCustomize: boolean;
  onCustomize?: () => void;
}) {
  const { t } = useLanguage();
  const { customization } = service;
  const hasMetrics = allServiceMetrics(customization).length > 0;
  const hasWidgets = customization && (!!customization.design || hasMetrics ||
    customization.fields.length > 0 || !!customization.sections?.length);
  return (
    <section className="detail-card service-detail-card service-extra-details">
      <div className="service-related-heading">
        <h2>{customization?.design ? t('Service card design') : t('Fields and metrics')}</h2>
        <div className="heading-actions">
          <ServicePageAction service={service} />
          {onCustomize && (
            <button type="button" className="hub-button" disabled={!canCustomize} onClick={onCustomize}>
              <Settings2 size={15} /> {t('Edit card in chat')}
            </button>
          )}
        </div>
      </div>
      {!hasWidgets && onCustomize && (
        <p className="hub-note">{t('Add your design, information and app indicators.')}</p>
      )}
      {hasWidgets && <ServiceDashboard configuration={customization} subject={service} values={service.customMetricValues} />}
      {hasMetrics && (customization?.metricsMachineId !== service.machineId ? (
        <p className="hub-note">{t('Update the metrics source after switching machines.')}</p>
      ) : service.customMetricError && <p className="hub-note">{service.customMetricError}</p>)}
      <ServiceInputFields key={service.id} serviceId={service.id} api={api} />
    </section>
  );
}

function ServiceDetails({
  service,
  machine,
  projects,
  chats,
  hub,
  connected,
  onBack,
  onEdit,
  onRemove,
  onMachine,
  onProject,
  onOpenChat,
  onNewChat,
}: {
  service: HubService;
  machine?: Server;
  projects: HubProject[];
  chats: AgentSession[];
  hub: Hub;
  connected: boolean;
  onBack: () => void;
  onEdit: () => void;
  onRemove: () => void;
  onMachine: () => void;
  onProject: (id: string) => void;
  onOpenChat: (session: AgentSession, customizeServiceId?: string) => void;
  onNewChat: (customize?: boolean) => void;
}) {
  const { t, locale } = useLanguage();
  const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
  const [tab, setTab] = useState<'overview' | 'logs' | 'workspace'>('overview');
  const [history, setHistory] = useState<ServiceEvent[]>([]);
  const [error, setError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const now = useNow();
  const api = hub.api;
  const automatic = service.source.type !== 'manual';
  const hasChecks = automatic || !!service.healthUrl || allServiceMetrics(service.customization).length > 0;
  const workspaceAvailable = !!hub.data.capabilities?.serviceWorkspace;
  const grouped = !!service.additionalSources?.length;
  const { id, attemptedAt, checkedAt } = service;
  const lastFailedAttempt =
    attemptedAt && (!checkedAt || attemptedAt > checkedAt) ? attemptedAt : null;
  useEffect(() => {
    if (tab !== 'overview') return;
    let active = true;
    void api<{ history: ServiceEvent[] }>('/hub/services/' + id)
      .then(({ history }) => {
        if (active) setHistory(history);
      })
      .catch((reason: Error) => {
        if (active) setError(reason.message);
      });
    return () => {
      active = false;
    };
  }, [api, attemptedAt, id, tab]);
  const refresh = async () => {
    setError('');
    setRefreshing(true);
    try {
      await hub.mutate('/services/refresh', {
        machineId: service.machineId,
        wait: true,
      });
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setRefreshing(false);
    }
  };
  const metrics = [
    {
      label: t('Uptime'),
      value: service.startedAt ? runningFor(t, service.startedAt, now) : null,
    },
    {
      label: t('Restarts'),
      value: service.restarts != null ? number.format(service.restarts) : null,
    },
    {
      label: 'CPU',
      value:
        service.cpuCores != null
          ? number.format(service.cpuCores) + ' vCPU'
          : null,
    },
    {
      label: t('Memory'),
      value:
        service.memoryBytes != null ? formatBytes(service.memoryBytes, locale) : null,
    },
  ].filter((metric) => metric.value != null);
  const extraDetails = (
    <ServiceExtraDetails service={service} api={api} canCustomize={connected} onCustomize={workspaceAvailable ? () => {
      const available = chats.filter((chat) => !chat.archived && !activeSession(chat));
      const chat = available.find((entry) => entry.serviceId === service.id) || available[0];
      if (chat) onOpenChat(chat, service.id);
      else onNewChat(true);
    } : undefined} />
  );
  return (
    <>
      <button type="button" className="back-link" onClick={onBack}>
        <ArrowLeft size={15} />{' ' + t('Back to services')}</button>
      <div className="page-heading service-detail-heading">
        <div>
          <div className="title-with-status">
            <h1>{service.name}</h1>
            <ServiceBadge service={service} />
          </div>
          {service.description && <p>{service.description}</p>}
        </div>
        <div className="heading-actions">
          {service.page && <ServicePageAction service={service} />}
          {workspaceAvailable && (
            <button type="button" className="hub-button primary" disabled={!connected} onClick={() => onNewChat()}>
              <MessageSquare size={15} />{' ' + t('New chat')}</button>
          )}
          {service.url && (
            <a
              className="hub-button"
              href={service.url}
              target="_blank"
              rel="noreferrer"
            >{t('Open the application') + ' '}<ArrowUpRight size={14} />
            </a>
          )}
          <DropdownMenu>
            <DropdownMenuTrigger className="hub-button" aria-label={t('Service actions')}>
              <MoreHorizontal size={16} />{' ' + t('Actions')}</DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="workspace-menu">
              <DropdownMenuItem onClick={onEdit}><Pencil />{t('Edit')}</DropdownMenuItem>
              <DropdownMenuItem variant="destructive" onClick={onRemove}><Trash2 />{t('Remove from the list')}</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      <fieldset className="service-tabs" aria-label={t('Card section')}>
        <button
          type="button"
          className="hub-button"
          aria-pressed={tab === 'overview'}
          onClick={() => setTab('overview')}
        >{t('Overview')}</button>
        <button
          type="button"
          className="hub-button"
          aria-pressed={tab === 'logs'}
          disabled={!automatic}
          onClick={() => setTab('logs')}
        >{t('Logs')}</button>
        {workspaceAvailable && (
          <button type="button" className="hub-button" aria-pressed={tab === 'workspace'} onClick={() => setTab('workspace')}>{t('Chats and projects')}</button>
        )}
      </fieldset>
      {tab === 'workspace' && workspaceAvailable ? (
        <ServiceWorkspaceLinks projects={projects} chats={chats} onProject={onProject} onChat={onOpenChat} />
      ) : tab === 'logs' && automatic ? (
        <ServiceLogViewer
          key={JSON.stringify([service.source, service.additionalSources])}
          service={service}
          hub={hub}
        />
      ) : (
        <div className="service-details-grid">
          {extraDetails}
          <section className="detail-card service-detail-card">
            <h2>{t('Location')}</h2>
            <dl className="service-details">
              <div>
                <dt>{t('Machine')}</dt>
                <dd>
                  {machine ? (
                    <button
                      type="button"
                      className="text-button"
                      onClick={onMachine}
                    >
                      {machine.name} <ArrowUpRight size={12} />
                    </button>
                  ) : (
                    '—'
                  )}
                </dd>
              </div>
              <div>
                <dt>{t('Project')}</dt>
                <dd className="service-project-links">
                  {projects.length ? projects.map((project) => (
                    <button
                      key={project.id}
                      type="button"
                      className="text-button"
                      onClick={() => onProject(project.id)}
                    >
                      {project.name} <ArrowUpRight size={12} />
                    </button>
                  )) : (
                    t('No project')
                  )}
                </dd>
              </div>
              {service.environment && (
                <div>
                  <dt>{t('Environment')}</dt>
                  <dd>{service.environment}</dd>
                </div>
              )}
              {!grouped && (
                <div>
                  <dt>{t('Source')}</dt>
                  <dd>
                    {t(serviceSourceNames[service.source.type])}
                    {automatic && (
                      <>
                        {' '}
                        · <code>{t(serviceSourceLabel(service.source))}</code>
                      </>
                    )}
                  </dd>
                </div>
              )}
              {service.directory && (
                <div>
                  <dt>{t('Catalogue')}</dt>
                  <dd>
                    <code>{service.directory}</code>{' '}
                    <CopyButton
                      value={service.directory}
                      label={t('Copy the service catalogue')}
                    />
                  </dd>
                </div>
              )}
              {service.url && (
                <div>
                  <dt>{t('Address')}</dt>
                  <dd>
                    <a href={service.url} target="_blank" rel="noreferrer">
                      {service.url}
                    </a>
                  </dd>
                </div>
              )}
              {service.repo && (
                <div>
                  <dt>{t('Repository')}</dt>
                  <dd>
                    <a href={service.repo} target="_blank" rel="noreferrer">
                      {service.repo}
                    </a>
                  </dd>
                </div>
              )}
            </dl>
            {service.notes && (
              <div className="service-notes">
                <h3>{t('Notes')}</h3>
                <p>{service.notes}</p>
              </div>
            )}
          </section>
          <section className="detail-card service-detail-card">
            <div className="service-related-heading">
              <h2>{t('Status')}</h2>
              {hasChecks && (
                <button
                  type="button"
                  className="hub-button"
                  disabled={refreshing}
                  onClick={() => void refresh()}
                >
                  <RefreshCw
                    size={14}
                    className={
                      refreshing ? 'motion-safe:animate-spin' : undefined
                    }
                  />{' '}{t('Check')}</button>
              )}
            </div>
            {service.error && <p className="hub-note">{service.error}</p>}
            {service.metricsError && (
              <p className="hub-note">{service.metricsError}</p>
            )}
            <output className="hub-note">
              {refreshing
                ? t('Checking status and metrics…')
                : lastFailedAttempt
                  ? (t('Last attempt') + ' ') +
                    formatDate(lastFailedAttempt, locale)
                  : checkedAt
                    ? (t('Last successful check ·') + ' ') +
                      formatDate(checkedAt, locale)
                    : hasChecks
                      ? t('Waiting for a check')
                      : t('Specify the source in the card settings to see the status and logs.')}
            </output>
            {lastFailedAttempt && checkedAt && (
              <p className="hub-note">{t('Last successful check ·')}{' '}
                {formatDate(checkedAt, locale)}
              </p>
            )}
            {!!metrics.length && (
              <dl className="service-metrics">
                {metrics.map(({ label, value }) => (
                  <div key={label}>
                    <dt>{label}</dt>
                    <dd>{value}</dd>
                  </div>
                ))}
              </dl>
            )}
            <dl className="service-details">
              {service.instances && (
                <div>
                  <dt>{t('Containers')}</dt>
                  <dd>
                    {service.instances.running}{' ' + t('from') + ' '}{service.instances.found}{' '}{t('discovered')}</dd>
                </div>
              )}
              {service.health && (
                <div>
                  <dt>Docker healthcheck</dt>
                  <dd>{t(healthLabels[service.health])}</dd>
                </div>
              )}
              {service.healthUrl && (
                <div>
                  <dt>HTTP</dt>
                  <dd>
                    {t(httpLabels[service.http?.status || 'unknown'])}
                    {service.http?.code ? ' · ' + service.http.code : ''}
                    <br />
                    <code>{service.healthUrl}</code>
                  </dd>
                </div>
              )}
            </dl>
            {grouped && (
              <div className="service-history service-component-status">
                <h3>{t('Components')}</h3>
                <ul>
                  {[service.source, ...(service.additionalSources || [])].map(
                    (source) => {
                      const key = JSON.stringify(source);
                      const component = service.components?.find(
                        (entry) => JSON.stringify(entry.source) === key,
                      );
                      const usage = [
                        component?.cpuCores != null
                          ? number.format(component.cpuCores) + ' vCPU'
                          : '',
                        component?.memoryBytes != null
                          ? formatBytes(component.memoryBytes, locale)
                          : '',
                      ]
                        .filter(Boolean)
                        .join(' · ');
                      return (
                        <li key={key}>
                          <code>{t(serviceSourceLabel(source))}</code>
                          <span>
                            {t(statuses[component?.status || 'unknown'])}
                            {component?.health &&
                              ' · ' + t(healthLabels[component.health])}
                          </span>
                          {component?.error && <small>{component.error}</small>}
                          {usage && <small>{usage}</small>}
                          {component?.metricsError && (
                            <small>{component.metricsError}</small>
                          )}
                        </li>
                      );
                    },
                  )}
                </ul>
              </div>
            )}
            {!!history.length && (
              <div className="service-history">
                <h3>{t('Status changes')}</h3>
                <ul>
                  {[...history]
                    .reverse()
                    .slice(0, 10)
                    .map((event) => (
                      <li key={event.at}>
                        <time dateTime={event.at}>
                          {formatDate(event.at, locale)}
                        </time>
                        <span>
                          {event.status !== 'unconfigured'
                            ? t(statuses[event.status])
                            : t('Checking HTTP')}
                          {event.health && ' · ' + t(healthLabels[event.health])}
                          {event.http && ' · ' + t(httpLabels[event.http])}
                        </span>
                      </li>
                    ))}
                </ul>
              </div>
            )}
            <ErrorText error={error} />
          </section>
        </div>
      )}
    </>
  );
}

export function ServicesPanel({
  hub,
  machines,
  scope,
  onRemove,
  onProject,
  onMachines,
  onMachine,
  onOpenChat,
  onNewChat,
  connected,
}: {
  hub: Hub;
  machines: Server[];
  scope: ServiceView;
  onRemove: (service: HubService) => void;
  onProject: (id: string) => void;
  onMachines: () => void;
  onMachine: (id: string) => void;
  onOpenChat: (session: AgentSession, customizeServiceId?: string) => void;
  onNewChat: (service: HubService, customize?: boolean) => void;
  connected: boolean;
}) {
  const { t } = useLanguage();
  const { services, projects } = hub.data;
  const pageRef = useRef<HTMLDivElement>(null);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [machineFilter, setMachineFilter] = useState(scope.machineId || '');
  const [projectFilter, setProjectFilter] = useState(scope.projectId || '');
  const [statusFilter, setStatusFilter] = useState('');
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState(scope.serviceId || '');
  useEffect(() => {
    pageRef.current?.scrollTo({ top: 0 });
  }, [selectedId]);
  const [edit, setEdit] = useState<HubService | 'new' | null>(
    scope.create ? 'new' : null,
  );
  const service = services.find((item) => item.id === selectedId);
  const machine = machines.find((item) => item.id === service?.machineId);
  const projectLinks = new Map<string, HubProject[]>(
    services.map((item) => [
      item.id,
      serviceProjects(
        item,
        projects,
        machines.find((machine) => machine.id === item.machineId)?.platform,
      ),
    ]),
  );
  const filtered = services.filter(
    (item) =>
      (!machineFilter || item.machineId === machineFilter) &&
      (!projectFilter ||
        (projectFilter === 'none'
          ? !projectLinks.get(item.id)?.length
          : projectLinks
              .get(item.id)
              ?.some((project) => project.id === projectFilter))) &&
      (!statusFilter || item.status === statusFilter) &&
      (
        item.name +
        ' ' +
        item.description +
        ' ' +
        item.environment +
        ' ' +
        serviceSourceLabel(item.source)
      )
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );
  const filterCount = [machineFilter, projectFilter, statusFilter].filter(
    Boolean,
  ).length;
  function clearFilters() {
    setQuery('');
    setMachineFilter('');
    setProjectFilter('');
    setStatusFilter('');
  }
  const closeForm = useCallback(() => setEdit(null), []);
  const addServiceButton = (
    <button
      type="button"
      className="hub-button primary"
      disabled={!connected || !machines.length}
      onClick={() => setEdit('new')}
    >
      <Plus size={17} />{' ' + t('Add service')}</button>
  );
  return (
    <div className="hub-page services-page" ref={pageRef}>
      {service ? (
        <ServiceDetails
          key={service.id}
          service={service}
          machine={machine}
          projects={projectLinks.get(service.id) || []}
          chats={hub.data.sessions.filter((chat) =>
            serviceHasChat(service, chat, projects, machine?.platform),
          )}
          hub={hub}
          connected={connected}
          onBack={() => setSelectedId('')}
          onEdit={() => setEdit(service)}
          onRemove={() => onRemove(service)}
          onMachine={() => onMachine(service.machineId)}
          onProject={onProject}
          onOpenChat={onOpenChat}
          onNewChat={(customize) => onNewChat(service, customize)}
        />
      ) : (
        <>
          <div className="page-heading">
            <div>
              <h1>{t('Services') + ' '}<span className="heading-count">{filtered.length}</span>
              </h1>
            </div>
            {services.length > 0 && addServiceButton}
          </div>
          {!!services.length && (
            <div className="service-filters" data-expanded={filtersOpen}>
              <Field label={t('Search')}>
                <input
                  type="search"
                  value={query}
                  placeholder={t('Find a service')}
                  onChange={(event) => setQuery(event.target.value)}
                />
              </Field>
              <button
                type="button"
                className="hub-button service-filter-toggle"
                aria-expanded={filtersOpen}
                aria-controls="service-filter-options"
                onClick={() => setFiltersOpen(!filtersOpen)}
              >
                <SlidersHorizontal size={16} />{' ' + t('Filters')}{filterCount > 0 && ` · ${filterCount}`}
              </button>
              <div
                className="service-filter-options"
                id="service-filter-options"
              >
                <Field label={t('Project')}>
                  <WorkspaceSelect
                    aria-label={t('Project')}
                    value={projectFilter}
                    onValueChange={setProjectFilter}
                    options={[
                      { value: '', label: t('All projects') },
                      { value: 'none', label: t('No project') },
                      ...projects.map((p) => ({ value: p.id, label: p.name })),
                    ]}
                  />
                </Field>
                <Field label={t('Machine')}>
                  <WorkspaceSelect
                    aria-label={t('Machine')}
                    value={machineFilter}
                    onValueChange={setMachineFilter}
                    options={[
                      { value: '', label: t('All machines') },
                      ...machines.map((m) => ({ value: m.id, label: m.name })),
                    ]}
                  />
                </Field>
                <Field label={t('Status')}>
                  <WorkspaceSelect
                    aria-label={t('Status')}
                    value={statusFilter}
                    onValueChange={setStatusFilter}
                    options={[
                      { value: '', label: t('Anybody') },
                      ...Object.entries(statuses).map(([value, label]) => ({
                        value,
                        label,
                      })),
                    ]}
                  />
                </Field>
              </div>
              {(query || filterCount > 0) && (
                <button
                  type="button"
                  className="text-button reset-filters"
                  onClick={clearFilters}
                >{t('Reset filters')}</button>
              )}
            </div>
          )}
          {filtered.length ? (
            <div className="service-list">
              {filtered.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className="service-list-item"
                  onClick={() => setSelectedId(item.id)}
                >
                  <span className="project-icon">
                    <Boxes size={19} />
                  </span>
                  <span className="service-list-name">
                    <strong>
                      {item.name}
                      {item.environment && <small>{item.environment}</small>}
                    </strong>
                    {item.description && <span>{item.description}</span>}
                  </span>
                  <span className="service-list-context">
                    <span>
                      <Monitor size={13} />{' '}
                      {machines.find((machine) => machine.id === item.machineId)
                        ?.name || t('Machine')}
                    </span>
                    {!!projectLinks.get(item.id)?.length && (
                      <span>
                        <Folder size={13} />{' '}
                        {projectLinks.get(item.id)?.[0].name}
                      </span>
                    )}
                  </span>
                  <ServiceBadge service={item} />
                  <ChevronRight className="service-list-arrow" size={16} />
                </button>
              ))}
            </div>
          ) : (
            <div className="empty-state">
              <span className="empty-icon">
                <Boxes size={27} />
              </span>
              <h2>
                {services.length ? t('No services found') : t('No services yet')}
              </h2>
              <p>
                {!machines.length
                  ? t('Connect the machine in the "Servers" section.')
                  : services.length
                    ? t('Try a different search or reset the filters.')
                    : t('Add the card manually or find the application on the server.')}
              </p>
              {!machines.length ? (
                <button
                  className="hub-button primary"
                  type="button"
                  onClick={onMachines}
                >{t('Back to servers') + ' '}<ChevronRight size={15} />
                </button>
              ) : (
                services.length === 0 && addServiceButton
              )}
            </div>
          )}
        </>
      )}
      {edit && (
        <ServiceForm
          hub={hub}
          machines={machines}
          projects={projects}
          service={edit === 'new' ? undefined : edit}
          machineId={machineFilter || undefined}
          projectId={
            projectFilter && projectFilter !== 'none'
              ? projectFilter
              : undefined
          }
          onClose={closeForm}
          onSaved={(saved) => {
            setSelectedId(saved.id);
            closeForm();
          }}
        />
      )}
    </div>
  );
}
