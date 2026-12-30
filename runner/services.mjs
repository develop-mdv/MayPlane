import { assert } from './security.mjs';
import {
  findService,
  listServices,
  serviceBinding,
  serviceInput,
  serviceHasRuntime,
  serviceMetricSources,
  serviceRecordKey,
  serviceSources,
  sourceKey,
  sourceLabel,
} from './service-model.mjs';
import {
  customizationRevision,
  readMetricValue,
} from './service-customization.mjs';
import { serviceMetricKey } from '../lib/service-customization.mjs';
import { createServiceInputFields, proposedInputFields } from './service-input-fields.mjs';
import { sameWorkspaceDirectory } from '../lib/service-workspace.mjs';
import {
  createServiceDrafts,
  discoveredDirectory,
  serviceDraftAgent,
} from './service-drafts.mjs';
import {
  checkServiceHttp,
  inspectServices,
  readServiceLogs,
  readServiceMetricJson,
  runtimeError,
  withServiceMachine,
} from './service-runtime.mjs';

const refreshInterval = 30000;
const observationExpiry = 90000;

const initialStatus = (service) =>
  service.source.type === 'manual' ? 'unconfigured' : 'unknown';
const watches = (service) =>
  service.source.type !== 'manual' ||
  !!service.healthUrl ||
  serviceMetricSources(service).length > 0;
const observationBinding = (service) =>
  JSON.stringify([
    serviceBinding(service),
    serviceMetricSources(service)
      .map(({ metric, url }) => [serviceMetricKey(metric), url])
      .sort(
        ([leftKey, leftUrl], [rightKey, rightUrl]) =>
          leftKey.localeCompare(rightKey) || leftUrl.localeCompare(rightUrl),
      ),
  ]);
const connectionKey = (machine) =>
  JSON.stringify([
    machine.transport,
    machine.platform,
    machine.host,
    machine.port,
    machine.username,
    machine.fingerprint,
    machine.secret,
  ]);

const sourceKeys = (service) => serviceSources(service).map(sourceKey);
const sharesSource = (left, right) =>
  sourceKeys(left).some((key) => sourceKeys(right).includes(key));
const sumMeasured = (entries, key) =>
  entries.length && entries.every((entry) => Number.isFinite(entry[key]))
    ? entries.reduce((sum, entry) => sum + entry[key], 0)
    : undefined;

function serviceMeasurement(service, machine, inventory, connectionError) {
  const components = serviceSources(service).map((source) => {
    const error =
      connectionError ||
      (!serviceHasRuntime(machine, source)
        ? 'Источник недоступен на выбранной машине.'
        : inventory && runtimeError(inventory, source));
    const entry = inventory?.records.get(sourceKey(source));
    return {
      source,
      error: error || undefined,
      status: error ? 'unknown' : entry?.status || 'missing',
      startedAt: entry?.startedAt,
      restarts: entry?.restarts,
      health: entry?.health,
      instances: entry?.instances,
      cpuCores: entry?.cpuCores,
      memoryBytes: entry?.memoryBytes,
      metricsError: entry?.metricsError,
      unitState: entry?.unitState,
    };
  });
  if (!components.length)
    return { status: initialStatus(service), error: connectionError };
  if (components.length === 1) {
    const { source: _source, ...entry } = components[0];
    return entry;
  }
  const available = components.filter((entry) => entry.status !== 'unknown');
  const errors = [
    ...new Set(components.map((entry) => entry.error).filter(Boolean)),
  ];
  const running = components.filter((entry) => entry.status === 'running');
  const times = running
    .map((entry) => entry.startedAt)
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b));
  const checks = components.map((entry) => entry.health).filter(Boolean);
  const counts = components.map((entry) => entry.instances || {});
  const found = sumMeasured(counts, 'found');
  const first = components[0].status;
  return {
    status: components.every((entry) => entry.status === first)
      ? first
      : 'degraded',
    error: available.length ? undefined : errors.join(' '),
    startedAt: times.length === components.length ? times.at(-1) : undefined,
    health: checks.includes('unhealthy')
      ? 'unhealthy'
      : checks.includes('starting')
        ? 'starting'
        : checks[0],
    cpuCores: sumMeasured(running, 'cpuCores'),
    memoryBytes: sumMeasured(running, 'memoryBytes'),
    restarts: sumMeasured(components, 'restarts'),
    instances:
      found === undefined
        ? undefined
        : {
            found,
            running: sumMeasured(counts, 'running'),
          },
    components,
  };
}

