'use client';

import { useLanguage } from '@/components/language';
import { WorkspaceSelect } from './workspace-select';

import { useEffect, useRef, useState, type SubmitEvent } from 'react';
import { ChevronDown, LoaderCircle, Plus, Search, Sparkles, X } from 'lucide-react';
import type { Server } from '@/lib/domain';
import type {
  Hub,
  HubProject,
  HubService,
  ServiceCandidate,
  ServiceDraft,
  ServiceFields,
  ServiceSource,
} from '@/lib/hub';
import { ErrorText, Field, Modal, Submit } from './hub-ui';
import { ServicePageFields } from './service-page-fields';
import { PathField } from './path-picker';

export const serviceSourceNames: Record<ServiceSource['type'], string> = {
  manual: 'Manual',
  docker: 'Docker',
  compose: 'Docker Compose',
  systemd: 'systemd',
};

export function serviceSourceLabel(source: ServiceSource) {
  if (source.type === 'compose') return source.stack + ' / ' + source.component;
  if (source.type === 'docker') return source.container;
  if (source.type === 'systemd') return source.unit;
  return serviceSourceNames.manual;
}

const blankSources: Record<ServiceSource['type'], ServiceSource> = {
  manual: { type: 'manual' },
  docker: { type: 'docker', container: '' },
  compose: { type: 'compose', stack: '', component: '' },
  systemd: { type: 'systemd', unit: '' },
};

function sourceReady(source: ServiceSource) {
  if (source.type === 'docker') return !!source.container.trim();
  if (source.type === 'compose')
    return !!source.stack.trim() && !!source.component.trim();
  if (source.type === 'systemd') return !!source.unit.trim();
  return true;
}

type Discovery = {
  candidates: ServiceCandidate[];
  warnings: Partial<Record<'docker' | 'systemd', string>>;
};

