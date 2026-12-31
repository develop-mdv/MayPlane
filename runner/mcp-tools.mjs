import { createHash } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';
import { metricSample } from '../lib/machine-metrics.mjs';
import { isSshMachine, visibleChatMentions } from '../lib/chat-references.mjs';
import { serviceChatBlock, serviceChatRequest } from '../lib/service-chat.mjs';
import {
  allServiceMetrics,
  serviceCustomizationBlock,
  serviceMetricKey,
  serviceMetricTone,
} from '../lib/service-customization.mjs';
import { projectPath, providers } from './machine-process.mjs';
import { assert, redact } from './security.mjs';
import {
  serviceBinding,
  serviceHasRuntime,
  serviceSource,
  serviceSources,
  serviceUrl,
  sourceLabel,
} from './service-model.mjs';
import {
  controlServiceSource,
  withServiceMachine,
  readServiceLogs,
} from './service-runtime.mjs';
import { commandOperation, executeCommand } from './host-ssh-tools.mjs';
import { agentSelection, permittedAccounts } from './mcp-agents.mjs';
import { resolveMcpMentions } from './mcp-mentions.mjs';
import { prepareMcpDrafts } from './mcp-drafts.mjs';

const active = ['running', 'connecting', 'approval'];
const digest = (value) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
const unavailable = () => assert(false, 'Target unavailable', 403);
const pick = (obj, keys) =>
  Object.fromEntries(
    keys.filter((k) => obj[k] !== undefined).map((k) => [k, obj[k]]),
  );
const safeLink = (value) => {
  try {
    const url = new URL(value);
    if (
      !/(?:\/(?:webhooks?|invite|reset-password|magic-link|bot\d+)[/:]|mp[co][ar]?_|github_pat_|gh[pousr]_|sk-[\w-]{8,})/i.test(
        url.pathname,
      ) &&
      !url.search &&
      !url.hash &&
      !url.username &&
      !url.password &&
      ['https:', 'http:'].includes(url.protocol)
    )
      return url.href;
  } catch {}
};

// Only free text explicitly requested by the owner goes through this filter.
// It is defense in depth: no credential records, tool calls, raw cards or
// permission payloads are serialized in the first place.
export function scrub(value, secrets = []) {
  return stripVTControlCharacters(redact(value, secrets))
    .replace(
      /-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]*PRIVATE KEY-----|$)/g,
      '[REDACTED]',
    )
    .replace(
      /\b(?:Bearer|Basic)\s+\S+|\b(?:mpoa_|mpor_|mpc_|sk-|gh[pousr]_|github_pat_|xox[baprs]-)[\w-]{8,}/gi,
      '[REDACTED]',
    )
    .replace(
      /\b(?:[\w-]{0,96}(?:password|passwd|passphrase|secret|token|api[_-]?key|authorization|cookie|private[_-]?key))["']?\s*[:=]\s*[^\r\n]*/gi,
      '[REDACTED]',
    )
    .replace(
      /\b[a-zA-Z][a-zA-Z0-9+.-]{0,20}:\/\/[^\s]+/g,
      (url) => safeLink(url) || '[REDACTED URL]',
    )
    .replace(/[\p{Cf}]/gu, '');
}

function page(items, args, fn) {
  const offset = args.offset || 0;
  const end = offset + (args.limit || 25);
  return {
    items: items.slice(offset, end).map(fn),
    total: items.length,
    ...(end < items.length ? { nextOffset: end } : {}),
  };
}

