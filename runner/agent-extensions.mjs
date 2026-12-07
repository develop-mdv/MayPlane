import { serviceChatCommand } from '../lib/service-chat.mjs';
import { hostSshMcpName } from './host-ssh-mcp.mjs';

const commandName = /^[\p{L}\p{N}_.:@-]{1,120}$/u;
const limit = 250;
const label = (value) => typeof value === 'string'
  ? value.replace(/\p{Cc}+/gu, ' ').trim().slice(0, 360)
  : '';
const list = (value) => Array.isArray(value) ? value.slice(0, limit) : [];

export function mcpAuthorization(params) {
  if (params.mode !== 'url' || typeof params.url !== 'string' || params.url.length > 8192) return null;
  try {
    const url = new URL(params.url);
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    return { url: url.href, host: url.host, reason: label(params.message), server: label(params.serverName) };
  } catch {
    return null;
  }
}

export function extensionScope(session) {
  return JSON.stringify([
    session.provider, session.machineId, session.cwd, session.projectId,
    session.accountId, session.profileId, session.model, session.reasoning,
  ]);
}

export function acpCommands(update) {
  const commands = new Map();
  for (const entry of list(update.availableCommands)) {
    const name = entry?.name;
    if (typeof name !== 'string' || !commandName.test(name)) continue;
    const direct = '/' + name;
    const command = direct.toLowerCase() === serviceChatCommand || name.startsWith('agent:')
      ? '/agent:' + name
      : direct;
    commands.set(command, {
      name: command,
      description: label(entry.description),
      hint: label(entry.input?.hint),
    });
  }
  return [...commands.values()];
}

async function codexSkills(runtime, forceReload = false) {
  const response = await runtime.rpc.request('skills/list', {
    cwds: [runtime.cwd],
    forceReload,
  }, 5000).catch(() => null);
  if (!response) return undefined;
  const seen = new Set();
  const skills = [];
  for (const skill of list(response.data?.[0]?.skills)) {
    if (skill?.enabled === false || typeof skill?.name !== 'string' ||
      !commandName.test(skill.name) || typeof skill.path !== 'string' || !skill.path ||
      seen.has(skill.name)) continue;
    seen.add(skill.name);
    skills.push(skill);
  }
  return skills;
}

export function codexSkillCommands(skills = []) {
  return skills.map((skill) => ({
    name: '/' + (['compact', 'services'].includes(skill.name.toLowerCase()) ||
      skill.name.startsWith('skill:') ? 'skill:' : '') + skill.name,
    title: label(skill.interface?.displayName),
    description: label(skill.shortDescription || skill.description),
    kind: 'skill',
  }));
}

async function codexMcp(runtime) {
  const servers = [];
  let cursor;
  do {
    const result = await runtime.rpc.request('mcpServerStatus/list', {
      ...(cursor ? { cursor } : {}),
      threadId: runtime.nativeId,
      detail: 'toolsAndAuthOnly',
      limit: 50,
    }, 5000).catch(() => null);
    if (!result || !Array.isArray(result.data)) return servers.length ? servers : undefined;
    servers.push(...result.data.slice(0, 50));
    if (cursor === result.nextCursor) break;
    cursor = result.nextCursor;
  } while (cursor && servers.length < limit);
  return servers;
}

export async function discoverCodexExtensions(runtime) {
  const [skills, servers, hooks, config] = await Promise.all([
    codexSkills(runtime, true),
    codexMcp(runtime),
    runtime.rpc.request('hooks/list', { cwds: [runtime.cwd] }, 5000).catch(() => null),
    runtime.rpc.request('config/read', { cwd: runtime.cwd }, 5000).catch(() => null),
  ]);
  runtime.skills = skills;
  const hookEntries = list(hooks?.data?.[0]?.hooks);
  const plugins = new Set();
  for (const item of [...skills ?? [], ...servers ?? [], ...hookEntries]) {
    if (label(item?.pluginId)) plugins.add(label(item.pluginId));
  }
  for (const [name, plugin] of Object.entries(config?.config?.plugins || {}).slice(0, limit)) {
    if (plugin?.enabled === true && label(name)) plugins.add(label(name));
  }
  const agents = Object.keys(config?.config?.agents || {}).slice(0, limit)
    .filter((name) => typeof config.config.agents[name] === 'object' && config.config.agents[name])
    .map(label).filter(Boolean);
  return {
    commands: [
      { name: '/compact', description: 'Сжать контекст текущего чата' },
      ...codexSkillCommands(skills),
    ],
    ...(plugins.size ? { plugins: [...plugins].slice(0, limit) } : {}),
    ...(agents.length ? { agents } : {}),
    ...(Array.isArray(hooks?.data) ? {
      hooks: hookEntries.flatMap((hook) => {
        const event = label(hook?.eventName);
        return event ? [{
          event,
          source: label(hook.pluginId || hook.source),
          enabled: hook.enabled !== false,
          status: label(hook.trustStatus),
        }] : [];
      }),
    } : {}),
    ...(servers ? {
      mcp: servers.flatMap((server) => {
        const name = label(server?.name);
        return name && name !== hostSshMcpName ? [{
          name,
          status: label(server.runtimeStatus || server.authStatus),
          tools: Object.keys(server.tools || {}).slice(0, 60).map(label).filter(Boolean),
        }] : [];
      }),
    } : {}),
  };
}

// Only names returned by this chat's agent can bind a skill or an aliased ACP command.
export async function resolveAgentCommand(runtime, text) {
  const match = /^(\/[^\s]+)(?=\s|$)/u.exec(text);
  if (!match) return null;
  const [name] = match;
  if (runtime.provider !== 'codex') {
    if (!runtime.commands?.some((command) => command.name === name)) return null;
    return { text: name.startsWith('/agent:') ? '/' + text.slice(7) : text };
  }
  if (name === '/compact') return { compact: true };
  if (!commandName.test(name.slice(1))) return null;
  runtime.skills ??= await codexSkills(runtime);
  const index = codexSkillCommands(runtime.skills).findIndex((command) => command.name === name);
  if (index < 0) return null;
  const { name: skillName, path } = runtime.skills[index];
  return {
    text: '$' + skillName + text.slice(name.length),
    skill: { type: 'skill', name: skillName, path },
  };
}
