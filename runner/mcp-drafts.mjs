import { assert } from './security.mjs';
import { mcpMachineBinding } from './mcp-mentions.mjs';
import { customizationRevision } from './service-customization.mjs';
import { serviceSources, sourceKey, sourceLabel } from './service-model.mjs';

const available = (value) => assert(value, 'Target unavailable', 403);

// A "create" can match an existing card when the normal chat save deduplicates
// sources. This matters in particular when it adds empty input definitions.
function possibleMatches(fields, registry) {
  const keys = new Set(serviceSources(fields).map(sourceKey));
  return registry.filter((service) => {
    if (service.machineId !== fields.machineId) return false;
    const sources = serviceSources(service);
    return keys.size
      ? sources.some((source) => keys.has(sourceKey(source)))
      : !sources.length &&
          fields.name.toLowerCase() === service.name.toLowerCase() &&
          fields.directory === service.directory;
  });
}

// Only the latest delegated turn can publish drafts. The raw proposal, card
// text, health URLs, input definitions and diagnostics never leave the panel.
export function prepareMcpDrafts(
  c,
  key,
  a,
  chat,
  store,
  services,
  scrub,
  safeLink,
) {
  const saving = key === 'save_service_drafts';
  const turn = chat.secret.mcpDraftTurnId;
  const batches = (chat.secret.serviceBatches || []).filter(
    (batch) =>
      turn &&
      batch.mcpTurnId === turn &&
      !batch.replaced &&
      (!saving || batch.id === a.batchId),
  );
  if (saving) available(batches.length === 1);
  assert(
    !chat.archived &&
      !['running', 'connecting', 'approval'].includes(chat.status),
    'Chat unavailable',
    409,
  );

  const binding = [turn];
  const labels = [];
  let registry;
  let requiresReview = false;
  const result = { chatId: chat.id, batches: [] };
  for (const batch of batches) {
    const selected = saving
      ? batch.cards.filter((card) => a.cardIds.includes(card.id))
      : batch.cards;
    if (saving)
      available(selected.length && selected.length === a.cardIds.length);
    binding.push(batch.id, batch.warnings.length, selected);

    const machine = (id) => {
      available(c.machineIds.includes(id) && batch.mcpMachineIds?.includes(id));
      const m = store.get('servers', id);
      available(m?.id === id);
      binding.push(mcpMachineBinding(m));
      return m;
    };
    const project = ({ machineId, projectId }) => {
      if (!projectId) return;
      const p = store.get('settings', projectId);
      available(p?.recordType === 'workspace' && p.machineId === machineId);
      binding.push([p.id, p.name, p.machineId, p.path]);
      return p;
    };
    const cards = selected.map(({ id, fields, edit, result: receipt }) => {
      const m = machine(fields.machineId);
      const p = project(fields);
      const serviceId = receipt?.serviceId || edit?.serviceId;
      const previous = serviceId && services.get(serviceId);
      if (serviceId) available(previous?.id === serviceId);
      let from;
      if (previous) {
        from = machine(previous.machineId);
        project(previous);
        const revision = customizationRevision(previous, true);
        binding.push([previous.id, revision]);
        if (edit && !receipt)
          assert(revision === edit.revision, 'Service changed', 409);
      }
      if (fields.customization?.metricsMachineId)
        machine(fields.customization.metricsMachineId);

      const secrets = [m, from].flatMap((record) =>
        Object.values(record?.secret || {}).filter(
          (v) => typeof v === 'string',
        ),
      );
      const clean = (text) => scrub(text, secrets).replace(/[\p{Cc}]/gu, ' ');
      const url =
        fields.url && clean(fields.url) === fields.url
          ? safeLink(fields.url)
          : undefined;
      const components = serviceSources(fields).map((source) => ({
        type: source.type,
        name: clean(sourceLabel(source)),
      }));
      const action = edit ? 'update' : 'create';
      const moved = from && from.id !== m.id;
      const advanced = ['healthUrl', 'page', 'customization'].filter(
        (name) => fields[name] || previous?.[name],
      );
      if (fields.inputFields?.length) advanced.push('inputFields');
      const needsReview = !receipt && !!(advanced.length || moved);
      const machineLabel = (record) =>
        clean(record.name) + ' (' + record.id.slice(0, 8) + ')';
      const summary = [
        moved ? machineLabel(from) + ' → ' + machineLabel(m) : machineLabel(m),
        p && clean(p.name),
        edit && previous.name !== fields.name
          ? clean(previous.name) + ' → ' + clean(fields.name)
          : clean(fields.name),
        clean(fields.environment || ''),
        components.map(({ type, name }) => type + ' ' + name).join(', ') ||
          'manual',
        url,
      ];
      if (saving && !receipt) {
        if (!edit) {
          const matches = possibleMatches(
            fields,
            (registry ??= services.list()),
          );
          binding.push(
            matches.map((s) => [s.id, customizationRevision(s, true)]),
          );
          for (const match of matches) summary.push('≈ ' + clean(match.name));
        }
        if (needsReview) requiresReview = true;
        if (edit) {
          for (const key of [
            'projectId',
            'environment',
            'url',
            'directory',
            'repo',
            'notes',
            'description',
          ])
            if (previous[key] !== fields[key])
              summary.push(key + (fields[key] ? '' : ' → ∅'));
        }
        summary.push(...advanced);
      }
      labels.push({
        action: receipt ? 'saved' : action,
        label: summary.filter(Boolean).join(' · '),
      });
      return {
        cardId: id,
        serverId: m.id,
        projectId: p?.id || null,
        ...(serviceId ? { serviceId } : {}),
        action,
        saved: !!receipt,
        name: clean(fields.name),
        environment: clean(fields.environment || ''),
        ...(url ? { url } : {}),
        components,
        requiresReview: needsReview,
      };
    });
    result.batches.push({
      batchId: batch.id,
      cards,
      warningCount: batch.warnings.length,
    });
  }
  return { result, binding, labels, requiresReview };
}