function repoKey(value) {
  if (!value) return '';
  try {
    const url = new URL(value);
    return url.host + url.pathname.replace(/\/+$/, '').replace(/\.git$/i, '');
  } catch {
    return '';
  }
}

export function createServices({
  store,
  machine,
  save,
  accounts,
  openProcess,
  connectors,
  withMachine = withServiceMachine,
  completeDraft,
}) {
  const observations = new Map();
  const pending = new Map();
  const attempts = new Map();
  const controller = new AbortController();
  const inputFields = createServiceInputFields(store, get, saveServiceChanges);
  const drafts = createServiceDrafts({
    withMachine,
    complete:
      completeDraft ||
      serviceDraftAgent({ store, accounts, openProcess, connectors }),
    projectForDirectory: (machineId, directory) => {
      if (!directory) return null;
      const platform = machine(machineId).platform;
      return (
        store
          .list('settings')
          .find(
            (record) =>
              record.recordType === 'workspace' &&
              record.machineId === machineId &&
              sameWorkspaceDirectory(record.path, directory, platform),
          )?.id || null
      );
    },
  });
  let batches;

  function snapshotOf(service) {
    const {
      recordType: _type,
      serviceId: _serviceId,
      history: _history,
      secret: _secret,
      pageRevision: _pageRevision,
      ...data
    } = service;
    const seen = observations.get(service.id);
    if (seen?.binding !== observationBinding(service))
      return { ...data, status: initialStatus(service) };
    const { binding: _binding, ...measure } = seen;
    if (Date.now() - Date.parse(measure.attemptedAt) > observationExpiry)
      return {
        ...data,
        status: initialStatus(service),
        checkedAt: measure.checkedAt,
        error: 'Данные проверки устарели.',
      };
    return { ...data, ...measure };
  }

  function get(id) {
    assert(typeof id === 'string' && id, 'Выберите сервис');
    const service = findService(store, id);
    assert(service, 'Сервис не найден', 404);
    return service;
  }

  function remember(service, measure) {
    const row = findService(store, service.id);
    const binding = observationBinding(service);
    if (!row || binding !== observationBinding(row)) return;
    const seen = observations.get(service.id);
    if (!measure.checkedAt && seen?.binding === binding)
      measure.checkedAt = seen.checkedAt;
    observations.set(service.id, { ...measure, binding });
    store.events?.emit('change', 'service', service.id);
    if (row.recordType !== 'service') return;
    const event = {
      at: measure.attemptedAt,
      status: measure.status,
      health: measure.health || null,
      http: measure.http?.status || null,
    };
    const history = row.history || [];
    const last = history.at(-1);
    if (
      last?.status === event.status &&
      last.health === event.health &&
      last.http === event.http
    )
      return;
    const record = store.get('settings', serviceRecordKey(service.id));
    store.save('settings', {
      ...record,
      history: [...history, event].slice(-30),
    });
  }

  async function sample(machineId) {
    const services = listServices(store).filter(
      (s) => s.machineId === machineId && watches(s),
    );
    if (!services.length) return;
    const selected = machine(machineId);
    const identity = connectionKey(selected);
    const sources = services
      .flatMap(serviceSources)
      .filter((source) => serviceHasRuntime(selected, source));
    const metricsByService = new Map(
      services.map((service) => [service.id, serviceMetricSources(service)]),
    );
    const attemptedAt = new Date().toISOString();
    const http = new Map();
    const metricDocuments = new Map();
    let inventory, error;
    try {
      await withMachine(
        selected,
        async (execute) => {
          const inspection = inspectServices(execute, selected, sources, {
            collectStats: true,
          });
          const healthUrls = new Set(
            services.map((service) => service.healthUrl).filter(Boolean),
          );
          const metricUrls = new Set(
            [...metricsByService.values()].flatMap((entries) =>
              entries.map(({ url }) => url).filter(Boolean),
            ),
          );
          const reads = [
            ...Array.from(
              healthUrls,
              (url) => async () =>
                http.set(url, await checkServiceHttp(execute, selected, url)),
            ),
            ...Array.from(
              metricUrls,
              (url) => async () =>
                metricDocuments.set(
                  url,
                  await readServiceMetricJson(execute, selected, url),
                ),
            ),
          ];
          for (let offset = 0; offset < reads.length; offset += 4)
            await Promise.all(
              reads.slice(offset, offset + 4).map((read) => read()),
            );
          inventory = await inspection;
        },
        controller.signal,
      );
    } catch (reason) {
      error = reason.message;
    }
    if (controller.signal.aborted) return;
    const current = store.get('servers', machineId);
    if (!current || connectionKey(current) !== identity) return;
    const checkedAt = new Date().toISOString();
    for (const service of services) {
      const measure = serviceMeasurement(service, selected, inventory, error);
      const endpoint = service.healthUrl
        ? http.get(service.healthUrl)
        : undefined;
      const metrics = metricsByService.get(service.id);
      const values = [];
      const metricErrors = new Set();
      for (const { metric, url } of metrics) {
        const result = metricDocuments.get(url);
        if (url && result?.document === undefined)
          metricErrors.add(
            result?.error || 'JSON-метрики на машине недоступны.',
          );
        const value = readMetricValue(
          url ? result?.document : measure,
          metric.path,
        );
        if (value !== undefined) values.push([serviceMetricKey(metric), value]);
      }
      remember(service, {
        ...measure,
        attemptedAt,
        checkedAt:
          measure.error ||
          measure.status === 'unknown' ||
          (service.source.type === 'manual' && endpoint?.status === 'unknown')
            ? undefined
            : checkedAt,
        http: service.healthUrl
          ? endpoint || { status: 'unknown', code: null }
          : undefined,
        ...(metrics.length
          ? {
              customMetricValues: Object.fromEntries(values),
              customMetricError: [...metricErrors].join(' ') || undefined,
            }
          : {}),
      });
    }
  }

  function refreshMachine(id, { force = false, repeat = false } = {}) {
    if (controller.signal.aborted || !store.get('servers', id))
      return Promise.resolve();
    const current = pending.get(id);
    if (current)
      return repeat
        ? current.then(() => refreshMachine(id, { force }))
        : current;
    if (!force && Date.now() - (attempts.get(id) || 0) < 10000)
      return Promise.resolve();
    attempts.set(id, Date.now());
    const task = sample(id)
      .catch(() => {})
      .finally(() => pending.delete(id));
    pending.set(id, task);
    return task;
  }

  function refreshAll() {
    if (batches || controller.signal.aborted) return;
    const machines = [
      ...new Set(
        listServices(store)
          .filter(watches)
          .map((s) => s.machineId),
      ),
    ];
    if (!machines.length) return;
    batches = (async () => {
      for (let offset = 0; offset < machines.length; offset += 4)
        await Promise.all(
          machines.slice(offset, offset + 4).map((id) => refreshMachine(id)),
        );
    })().finally(() => {
      batches = undefined;
    });
  }
  const timer = setInterval(refreshAll, refreshInterval);
  timer.unref();

  function input(body, selected, options) {
    const service = serviceInput(body, selected, options);
    if (service.projectId) {
      assert(
        typeof service.projectId === 'string' &&
          store.get('settings', service.projectId)?.recordType === 'workspace',
        'Проект не найден',
        404,
      );
    }
    return service;
  }

  function saveService(body, previous) {
    const selected = machine(body.machineId ?? previous?.machineId);
    assert(
      !previous?.legacy || selected.id === previous.machineId,
      'Машина прежнего развёртывания определяется его настройками',
      409,
    );
    const service = input(body, selected, { previous });
    if (serviceSources(service).length)
      assert(
        !listServices(store).some(
          (entry) =>
            entry.id !== service.id &&
            entry.machineId === selected.id &&
            sharesSource(entry, service),
        ),
        'Этот источник уже привязан к другому сервису на машине',
        409,
      );
    saveRecord(service);
    refreshAfterChange(previous, service);
    return snapshotOf({
      ...service,
      legacy: previous?.legacy,
    });
  }

  function saveRecord(service) {
    save({
      ...service,
      id: serviceRecordKey(service.id),
      serviceId: service.id,
    });
  }

  function refreshAfterChange(previous, service) {
    if (
      previous &&
      observationBinding(previous) === observationBinding(service)
    )
      return;
    observations.delete(service.id);
    if (watches(service))
      void refreshMachine(service.machineId, { force: true, repeat: true });
  }

  function saveServiceChanges(write) {
    store.db.exec('BEGIN IMMEDIATE');
    try {
      const result = write();
      store.db.exec('COMMIT');
      return result;
    } catch (error) {
      store.db.exec('ROLLBACK');
      throw error;
    }
  }

  function saveCustomization(previous, { configuration, card, revision, inputFields: definitions }, finish) {
    assert(
      customizationRevision(previous, !!card) === revision,
      'Карточка изменилась. Попросите агента подготовить новое предложение.',
      409,
    );
    const selected = machine(previous.machineId);
    const updated = input({
      ...card,
      ...(configuration ? { customization: configuration } : {}),
    }, selected, {
      previous,
      preserveMetricBinding: configuration?.metricsMachineId !== selected.id,
    });
    assert(!listServices(store).some((entry) =>
      entry.id !== updated.id && entry.machineId === updated.machineId && sharesSource(entry, updated)),
    'Этот источник уже привязан к другому сервису на машине', 409);
    saveServiceChanges(() => {
      saveRecord(updated);
      inputFields.addProposed(updated.id, definitions);
      finish();
    });
    refreshAfterChange(previous, updated);
  }

  function verifyChatSources(service, previous, selected, target) {
    const sources = serviceSources(service);
    const candidates = new Map(
      (target.candidates || []).map((candidate) => [sourceKey(candidate.source), candidate]),
    );
    const missing = sources.find((source) =>
      !candidates.has(sourceKey(source)) &&
      (previous?.machineId !== selected.id || !sourceKeys(previous).includes(sourceKey(source))));
    if (missing) {
      const label = sourceLabel(missing);
      const error = target.unavailable?.[missing.type === 'systemd' ? 'systemd' : 'docker'] ||
        target.connectionError;
      assert(!error, 'Не удалось проверить источник «' + label + '» на сервере «' +
        selected.name + '». ' + error, 502);
      assert(false, 'Источник мониторинга не найден на сервере «' + selected.name +
        '»: ' + label + '.');
    }
    if (sources.length) {
      const resolved = sources.map((source) => {
        const candidate = candidates.get(sourceKey(source));
        return candidate && source.type === 'systemd' ? { ...source, unit: candidate.name } : source;
      });
      assert(new Set(resolved.map(sourceKey)).size === resolved.length,
        'Компоненты сервиса должны отличаться');
      const [source, ...additionalSources] = resolved;
      service.source = source;
      if (additionalSources.length) service.additionalSources = additionalSources;
      else delete service.additionalSources;
    }
    const directories = new Set(sources.map((source) => candidates.get(sourceKey(source))?.directory));
    return directories.size === 1 ? directories.values().next().value : '';
  }

  function chatDraft(body, session, machineId = session.machineId, target, previous) {
    const selected = machine(machineId);
    const moved = previous && previous.machineId !== selected.id;
    assert(!moved || !previous.legacy,
      'Машина прежнего развёртывания определяется его настройками', 409);
    const patch = moved ? {
      directory: '', healthUrl: '', projectId: null,
      source: { type: 'manual' }, additionalSources: [],
      page: previous.page?.type === 'ssh' ? null : previous.page,
      ...body,
    } : body;
    const service = input(patch, selected, { previous });
    if (target) {
      const directory = verifyChatSources(service, previous, selected, target);
      if (directory && (!previous || !Object.hasOwn(body, 'directory')) && !service.directory)
        service.directory = directory;
    }
    const fields = {
      ...Object.fromEntries(Object.entries(service).filter(([key]) =>
        !['id', 'recordType', 'createdAt', 'history', 'pageRevision'].includes(key))),
      ...(!service.page && (Object.hasOwn(body, 'page') || (moved && previous.page)) ? { page: null } : {}),
      ...(body.inputFields === undefined ? {} : { inputFields: proposedInputFields(body.inputFields) }),
    };
    if (previous) return {
      fields,
      edit: {
        serviceId: previous.id,
        revision: customizationRevision(previous, true),
        configurationChanged: Object.hasOwn(body, 'customization'),
        ...(Object.hasOwn(fields, 'page') ? { pageChanged: true } : {}),
        clearCustomization: body.customization === null,
      },
    };
    if (Object.hasOwn(body, 'projectId')) return { fields };
    const projects = store
      .list('settings')
      .filter((entry) => entry.recordType === 'workspace');
    const projectId = target?.projects?.size === 1
      ? target.projects.values().next().value
      : session.projectId;
    const explicit = projects.find(
      (entry) => entry.id === projectId && entry.machineId === selected.id,
    );
    const sameDirectory =
      service.directory &&
      projects.find(
        (entry) =>
          entry.machineId === service.machineId &&
          sameWorkspaceDirectory(
            entry.path,
            service.directory,
            selected.platform,
          ),
      );
    const key = repoKey(service.repo);
    const sameRepo = key
      ? projects.filter(
          (entry) =>
            (selected.id === session.machineId || entry.machineId === selected.id) &&
            repoKey(entry.repo) === key,
        )
      : [];
    fields.projectId =
      explicit?.id ||
      sameDirectory?.id ||
      (sameRepo.length === 1 ? sameRepo[0].id : null);
    return { fields };
  }

  function saveChatDrafts(sessionMachineId, cards, finish) {
    const existing = listServices(store);
    const edited = new Map();
    for (const card of cards) {
      if (!card.edit || card.result) continue;
      const { serviceId, revision, clearCustomization } = card.edit;
      const previous = get(serviceId);
      assert(!edited.has(serviceId), 'В выбранных карточках повторяются правки одного сервиса.', 409);
      assert(customizationRevision(previous, true) === revision,
        'Карточка изменилась. Попросите агента подготовить новое предложение.', 409);
      const selected = machine(card.fields.machineId);
      const service = input({
        ...card.fields,
        additionalSources: card.fields.additionalSources || [],
        ...(clearCustomization ? { customization: null } : {}),
      }, selected, {
        previous,
        preserveMetricBinding: card.fields.customization?.metricsMachineId !== selected.id,
      });
      edited.set(serviceId, { previous, service });
    }
    const finalRegistry = existing.map((entry) => edited.get(entry.id)?.service || entry);
    for (const { service } of edited.values())
      assert(!finalRegistry.some((entry) =>
        entry.id !== service.id && entry.machineId === service.machineId && sharesSource(entry, service)),
      'Этот источник уже привязан к другому сервису на машине', 409);

    const created = [];
    const fieldAdditions = [];
    const receipts = cards.map((card) => {
      if (card.result) return { id: card.id, ...card.result };
      if (card.edit) {
        fieldAdditions.push([card.edit.serviceId, card.fields.inputFields]);
        return { id: card.id, serviceId: card.edit.serviceId, existing: true, updated: true };
      }
      const selected = machine(card.fields.machineId ?? sessionMachineId);
      const service = input(card.fields, selected);
      const onMachine = finalRegistry.filter((item) => item.machineId === selected.id);
      const keys = sourceKeys(service);
      const conflicts = onMachine.filter((item) => sharesSource(item, service));
      const sameManual = (item) =>
        !serviceSources(item).length &&
        !keys.length &&
        item.name.toLowerCase() === service.name.toLowerCase() &&
        item.directory === service.directory;
      const match =
        conflicts.find((item) =>
          keys.every((key) => sourceKeys(item).includes(key)),
        ) || onMachine.find(sameManual);
      assert(
        match || !conflicts.length,
        'Часть компонентов уже привязана к «' +
          (conflicts[0]?.name || '') +
          '». Уточните состав карточки перед сохранением.',
        409,
      );
      if (match) {
        fieldAdditions.push([match.id, card.fields.inputFields]);
        return { id: card.id, serviceId: match.id, existing: true };
      }
      assert(
        !created.some(
          (item) =>
            item.machineId === selected.id &&
            (sharesSource(item, service) || sameManual(item)),
        ),
        'В выбранных карточках повторяются компоненты или названия ручных сервисов.',
        409,
      );
      created.push(service);
      fieldAdditions.push([service.id, card.fields.inputFields]);
      return { id: card.id, serviceId: service.id, existing: false };
    });
    saveServiceChanges(() => {
      for (const service of created) saveRecord(service);
      for (const { service } of edited.values()) saveRecord(service);
      for (const [serviceId, definitions] of fieldAdditions)
        inputFields.addProposed(serviceId, definitions);
      finish(receipts);
    });
    for (const id of new Set(created.filter(watches).map((service) => service.machineId)))
      void refreshMachine(id, { force: true, repeat: true });
    for (const { previous, service } of edited.values()) refreshAfterChange(previous, service);
    return receipts;
  }

  async function discover(machineId, signal = controller.signal, sources) {
    // Discovery is also invoked from chat, whose machine context is public.
    const selected = machine(machineId);
    const services = new Map(
      listServices(store)
        .filter((s) => s.machineId === selected.id)
        .flatMap((s) => sourceKeys(s).map((key) => [key, s.id])),
    );
    return withMachine(
      selected,
      async (execute) => {
        const inventory = await inspectServices(execute, selected, sources);
        const candidates = Array.from(inventory.records, ([key, entry]) => ({
          source: entry.source,
          name: entry.name,
          description: entry.description?.slice(0, 500) || '',
          directory: discoveredDirectory(entry.directory, selected),
          status: entry.status,
          serviceId: services.get(key),
        })).sort(
          (a, b) =>
            Number(b.status === 'running') - Number(a.status === 'running') ||
            a.name.localeCompare(b.name),
        );
        return { candidates, warnings: inventory.warnings, unavailable: inventory.unavailable };
      },
      signal,
    );
  }

  async function handle(path, method, body, send) {
    const root = '/api/hub/services';
    if (!(path === root || path.startsWith(root + '/'))) return false;
    if (method === 'POST' || method === 'PATCH')
      assert(
        body && typeof body === 'object' && !Array.isArray(body),
        'Укажите поля сервиса',
      );
    if (inputFields.handle(path, method, body, send)) return true;
    if (method === 'POST') {
      if (path === root) {
        send(saveService(body), 201);
        return true;
      }
      if (path === root + '/discover') {
        send(await discover(body.machineId));
        return true;
      }
      if (path === root + '/refresh') {
        if (body.wait === true) {
          await refreshMachine(machine(body.machineId).id, { force: true });
          send({ ok: true });
          return true;
        }
        if (body.machineId) void refreshMachine(machine(body.machineId).id);
        else refreshAll();
        send({ ok: true }, 202);
        return true;
      }
      if (path === root + '/drafts') {
        const selected = machine(body.machineId);
        send(
          drafts.start(input(body, selected, { draft: true }), selected),
          202,
        );
        return true;
      }
    }
    const draft = /^\/api\/hub\/services\/drafts\/([a-f0-9-]+)$/.exec(path);
    if (draft && ['GET', 'DELETE'].includes(method)) {
      send(drafts.get(draft[1], method === 'DELETE'));
      return true;
    }
    const match =
      /^\/api\/hub\/services\/([a-f0-9-]+)(\/logs(?:\/(\d+))?)?$/.exec(path);
    if (match && method === 'GET') {
      const service = get(match[1]);
      if (match[2]) {
        const selected = machine(service.machineId);
        const source = serviceSources(service)[Number(match[3] || 0)];
        assert(
          source && serviceHasRuntime(selected, source),
          'Укажите источник логов сервиса',
          409,
        );
        send(
          await withMachine(
            selected,
            (execute) => readServiceLogs(execute, selected, { source }),
            controller.signal,
          ),
        );
      } else send({ ...snapshotOf(service), history: service.history || [] });
      return true;
    }
    if (match && !match[2] && method === 'PATCH') {
      send(saveService(body, get(match[1])));
      return true;
    }
    return false;
  }

  const startup = setImmediate(refreshAll);
  startup.unref();
  return {
    handle,
    get,
    inputFieldDefinitions: (id) => inputFields.list(id).map(({ label, type }) => ({ label, type })),
    readInputFieldSelection: inputFields.readSelection,
    saveCustomization,
    normalizeCard: input,
    chatDraft,
    verifyChatSources,
    saveChatDrafts,
    discover,
    refreshMachine,
    list: (settings) => listServices(store, settings).map(snapshotOf),
    forgetServices(ids) {
      for (const id of ids) observations.delete(id);
    },
    forgetMachine(id) {
      attempts.delete(id);
      drafts.forgetMachine(id);
    },
    close() {
      controller.abort();
      drafts.close();
      clearImmediate(startup);
      clearInterval(timer);
    },
  };
}
