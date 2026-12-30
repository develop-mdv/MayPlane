import { stripVTControlCharacters } from 'node:util';
import { sshActions, sshCommandOutcome } from '../lib/chat-references.mjs';
import { sameWorkspaceDirectory } from '../lib/service-workspace.mjs';
import { assert, redact } from './security.mjs';
import { serviceUrl, sourceKey, sourceLabel } from './service-model.mjs';
import {
  checkServiceHttp,
  controlServiceSource,
  inspectServices,
  readServiceLogs,
  runtimeError,
  withServiceMachine,
} from './service-runtime.mjs';
import { connect, metrics, runCommand } from './ssh.mjs';

const maxCommandLength = 8192;
const maxCommandOutput = 32768;

const target = {
  type: 'string',
  description: 'The exact target value supplied by MayPlane in this turn.',
};
const source = {
  type: 'integer',
  minimum: 1,
  description:
    'The source number from the selected service card. Required for cards with several sources.',
};

function needsOwnerApproval(name) {
  return name === 'service_control' || name === 'server_exec';
}

export function isSshToolApproval(params, targets) {
  const meta = params._meta;
  const schema = params.requestedSchema;
  return (
    params.mode === 'form' &&
    meta?.codex_approval_kind === 'mcp_tool_call' &&
    needsOwnerApproval(meta.tool_name) &&
    targets.has(meta.tool_params?.target) &&
    schema?.type === 'object' &&
    schema.properties != null &&
    typeof schema.properties === 'object' &&
    !Array.isArray(schema.properties) &&
    Object.keys(schema.properties).length === 0 &&
    !schema.required?.length
  );
}

function tool(name, description, fields = {}, required = []) {
  const needsApproval = needsOwnerApproval(name);
  return {
    name,
    description,
    inputSchema: {
      type: 'object',
      properties: { target, ...fields },
      required: ['target', ...required],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: !needsApproval,
      destructiveHint: needsApproval,
      openWorldHint: true,
    },
  };
}

export const hostSshTools = [
  tool(
    'server_status',
    'Read live system and resource metrics over SSH for a mentioned server or the server of a mentioned service.',
  ),
  tool(
    'server_services',
    'List Docker, Compose, and systemd sources on a mentioned server, or sources in the working directory of a mentioned service card.',
  ),
  tool(
    'server_exec',
    'Run a non-interactive Bash command on one selected SSH server as its configured user. The owner approves the exact command and server before execution. Returns combined stdout/stderr and the exit code. Call once per requested machine target.',
    {
      command: {
        type: 'string',
        minLength: 1,
        maxLength: maxCommandLength,
        description:
          'The shell command or multiline script, including any pipes or redirections.',
      },
    },
    ['command'],
  ),
  tool(
    'service_status',
    'Check the configured sources and optional HTTP health endpoint of a mentioned service.',
  ),
  tool(
    'service_logs',
    'Read recent logs for one configured source of a mentioned service.',
    { source },
  ),
  tool(
    'service_control',
    'Request owner approval to start, stop, or restart one configured source of a mentioned service.',
    { source, action: { type: 'string', enum: Object.keys(sshActions) } },
    ['action'],
  ),
];

function clean(value, secrets) {
  return redact(stripVTControlCharacters(value), secrets);
}

function result(data, secrets = [], isError = false) {
  const text = JSON.stringify(data, (_, value) =>
    typeof value === 'string' ? clean(value, secrets) : value,
  );
  return { content: [{ type: 'text', text }], ...(isError ? { isError } : {}) };
}

export function commandOperation(machine, args) {
  const command =
    typeof args.command === 'string' && args.command.replaceAll('\r\n', '\n');
  assert(
    command &&
      command.trim() &&
      command.length <= maxCommandLength &&
      // Only tabs and newlines may affect how the command is displayed for approval.
      // eslint-disable-next-line no-control-regex
      !/[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Bidi_Control}]/u.test(command),
    `Введите команду длиной до ${maxCommandLength} символов без управляющих кодов`,
  );
  const host = machine.host.includes(':') ? `[${machine.host}]` : machine.host;
  return {
    action: 'exec',
    machine: machine.name,
    address: `${machine.username}@${host}:${machine.port || 22}`,
    command,
  };
}