export function ServiceForm({
  hub,
  machines,
  projects,
  service,
  machineId,
  projectId,
  onClose,
  onSaved,
}: {
  hub: Hub;
  machines: Server[];
  projects: HubProject[];
  service?: HubService;
  machineId?: string;
  projectId?: string;
  onClose: () => void;
  onSaved: (service: HubService) => void;
}) {
  const { t } = useLanguage();
  const [form, setForm] = useState<ServiceFields>(() => ({
    name: service?.name || '',
    description: service?.description || '',
    environment: service?.environment || '',
    directory: service?.directory || '',
    url: service?.url || '',
    repo: service?.repo || '',
    healthUrl: service?.healthUrl || '',
    notes: service?.notes || '',
    page: service?.page ?? null,
    source: service?.source || blankSources.manual,
    additionalSources: service?.additionalSources || [],
    machineId:
      service?.machineId ||
      machineId ||
      projects.find((p) => p.id === projectId)?.machineId ||
      machines[0]?.id ||
      '',
    projectId: service ? service.projectId : projectId || null,
  }));
  const [busy, setBusy] = useState<
    'saving' | 'discovering' | 'starting' | null
  >(null);
  const [discovery, setDiscovery] = useState<
    (Discovery & { for: 'primary' | 'additional' }) | null
  >(null);
  const [resultQuery, setResultQuery] = useState('');
  const [error, setError] = useState('');
  const [jobId, setJobId] = useState('');
  const [feedback, setFeedback] = useState('');
  const [warning, setWarning] = useState('');
  const optionsRef = useRef<HTMLDetailsElement>(null);
  const { api, mutate } = hub;
  const machine = machines.find((m) => m.id === form.machineId);
  const automatic = !!machine && machine.transport !== 'connector';
  const linux = (machine?.platform || 'linux') === 'linux';
  const source = form.source;
  const additionalSources = form.additionalSources || [];
  const locked = !!busy || !!jobId;
  const canDraft =
    !!machine &&
    sourceReady(source) &&
    (source.type !== 'manual' || !!(form.name.trim() || form.directory.trim()));
  const visibleCandidates = discovery?.candidates.filter((candidate) =>
    (serviceSourceLabel(candidate.source) + ' ' + candidate.description)
      .toLowerCase()
      .includes(resultQuery.trim().toLowerCase()),
  );

  useEffect(() => {
    if (!jobId) return;
    const path = '/hub/services/drafts/' + jobId;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const draft = await api<ServiceDraft>(path);
        if (!active) return;
        if (draft.status === 'ready' && draft.suggestion) {
          const fields = draft.suggestion;
          setForm((previous) => ({
            ...previous,
            name: fields.name || previous.name,
            description: fields.description || previous.description,
            environment: previous.environment || fields.environment,
            notes: previous.notes || fields.notes,
            directory: previous.directory || fields.directory,
            projectId: previous.projectId || fields.projectId || null,
          }));
          setWarning(draft.warning || '');
          if (optionsRef.current) optionsRef.current.open = true;
          setFeedback('Draft ready. Review the fields before saving.');
          setJobId('');
        } else if (draft.status === 'failed') {
          setError(draft.error || 'Could not set up the service card.');
          setFeedback('');
          setJobId('');
        } else {
          setFeedback(
            draft.status === 'collecting'
              ? 'Gathering information from the machine…'
              : 'Codex on the panel host fills out the card.',
          );
          timer = setTimeout(() => void poll(), 1100);
        }
      } catch (reason) {
        if (!active) return;
        setError((reason as Error).message);
        setFeedback('');
        setJobId('');
      }
    }
    void poll();
    return () => {
      active = false;
      clearTimeout(timer);
      void api(path, 'DELETE', {}).catch(() => {});
    };
  }, [api, jobId]);

  function field<K extends keyof ServiceFields>(
    key: K,
    value: ServiceFields[K],
  ) {
    setForm((previous) => ({ ...previous, [key]: value }));
  }

  async function discover(target: 'primary' | 'additional' = 'primary') {
    setBusy('discovering');
    setError('');
    setResultQuery('');
    try {
      setDiscovery({
        ...(await api<Discovery>('/hub/services/discover', 'POST', {
          machineId: form.machineId,
        })),
        for: target,
      });
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setBusy(null);
    }
  }

  function selectSource(candidate: ServiceCandidate) {
    if (discovery?.for === 'additional') {
      field('additionalSources', [...additionalSources, candidate.source]);
      if (additionalSources.length >= 6) setDiscovery(null);
      return;
    }
    const changed =
      JSON.stringify(form.source) !== JSON.stringify(candidate.source);
    setForm({
      ...form,
      name: service && form.name ? form.name : candidate.name.slice(0, 100),
      directory:
        candidate.directory ||
        (form.source.type === 'manual' || !changed ? form.directory : ''),
      description:
        service && form.description ? form.description : candidate.description,
      healthUrl: changed && form.source.type !== 'manual' ? '' : form.healthUrl,
      source: candidate.source,
    });
    setDiscovery(null);
    setFeedback('');
    setWarning('');
  }

  async function draft() {
    setBusy('starting');
    setError('');
    setWarning('');
    setFeedback(t('Gathering information from the machine…'));
    setDiscovery(null);
    try {
      const { id } = await api<{ id: string }>(
        '/hub/services/drafts',
        'POST',
        form,
      );
      setJobId(id);
    } catch (reason) {
      setFeedback('');
      setError((reason as Error).message);
    } finally {
      setBusy(null);
    }
  }

  async function save(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (locked) return;
    setBusy('saving');
    setError('');
    try {
      onSaved(
        await mutate<HubService>(
          service ? '/services/' + service.id : '/services',
          form,
          service ? 'PATCH' : 'POST',
        ),
      );
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setBusy(null);
    }
  }

  return (
    <Modal
      title={service ? t('Edit the service') : t('Add service')}
      onClose={() => {
        if (!busy) onClose();
      }}
      wide
    >
      <form
        className="hub-form service-form"
        onSubmit={(event) => void save(event)}
      >
        <fieldset className="service-form-fields" disabled={locked}>
          <div className="form-grid">
            <Field label={t('Name')}>
              <input
                value={form.name}
                required
                maxLength={100}
                onChange={(event) => field('name', event.target.value)}
              />
            </Field>
            <Field label={t('Environment')}>
              <input
                value={form.environment}
                maxLength={40}
                placeholder="prod, test"
                onChange={(event) => field('environment', event.target.value)}
              />
            </Field>
          </div>
          <div className="form-grid">
            <Field label={t('Machine')}>
              <WorkspaceSelect
                aria-label={t('Machine')}
                value={form.machineId}
                disabled={service?.legacy}
                required
                onValueChange={(choice) => {
                  setDiscovery(null);
                  setWarning('');
                  setFeedback('');
                  setForm({
                    ...form,
                    machineId: choice,
                    page: form.page?.type === 'ssh' ? null : form.page,
                    directory: '',
                    healthUrl: '',
                    source: blankSources.manual,
                    additionalSources: [],
                  });
                }}
                options={[
                  { value: '', label: t('Select a machine') },
                  ...machines.map((m) => ({ value: m.id, label: m.name })),
                ]}
              />
            </Field>
            <Field label={t('Project')}>
              <WorkspaceSelect
                aria-label={t('Project')}
                value={form.projectId || ''}
                onValueChange={(choice) => field('projectId', choice || null)}
                options={[
                  { value: '', label: t('No project') },
                  ...projects.map((project) => ({
                    value: project.id,
                    label: `${project.name} · ${machines.find((m) => m.id === project.machineId)?.name || t('work-folder')}`,
                  })),
                ]}
              />
            </Field>
          </div>
          <div className="service-source-fields">
            <Field label={t('Status and log source')}>
              <WorkspaceSelect
                aria-label={t('Status and log source')}
                value={source.type}
                onValueChange={(choice) => {
                  const source = blankSources[choice as ServiceSource['type']];
                  setDiscovery(null);
                  setForm({
                    ...form,
                    source,
                    additionalSources:
                      source.type === 'manual' ? [] : additionalSources,
                  });
                }}
                options={Object.entries(serviceSourceNames).map(
                  ([value, label]) => ({
                    value,
                    label,
                    disabled:
                      value !== 'manual' &&
                      (!automatic || (value === 'systemd' && !linux)),
                  }),
                )}
              />
            </Field>
            <button
              type="button"
              className="hub-button"
              disabled={!automatic}
              onClick={() => void discover()}
            >
              {busy === 'discovering' ? (
                <LoaderCircle size={15} className="spin" />
              ) : (
                <Search size={15} />
              )}{t('Discover on server')}</button>
          </div>
          {source.type === 'docker' && (
            <Field label={t('Container name')}>
              <input
                value={source.container}
                required
                maxLength={180}
                onChange={(event) =>
                  field('source', { ...source, container: event.target.value })
                }
              />
            </Field>
          )}
          {source.type === 'compose' && (
            <div className="form-grid">
              <Field label={t('Compose project')}>
                <input
                  value={source.stack}
                  required
                  maxLength={180}
                  onChange={(event) =>
                    field('source', { ...source, stack: event.target.value })
                  }
                />
              </Field>
              <Field label={t('Compose service')}>
                <input
                  value={source.component}
                  required
                  maxLength={180}
                  onChange={(event) =>
                    field('source', {
                      ...source,
                      component: event.target.value,
                    })
                  }
                />
              </Field>
            </div>
          )}
          {source.type === 'systemd' && (
            <Field label={t('systemd unit name')}>
              <input
                value={source.unit}
                placeholder="app.service"
                required
                maxLength={248}
                onChange={(event) =>
                  field('source', { ...source, unit: event.target.value })
                }
              />
            </Field>
          )}
          {source.type !== 'manual' && (
            <div className="service-extra-sources">
              {additionalSources.map((entry) => (
                <div key={JSON.stringify(entry)}>
                  <code>{serviceSourceLabel(entry)}</code>
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={(t('Remove the component') + ' ') + serviceSourceLabel(entry)}
                    onClick={() =>
                      field(
                        'additionalSources',
                        additionalSources.filter((item) => item !== entry),
                      )
                    }
                  >
                    <X size={13} />
                  </button>
                </div>
              ))}
              <button
                type="button"
                className="hub-button"
                disabled={
                  !automatic ||
                  !sourceReady(source) ||
                  additionalSources.length >= 7
                }
                onClick={() => void discover('additional')}
              >
                <Plus size={14} />{' ' + t('Add a component')}</button>
            </div>
          )}
          {discovery && (
            <section
              className="service-discovery"
              aria-label={t('Services found')}
            >
              {Object.entries(discovery.warnings).map(([kind, message]) => (
                <p className="hub-note" key={kind}>
                  {t(serviceSourceNames[kind as 'docker' | 'systemd'])} · {t(message)}
                </p>
              ))}
              {!!discovery.candidates.length && (
                <Field label={t('Search discovered services')}>
                  <input
                    value={resultQuery}
                    onChange={(event) => setResultQuery(event.target.value)}
                    type="search"
                  />
                </Field>
              )}
              <div className="service-discovery-results">
                {visibleCandidates?.map((candidate) => {
                  const linked =
                    !!candidate.serviceId &&
                    candidate.serviceId !== service?.id;
                  const added = (
                    discovery.for === 'additional'
                      ? [source, ...additionalSources]
                      : additionalSources
                  ).some(
                    (entry) =>
                      JSON.stringify(entry) ===
                      JSON.stringify(candidate.source),
                  );
                  return (
                    <button
                      key={JSON.stringify(candidate.source)}
                      type="button"
                      className="service-discovery-item"
                      disabled={linked || added}
                      onClick={() => selectSource(candidate)}
                    >
                      <strong>{serviceSourceLabel(candidate.source)}</strong>
                      <small>
                        {t(serviceSourceNames[candidate.source.type])} ·{' '}
                        {added
                          ? t('In this card')
                          : linked
                            ? t('Already added')
                            : candidate.status === 'running'
                              ? t('Running')
                              : t('Found')}
                      </small>
                    </button>
                  );
                })}
                {!visibleCandidates?.length && (
                  <p className="hub-note">{t('No suitable services have been found.')}</p>
                )}
              </div>
              {discovery.for === 'additional' && (
                <button
                  type="button"
                  className="text-button"
                  onClick={() => setDiscovery(null)}
                >{t('Ready')}</button>
              )}
            </section>
          )}
        </fieldset>
        <div className="service-draft">
          <div>
            <output className="hub-note">
              {t(feedback) ||
                t('Codex on the panel host will use the service details to draft the card.')}
            </output>
            {warning && <p className="hub-note">{t(warning)}</p>}
          </div>
          {jobId ? (
            <button
              type="button"
              className="hub-button"
              onClick={() => {
                setJobId('');
                setFeedback(t('Service card setup canceled.'));
              }}
            >{t('Cancel card setup')}</button>
          ) : (
            <button
              type="button"
              className="hub-button"
              disabled={!canDraft || locked}
              onClick={() => void draft()}
            >
              {busy === 'starting' ? (
                <LoaderCircle size={15} className="spin" />
              ) : (
                <Sparkles size={15} />
              )}{t('Draft service card')}</button>
          )}
        </div>
        <ErrorText error={busy === 'saving' ? '' : error} />
        <details className="session-options service-options" ref={optionsRef} open={!!service}>
          <summary>{t('Description, links and launch parameters') + ' '}<ChevronDown size={16} /></summary>
          <fieldset className="service-form-fields" disabled={locked}>
            <Field label={t('Description')}>
              <textarea
                rows={2}
                maxLength={500}
                value={form.description}
                onChange={(event) => field('description', event.target.value)}
              />
            </Field>
            <div className="form-grid">
              <PathField api={api} machineId={machine?.id} machineName={machine?.name} platform={machine?.platform}
                startPath={projects.find((p) => p.id === form.projectId && p.machineId === form.machineId)?.path}
                label={t('Launch directory')} value={form.directory} onChange={(path) => field('directory', path)} disabled={locked} />
              <Field label={t('Application URL')}>
                <input
                  type="url"
                  value={form.url}
                  maxLength={1000}
                  placeholder="https://app.example.com"
                  onChange={(event) => field('url', event.target.value)}
                />
              </Field>
            </div>
            <Field label={t('Repository')}>
              <input
                type="url"
                maxLength={1000}
                value={form.repo || ''}
                placeholder="https://github.com/owner/repo"
                onChange={(event) => field('repo', event.target.value)}
              />
            </Field>
            <Field
              label={t('Notes')}
              hint={t('For example, where to configure and what to check after the update.')}
            >
              <textarea
                rows={3}
                maxLength={6000}
                value={form.notes}
                onChange={(event) => field('notes', event.target.value)}
              />
            </Field>
            {automatic && (
              <Field
                label={t('HTTP verification')}
                hint={t('The panel checks the address on the service machine itself.')}
              >
                <input
                  type="url"
                  value={form.healthUrl}
                  maxLength={1000}
                  placeholder="http://127.0.0.1:8080/health"
                  onChange={(event) => field('healthUrl', event.target.value)}
                />
              </Field>
            )}
          </fieldset>
        </details>
        <fieldset className="service-form-fields" disabled={locked}>
          <ServicePageFields
            key={form.machineId}
            page={form.page ?? null}
            onChange={(page) => field('page', page)}
            machine={machine}
            service={service}
            api={api}
          />
        </fieldset>
        <div className="form-actions">
          <button
            type="button"
            className="hub-button"
            onClick={onClose}
            disabled={!!busy}
          >{t('Cancel')}</button>
          <Submit
            busy={busy === 'saving'}
            disabled={
              locked || !machine || !sourceReady(source) || !form.name.trim()
            }
          >{t('Save service')}</Submit>
        </div>
      </form>
    </Modal>
  );
}