// Service outputs may still be streaming, or may have stopped mid-proposal.
// Only expose prose here. The draft tool returns individually checked fields.
function conversationText(message) {
  const { content, serviceOutput, serviceCustomizationOutput } = message;
  if (!serviceOutput && !serviceCustomizationOutput) return content;
  const text =
    (serviceOutput
      ? serviceChatBlock(content)
      : serviceCustomizationBlock(content)
    )?.text ?? content;
  if (/^\s*[{[]/.test(text)) return '';
  return text
    .split(
      /(?:^|\n)[ \t]*(?:`{3,}|~{3,})[ \t]*(?:mayplane-service|json)/i,
      1,
    )[0]
    .trimEnd();
}

// Keep opaque IDs exact for subsequent calls. Never return raw CLI options,
// descriptions, authentication hints, or identifiers that need redaction.
function modelPage(catalog, account, args, secrets) {
  const valid = (id, max) =>
    typeof id === 'string' &&
    id &&
    id.length <= max &&
    id.trim() === id &&
    !/[\p{Cc}\p{Cf}]/u.test(id) &&
    scrub(id, secrets) === id;
  const models = catalog.models.filter(
    ({ id }) =>
      valid(id, 500) && (!account.models.length || account.models.includes(id)),
  );
  const defaultModelId = models.find(
    ({ id }) => id === catalog.defaultModelId,
  )?.id;
  return {
    provider: args.provider,
    accountId: account.accountId,
    agentModes: catalog.agentModes,
    requiresModel: !!account.models.length,
    ...(defaultModelId ? { defaultModelId } : {}),
    ...page(models, args, (m) => {
      const reasoning = (m.reasoning || [])
        .map((r) => r.id)
        .filter((id) => valid(id, 120))
        .slice(0, 24);
      return {
        id: m.id,
        reasoning,
        ...(reasoning.includes(m.defaultReasoning)
          ? { defaultReasoning: m.defaultReasoning }
          : {}),
      };
    }),
  };
}

function chatBinding(chat, startDrafting = false) {
  return [
    chat.id,
    chat.machineId,
    chat.projectId,
    chat.cwd,
    chat.provider,
    chat.model,
    chat.reasoning,
    chat.agentMode,
    chat.mode,
    chat.accountId,
    chat.autoApprove,
    chat.archived,
    startDrafting || chat.serviceDrafting,
    chat.nativeSource,
    chat.mcpConnectionId,
    ...(chat.mcpGrantId ? [chat.mcpGrantId] : []),
  ];
}

// A refreshed bearer keeps its grant. A second login (even by the same
// client) cannot inherit another session's tasks or a static token's tasks.
function ownsTask(c, chat) {
  return (
    !chat.nativeSource &&
    !chat.nativeHandoffPending &&
    chat.mcpConnectionId === c.id &&
    chat.mcpGrantId === c.grantId
  );
}

export function createMcpTools({
  store,
  hub: { services, dispatch, withMachine = withServiceMachine },
  panelUrl,
}) {
  const link = (kind, id) =>
    panelUrl() + '/#' + kind + '=' + encodeURIComponent(id);
  const records = (kind) =>
    store.db
      .prepare(
        "SELECT data FROM settings WHERE json_extract(data,'$.recordType')=?",
      )
      .all(kind)
      .map((row) => JSON.parse(row.data));
  const readable = (c, id) => c.machineIds.includes(id);
  const readableContext = (c, chat) =>
    !chat.mcpContextIds || chat.mcpContextIds.every((id) => readable(c, id));
  const record = (c, id, kind) => {
    const x = store.get('settings', id);
    if (x?.recordType !== kind || !readable(c, x.machineId)) unavailable();
    return x;
  };
  function readableMentions(c, references) {
    return visibleChatMentions(references).flatMap(({ kind, id }) => {
      try {
        const machineId =
          kind === 'machine'
            ? id
            : kind === 'project'
              ? record(c, id, 'workspace').machineId
              : services.get(id).machineId;
        if (readable(c, machineId) && store.get('servers', machineId))
          return [{ kind: kind === 'machine' ? 'server' : kind, id }];
      } catch (error) {
        if (![403, 404].includes(error.status)) throw error;
      }
      return [];
    });
  }
  function serverCard(m, details = false) {
    return {
      kind: 'server',
      id: m.id,
      name: scrub(m.name),
      transport: m.transport || 'ssh',
      platform: m.platform,
      status: m.status,
      metrics: metricSample(m),
      ...(details
        ? {
            history: (m.history || [])
              .slice(-12)
              .map((sample) =>
                metricSample({ ...sample, checkedAt: sample.at }),
              ),
          }
        : {}),
      panelUrl: link('server', m.id),
    };
  }
  function projectCard(p) {
    return {
      id: p.id,
      name: scrub(p.name),
      serverId: p.machineId,
      path: scrub(p.path),
      panelUrl: link('project', p.id),
    };
  }
  function serviceCard(s, c, details = false) {
    const project = s.projectId && store.get('settings', s.projectId);
    const card = {
      kind: 'service',
      id: s.id,
      serverId: s.machineId,
      name: scrub(s.name),
      projectId: project && readable(c, project.machineId) ? project.id : null,
      environment: scrub(s.environment || ''),
      url:
        safeLink(s.url) ||
        safeLink(s.page?.type === 'external' ? s.page.url : ''),
      panelUrl: link('service', s.id),
      status: s.status,
      health: s.health,
      checkedAt: s.checkedAt,
      httpStatus: s.http?.code,
      cpuCores: s.cpuCores,
      memoryBytes: s.memoryBytes,
      restarts: s.restarts,
    };
    if (details) {
      card.components = serviceSources(s).map((src, i) => ({
        source: i + 1,
        type: src.type,
        name: scrub(sourceLabel(src)),
        status: s.components?.[i]?.status || s.status,
      }));
      card.metrics = allServiceMetrics(s.customization).flatMap((metric) => {
        const value = s.customMetricValues?.[serviceMetricKey(metric)];
        return Number.isFinite(value)
          ? [
              {
                label: scrub(metric.label),
                value,
                unit: scrub(metric.unit || ''),
                tone: serviceMetricTone(metric, value),
              },
            ]
          : [];
      });
      const sections = [s.customization, ...(s.customization?.sections || [])];
      card.links = sections
        .flatMap((section) =>
          (section?.fields || []).flatMap((field) => {
            const url = field.type === 'link' && safeLink(field.url);
            return url ? [{ label: scrub(field.label), url }] : [];
          }),
        )
        .slice(0, 12);
    }
    return card;
  }
  function chatCard(s, ownTask = false) {
    return {
      chatId: s.id,
      serverId: s.machineId,
      projectId: s.projectId,
      provider: s.provider,
      ...(ownTask && s.mcpTurn && s.mcpSelection
        ? pick(s.mcpSelection, [
            'accountId',
            'model',
            'reasoning',
            'agentMode',
            'mode',
          ])
        : {}),
      status: s.status,
      updatedAt: s.updatedAt,
      ...(ownTask && s.mcpTurn && active.includes(s.status)
        ? { autoApproveTurn: !!s.mcpTurnId && s.mcpAutoApprove === true }
        : {}),
      ...(ownTask && s.mcpTurn && s.serviceDrafting
        ? { serviceDrafting: true }
        : {}),
      panelUrl: link('chat', s.id),
      ...(s.status === 'approval'
        ? { awaitingOwner: true, approvalUrl: panelUrl() + '/#approvals' }
        : {}),
    };
  }

  // Resolve the target from records, never from a host/path supplied alongside
  // its id. Bind decisions to machine identity, component and chat context.
  function prepare(c, key, a) {
    const project = a.projectId && record(c, a.projectId, 'workspace');
    const chat = a.chatId && record(c, a.chatId, 'session');
    const service = a.serviceId && services.get(a.serviceId);
    const serverId =
      a.serverId || service?.machineId || chat?.machineId || project?.machineId;
    if (serverId && !readable(c, serverId)) unavailable();
    const m = serverId && store.get('servers', serverId);
    if (serverId && !m) unavailable();
    if (
      chat &&
      (!readableContext(c, chat) ||
        (key !== 'get_chat_messages' && !ownsTask(c, chat)))
    )
      unavailable();
    const draftTool = ['get_service_drafts', 'save_service_drafts'].includes(
      key,
    );
    if (
      (draftTool || ['send_message', 'get_task_result'].includes(key)) &&
      !chat.mcpTurn
    )
      unavailable();
    const drafts = draftTool
      ? prepareMcpDrafts(c, key, a, chat, store, services, scrub, safeLink)
      : undefined;
    // Continue only the last MCP selection, never an owner's implicit SSH
    // targets. Resolve and show it again before each new delegation.
    const references = ['create_task', 'send_message'].includes(key)
      ? resolveMcpMentions(
          c,
          {
            ...a,
            mentions:
              a.mentions ??
              (chat?.serviceDrafting
                ? chat.secret.mcpDraftMentions
                : undefined),
          },
          store,
          services,
        )
      : undefined;
    const startDrafting =
      references && !!serviceChatRequest(references.message);
    const labels = drafts?.labels || references?.labels;
    const selection = ['list_models', 'create_task', 'send_message'].includes(
      key,
    )
      ? agentSelection(store, c, m, key, a, chat)
      : undefined;
    if (key === 'register_service' && project && project.machineId !== serverId)
      unavailable();
    if (a.url) serviceUrl(a.url);
    if (a.path) projectPath(a.path, m.platform);
    if (key === 'register_service') serviceSource(a);
    if (key === 'server_exec') {
      if (!isSshMachine(m)) unavailable();
      commandOperation(m, a);
    }
    const sources = service && serviceSources(service);
    const source = sources?.[(a.source ?? (sources.length === 1 ? 1 : 0)) - 1];
    if (
      ['get_service_logs', 'control_service'].includes(key) &&
      (!source || !serviceHasRuntime(m, source))
    )
      unavailable();
    const machineBinding = m && [
      m.id,
      m.name,
      m.transport,
      m.host,
      m.port,
      m.username,
      m.fingerprint,
      m.updatedAt,
      m.secret,
      m.agentAccounts,
    ];
    const binding = digest([
      machineBinding,
      project && [project.id, project.name, project.path],
      service && [
        serviceBinding(service),
        service.name,
        service.environment,
        service.url,
      ],
      selection?.account,
      chat && chatBinding(chat, startDrafting),
      key === 'cancel_task' && [
        chat.mcpTurn,
        chat.mcpTurnId,
        chat.secret.historyHints?.lastUser,
        active.includes(chat.status),
      ],
      ...(references?.mentions.length ? [references.binding] : []),
      ...(drafts ? [drafts.binding] : []),
    ]);
    const address =
      m && isSshMachine(m)
        ? m.username + '@' + m.host + ':' + (m.port || 22)
        : m?.transport;
    const target = [
      m?.name,
      address,
      project?.name,
      project?.path,
      service?.name,
      source && sourceLabel(source),
      chat?.provider,
      chat?.cwd,
      chat?.mode,
    ]
      .filter(Boolean)
      .join(' · ');
    const details = [
      target ||
        (key === 'list_chats' &&
          store
            .list('servers')
            .filter(({ id }) => readable(c, id))
            .map(({ name }) => name)
            .join(', ')),
      JSON.stringify(
        Object.fromEntries(
          Object.entries(
            references?.mentions.length
              ? {
                  ...a,
                  mentions: references.mentions.map(({ kind, id }) => ({
                    kind,
                    id,
                  })),
                }
              : a,
          ).filter(([k]) => !['command', 'message'].includes(k)),
        ),
        null,
        2,
      ),
      ...(labels || []).map((entry) =>
        typeof entry === 'string' ? entry : entry.label,
      ),
      a.command || references?.message || a.message,
    ]
      .filter(Boolean)
      .join('\n\n');
    return {
      m,
      chat,
      project,
      service,
      source,
      selection,
      references,
      drafts,
      requiresReview: drafts?.requiresReview,
      labels: labels?.length ? labels : undefined,
      binding,
      summary: [
        key,
        service?.name || project?.name || m?.name || chat?.provider,
      ]
        .filter(Boolean)
        .join(' · '),
      details,
      target: target || details.split('\n')[0],
    };
  }

  async function run(c, key, a, ctx) {
    const { check, signal } = ctx;
    const { m, project, chat, service, source, selection, references, drafts } =
      check();
    const scope = (x) =>
      readable(c, x.machineId) &&
      (!a.serverId || a.serverId === x.machineId) &&
      (!a.projectId || a.projectId === x.projectId);
    const invoke = (path, body, method = 'POST', verify = check) =>
      dispatch(path, method, body, {
        id: c.id,
        name: c.name,
        grantId: c.grantId,
        check: verify,
        // For unattended work, pin the approved machine, account and chat
        // settings through each native approval, beyond the HTTP request.
        turn:
          ctx.turn && c.rules.delegate === 'auto'
            ? { ...ctx.turn, checkActive: verify }
            : ctx.turn,
        ...(references
          ? {
              targets: references.targets.length ? references.targets : [m.id],
              rules: c.rules,
            }
          : {}),
      });
    const secrets = Object.values(m?.secret || {}).filter(
      (x) => typeof x === 'string',
    );
    switch (key) {
      case 'list_servers':
        return page(
          store.orderedServers().filter((x) => readable(c, x.id)),
          a,
          (x) => serverCard(x),
        );
      case 'get_server':
        return serverCard(m, true);
      case 'list_projects':
        return page(records('workspace').filter(scope), a, projectCard);
      case 'get_project':
        return {
          ...projectCard(project),
          services: services
            .list()
            .filter(scope)
            .map((x) => serviceCard(x, c))
            .slice(0, 50),
        };
      case 'list_services':
        return page(services.list().filter(scope), a, (x) => serviceCard(x, c));
      case 'get_service':
        return serviceCard(
          services.list().find((x) => x.id === service.id),
          c,
          true,
        );
      case 'discover_services': {
        const { candidates } = await services.discover(m.id, signal);
        return page(candidates, a, (x) => ({
          name: scrub(x.name),
          status: x.status,
          serviceId: x.serviceId,
          source: x.source,
        }));
      }
      case 'get_service_logs': {
        const { lines } = await withMachine(
          m,
          (execute) => readServiceLogs(execute, m, { source }),
          signal,
        );
        return {
          serviceId: service.id,
          lines: scrub(
            lines
              .map((x) => [x.at, x.text].filter(Boolean).join(' '))
              .join('\n'),
            secrets,
          )
            .split('\n')
            .slice(-(a.limit || 40))
            .map((x) => x.slice(0, 2000)),
        };
      }
      case 'list_accounts':
        return page(
          permittedAccounts(store, c, m, a.provider),
          a,
          ({ accountId, isDefault, models }) => ({
            accountId,
            provider: a.provider,
            isDefault,
            requiresModel: !!models.length,
          }),
        );
      case 'list_models': {
        const { account } = selection;
        const catalog = await invoke(
          'machines/' + m.id + '/agents/' + a.provider + '/models',
          {
            projectId: project?.id,
            accountId:
              account.accountId === 'native' ? null : account.accountId,
            model: a.model,
          },
        );
        return modelPage(catalog, account, a, secrets);
      }
      case 'list_agents':
        return {
          providers: Object.entries(providers).map(([id, p]) => ({
            id,
            name: p.name,
          })),
          tasks: page(
            records('session').filter(
              (x) => scope(x) && ownsTask(c, x) && active.includes(x.status),
            ),
            a,
            (s) => chatCard(s, true),
          ),
        };
      case 'list_chats':
        return page(
          records('session')
            .filter((x) => scope(x) && readableContext(c, x))
            .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
          a,
          (x) => ({
            ...chatCard(x),
            title: scrub(
              store.sessionTitle(x.id, x.machineId),
              Object.values(
                store.get('servers', x.machineId)?.secret || {},
              ).filter((v) => typeof v === 'string'),
            ).slice(0, 100),
          }),
        );
      case 'get_chat_messages':
      case 'get_task_result': {
        for (const id of chat.mcpContextIds || []) {
          if (id === m.id) continue;
          const other = store.get('servers', id);
          secrets.push(
            ...Object.values(other?.secret || {}).filter(
              (value) => typeof value === 'string',
            ),
          );
        }
        let messages = store.history.conversation(
          chat.id,
          key === 'get_task_result' ? 1 : a.limit || 10,
        );
        if (key === 'get_task_result')
          messages = messages
            .slice(messages.findLastIndex((x) => x.role === 'user') + 1)
            .slice(-1);
        return {
          ...chatCard(chat),
          messages: messages.slice(-(a.limit || 10)).map((x) => {
            const mentions =
              x.role === 'user' && readableMentions(c, x.mentions);
            return {
              role: x.role,
              at: x.createdAt,
              content: scrub(conversationText(x), secrets).slice(0, 4000),
              ...(x.command === '/services' ? { command: x.command } : {}),
              ...(mentions?.length ? { mentions } : {}),
            };
          }),
        };
      }
      case 'get_service_drafts':
        return { ...drafts.result, panelUrl: link('chat', chat.id) };
      case 'save_service_drafts': {
        const { results } = await invoke(
          'sessions/' + chat.id + '/service-drafts/' + a.batchId + '/save',
          { ids: a.cardIds },
        );
        return {
          chatId: chat.id,
          batchId: a.batchId,
          results: results.map(({ id, serviceId, existing, updated }) => ({
            cardId: id,
            serviceId,
            existing,
            updated: !!updated,
            panelUrl: link('service', serviceId),
          })),
        };
      }
      case 'get_task_status':
        return chatCard(chat, true);
      case 'create_task':
      case 'send_message': {
        const s =
          chat ||
          (await invoke('sessions', {
            machineId: m.id,
            projectId: project?.id,
            ...selection.parameters,
            accountId:
              selection.account.accountId === 'native'
                ? null
                : selection.account.accountId,
          }));
        ctx.chatId = s.id;
        // A newly created chat did not exist when the owner approved the
        // operation. Pin its settings across every wait before the first turn.
        const startDrafting = !!serviceChatRequest(references.message);
        const expected = digest(chatBinding(s, startDrafting));
        const verify = chat
          ? check
          : () => {
              check();
              const current = record(c, s.id, 'session');
              if (
                !ownsTask(c, current) ||
                digest(chatBinding(current, startDrafting)) !== expected
              )
                unavailable();
            };
        verify();
        await invoke(
          'sessions/' + s.id + '/message',
          { message: references.message, mentions: references.mentions },
          'POST',
          verify,
        );
        return chatCard(record(c, s.id, 'session'), true);
      }
      case 'cancel_task':
        if (!active.includes(chat.status) || !chat.mcpTurn) unavailable();
        await invoke('sessions/' + chat.id + '/stop', {});
        return chatCard(record(c, chat.id, 'session'));
      case 'create_project':
        return projectCard(
          await invoke('projects', {
            machineId: m.id,
            name: a.name,
            path: a.path,
          }),
        );
      case 'rename_project':
        return projectCard(
          await invoke('projects/' + project.id, { name: a.name }, 'PATCH'),
        );
      case 'register_service':
      case 'update_service': {
        const fields = pick(a, ['name', 'url', 'environment']);
        const updated = service
          ? await invoke('services/' + service.id, fields, 'PATCH')
          : await invoke('services', {
              ...fields,
              source: serviceSource(a),
              machineId: m.id,
              projectId: project?.id,
            });
        return serviceCard(updated, c);
      }
      case 'update_server':
        return serverCard(
          await invoke(
            'machines/' + m.id + '/metadata',
            pick(a, ['name', 'notes']),
            'PATCH',
          ),
        );
      case 'control_service': {
        const instances = await withMachine(
          m,
          (execute) => controlServiceSource(execute, source, a.action, check),
          signal,
          { gracefulAbort: true },
        );
        void services.refreshMachine(m.id, { force: true, repeat: true });
        return {
          serviceId: service.id,
          action: a.action,
          source: sourceLabel(source),
          instances,
        };
      }
      case 'server_exec': {
        // Never send arbitrary shell output (files, environment, keys) to a model.
        const { exitCode } = await executeCommand(
          m,
          a.command,
          secrets,
          signal,
          check,
        );
        return { serverId: m.id, exitCode };
      }
      default:
        unavailable();
    }
  }
  return { prepare, run };
}