export async function executeCommand(
  machine,
  command,
  secrets,
  signal,
  beforeDispatch,
) {
  const client = await connect(machine, { signal }).catch(() => {
    signal.throwIfAborted();
    throw Object.assign(
      new Error(
        'Не удалось подключиться по SSH. Проверьте адрес, учётные данные и отпечаток сервера.',
      ),
      { status: 502 },
    );
  });
  try {
    beforeDispatch();
    // Keep enough lookahead to redact a credential crossing the output boundary.
    const lookahead = Math.max(0, ...secrets.map((secret) => secret.length));
    const { output, exitCode, truncated } = await runCommand(client, command, {
      signal,
      timeout: 120000,
      limit: maxCommandOutput + lookahead,
      truncate: true,
    });
    const safe = clean(output, secrets);
    const end = truncated ? Math.max(0, safe.length - lookahead) : safe.length;
    return {
      output: safe.slice(0, Math.min(end, maxCommandOutput)),
      exitCode,
      truncated: truncated || end > maxCommandOutput,
    };
  } finally {
    client.end();
  }
}

async function serverStatus(machine, signal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(24000)]);
  let client;
  try {
    client = await connect(machine, { signal: deadline });
    return await metrics(client, { signal: deadline });
  } catch {
    throw Object.assign(
      new Error(
        'Не удалось получить метрики по SSH. Проверьте подключение к серверу.',
      ),
      { status: 502 },
    );
  } finally {
    client?.end();
  }
}

function statusEntry(entry) {
  return {
    status: entry.status,
    health: entry.health,
    instances: entry.instances,
    unitState: entry.unitState,
    startedAt: entry.startedAt,
    restarts: entry.restarts,
  };
}

