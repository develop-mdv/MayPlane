import { createHash } from 'node:crypto';
import { inlineMentionRanges, mentionText } from '../lib/chat-references.mjs';
import {
  serviceChatDefaultRequest,
  splitServiceChatCommand,
} from '../lib/service-chat.mjs';
import { assert } from './security.mjs';
import { serviceBinding } from './service-model.mjs';

const digest = (value) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
const available = (condition) => assert(condition, 'Target unavailable', 403);

// Pin connection settings without persisting credentials in an approval or
// invalidating it whenever the machine reports new telemetry.
export function mcpMachineBinding(m) {
  return digest([
    m.id,
    m.name,
    m.transport,
    m.platform,
    m.host,
    m.alternateHost,
    m.port,
    m.username,
    m.fingerprint,
    m.updatedAt,
    m.secret,
    m.agentAccounts,
  ]);
}

function getEntity(kind, id, store, services) {
  if (kind === 'machine') return null;
  if (kind === 'project') {
    const project = store.get('settings', id);
    available(project?.recordType === 'workspace');
    return project;
  }
  available(kind === 'service');
  try {
    const service = services.get(id);
    available(service);
    return service;
  } catch (error) {
    if (error.status !== 404) throw error;
    available(false);
  }
}

export function resolveMcpMentions(c, args, store, services) {
  const resolved = [];
  let message = args.message;
  if (args.mentions?.length) {
    const command = splitServiceChatCommand(message);
    // Appending @tokens must not replace the default task of a bare /services.
    if (command && !command.content.trim())
      message = message.trimEnd() + ' ' + serviceChatDefaultRequest;
  }
  const original = message;
  for (const reference of args.mentions || []) {
    const { id } = reference;
    const kind = reference.kind === 'server' ? 'machine' : reference.kind;
    const entity = getEntity(kind, id, store, services);
    const machineId = entity ? entity.machineId : id;
    available(c.machineIds.includes(machineId));
    const machine = store.get('servers', machineId);
    available(machine && machine.id === machineId);
    const name = entity ? entity.name : machine.name;
    available(name && !/[\p{Cc}\p{Cf}]/u.test(name + machine.name));
    const text = mentionText(name);
    available(text.length <= 512);
    const binding = digest([
      kind,
      id,
      name,
      mcpMachineBinding(machine),
      kind === 'project' && entity.path,
      kind === 'service' && [
        serviceBinding(entity),
        entity.directory,
        entity.projectId,
        entity.url,
        entity.environment,
      ],
    ]);

    // Text may position an already-authorized ID, never select another object.
    // Ambiguous labels get their own explicit token instead.
    const [range] = inlineMentionRanges(original, [{ text }]);
    let start;
    if (
      range &&
      !resolved.some(
        ({ mention }) => range.start < mention.end && range.end > mention.start,
      )
    ) {
      start = range.start;
    } else {
      message += ' ';
      start = message.length;
      message += text;
    }
    resolved.push({
      mention: { kind, id, start, end: start + text.length },
      label: entity ? text + ' · ' + machine.name : text,
      machineId,
      binding,
    });
  }
  resolved.sort((a, b) => a.mention.start - b.mention.start);
  return {
    message,
    mentions: resolved.map((entry) => entry.mention),
    targets: [...new Set(resolved.map((entry) => entry.machineId))],
    labels: resolved.map((entry) => entry.label),
    binding: resolved.map((entry) => entry.binding),
  };
}