export function createHostSshTools({
  chatTargets,
  machine,
  withMachine = withServiceMachine,
  refreshMachine,
}) {
  const changing = new Set();

  async function call(name, args, turn, requestSignal, approve, audit) {
    let secrets = [];
    try {
      assert(
        turn && !turn.controller.signal.aborted,
        'Упомяните сервер или сервис в текущем сообщении чата на хосте.',
      );
      const signal = AbortSignal.any([requestSignal, turn.controller.signal]);
      signal.throwIfAborted();
      assert(
        ++turn.calls <= 24,
        'Достигнут лимит SSH-операций в одном сообщении',
      );
      const definition = hostSshTools.find((tool) => tool.name === name);
      assert(
        args &&
          typeof args === 'object' &&
          !Array.isArray(args) &&
          Object.keys(args).every((key) =>
            Object.hasOwn(definition.inputSchema.properties, key),
          ),
        'Некорректные параметры SSH-операции',
      );
      const target = turn.targets.get(args.target);
      assert(target, 'Цель SSH не выбрана в текущем сообщении', 403);
      turn.check?.(name);
      const resolved = chatTargets.current(target);
      const { service, sources, context } = resolved;
      assert(
        !name.startsWith('service_') || service,
        'Выберите карточку сервиса через @',
      );
      assert(
        name !== 'server_exec' || !service,
        'Для этой операции выберите через @ сам SSH-сервер',
      );
      const sourceIndex = args.source ?? (sources.length === 1 ? 1 : null);
      const source = Number.isInteger(sourceIndex)
        ? sources[sourceIndex - 1]
        : undefined;
      if (name === 'service_logs' || name === 'service_control')
        assert(source, 'Укажите номер настроенного источника сервиса');
      const readMachine = () => {
        signal.throwIfAborted();
        turn.check?.(name);
        const selected = machine(resolved.machine.id);
        const { password, privateKey, passphrase } = selected.secret || {};
        assert(
          (typeof password === 'string' && password) ||
            (typeof privateKey === 'string' && privateKey),
          'Сохраните учётные данные SSH в настройках сервера',
          409,
        );
        const secret = { password, privateKey, passphrase };
        secrets = Object.values(secret).filter(
          (value) => typeof value === 'string',
        );
        return { ...selected, secret };
      };

      if (needsOwnerApproval(name)) {
        const action = args.action;
        if (name === 'service_control')
          assert(
            typeof action === 'string' && Object.hasOwn(sshActions, action),
            'Выберите запуск, остановку или перезапуск',
          );
        const machineId = resolved.machine.id;
        assert(
          !changing.has(machineId),
          'У этого сервера уже есть операция управления',
          409,
        );
        const operation =
          name === 'server_exec'
            ? commandOperation(resolved.machine, args)
            : {
                action,
                service: context.name,
                machine: resolved.machine.name,
                address: resolved.machine.host,
                source: sourceLabel(source),
                sourceType: source.type,
              };
        const record = (outcome) =>
          audit(
            operation.action === 'exec'
              ? { ...operation, command: clean(operation.command, secrets) }
              : operation,
            outcome,
          );
        changing.add(machineId);
        let dispatched = false;
        try {
          const approved = await approve(operation, signal);
          if (!approved)
            return result(
              {
                message: 'Операция отклонена или время подтверждения истекло.',
              },
              [],
              true,
            );
          signal.throwIfAborted();
          chatTargets.current(target);
          const selected = readMachine();
          const beforeDispatch = () => {
            signal.throwIfAborted();
            turn.check?.(name);
            chatTargets.current(target);
            dispatched = true;
          };
          if (name === 'server_exec') {
            const data = await executeCommand(
              selected,
              operation.command,
              secrets,
              signal,
              beforeDispatch,
            );
            record(sshCommandOutcome(data));
            turn.check?.(name);
            return result(
              { target: args.target, ...data },
              [],
              data.exitCode !== 0,
            );
          }
          const instances = await withMachine(
            selected,
            (execute) =>
              controlServiceSource(execute, source, action, beforeDispatch),
            signal,
            { gracefulAbort: true },
          );
          record('Выполнено');
          void refreshMachine(machineId, { force: true, repeat: true });
          return result(
            { action, source: operation.source, instances, completed: true },
            secrets,
          );
        } catch (error) {
          if (dispatched)
            record(
              'Результат операции не подтверждён. Проверьте состояние сервера.',
            );
          throw error;
        } finally {
          changing.delete(machineId);
        }
      }

      if (name === 'server_services' && service && !service.directory)
        return result({
          services: [],
          message: 'У карточки нет рабочего каталога. Для поиска по всему серверу выберите его через @.',
        });
      if (name === 'service_status' && !sources.length && !service.healthUrl)
        return result({
          status: 'unconfigured',
          message: 'У карточки пока нет источника состояния или HTTP-проверки.',
        });
      const selected = readMachine();
      if (name === 'server_status') {
        const status = await serverStatus(selected, signal);
        turn.check?.(name);
        return result(status, secrets);
      }
      const data = await withMachine(
        selected,
        async (execute) => {
          if (name === 'server_services') {
            const { records, warnings } = await inspectServices(
              execute,
              selected,
            );
            const matches = [...records.values()].filter((entry) => !service ||
              (entry.directory && sameWorkspaceDirectory(service.directory, entry.directory, selected.platform)));
            return {
              services: matches.slice(0, 80).map((entry) => ({
                source: entry.source,
                name: entry.name,
                directory: entry.directory,
                ...statusEntry(entry),
              })),
              warnings,
              limited: matches.length > 80,
            };
          }
          if (name === 'service_logs') {
            const { lines, warning } = await readServiceLogs(
              execute,
              selected,
              { source },
            );
            return {
              lines: lines
                .slice(-60)
                .map((line) => ({ ...line, text: line.text.slice(0, 500) })),
              warning,
            };
          }
          const inventory = await inspectServices(execute, selected, sources);
          const http = service.healthUrl
            ? await checkServiceHttp(
                execute,
                selected,
                serviceUrl(service.healthUrl, true),
              )
            : undefined;
          return {
            sources: sources.map((source, index) => {
              const entry = inventory.records.get(sourceKey(source));
              const error = runtimeError(inventory, source);
              return {
                source: index + 1,
                name: sourceLabel(source),
                ...(entry
                  ? statusEntry(entry)
                  : { status: error ? 'unknown' : 'missing', error }),
              };
            }),
            http,
          };
        },
        signal,
      );
      turn.check?.(name);
      return result(data, secrets);
    } catch (error) {
      const message = error.status
        ? error.message
        : 'Операция SSH прервана или не завершилась.';
      return result({ message }, secrets, true);
    }
  }

  return { call };
}
