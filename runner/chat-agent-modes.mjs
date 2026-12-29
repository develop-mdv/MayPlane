import { assert } from './security.mjs';

const choice = (id, name, description) => ({
  id,
  name: typeof name === 'string' && name.trim() ? name.slice(0, 100) : id,
  ...(typeof description === 'string' ? { description: description.slice(0, 400) } : {}),
});
const validId = (id) => typeof id === 'string' && id.length > 0 && id.length <= 160;
const array = (value) => Array.isArray(value) ? value : [];

export function acpModes(runtime) {
  const state = runtime.modelState || {};
  const config = array(state.configOptions).find((option) =>
    option?.category === 'mode' && option.type === 'select' && validId(option.id));
  const options = config
    ? array(config.options).flatMap((option) => Array.isArray(option?.options) ? option.options : [option])
      .filter((option) => validId(option?.value)).map(({ value, name, description }) => choice(value, name, description))
    : array(state.modes?.availableModes).filter((option) => validId(option?.id))
      .map(({ id, name, description }) => choice(id, name, description));
  return {
    configId: config?.id,
    current: config?.currentValue ?? state.modes?.currentModeId ?? null,
    options: options.map((option) => ({
      ...option,
      ...(runtime.provider === 'claude' && option.id === 'bypassPermissions' ? { dangerous: true } : {}),
    })),
  };
}

export async function setAcpMode(runtime, modeId) {
  const modes = acpModes(runtime);
  assert(modes.options.some(({ id }) => id === modeId), 'Этот режим больше недоступен. Выберите режим агента заново.', 409);
  if (modes.current === modeId) return;
  const result = await runtime.rpc.request(modes.configId ? 'session/set_config_option' : 'session/set_mode', {
    sessionId: runtime.nativeId,
    ...(modes.configId ? { configId: modes.configId, value: modeId } : { modeId }),
  });
  if (Array.isArray(result?.configOptions))
    runtime.modelState = { ...runtime.modelState, configOptions: result.configOptions };
  // Legacy ACP replies can be empty. Preserve any explicit current_mode_update
  // received while waiting instead of assuming a conflicting switch succeeded.
  else if (!modes.configId && acpModes(runtime).current === modes.current)
    runtime.modelState = {
      ...runtime.modelState,
      modes: { ...runtime.modelState.modes, currentModeId: modeId },
    };
  assert(acpModes(runtime).current === modeId, 'Агент не применил выбранный режим. Проверьте доступные режимы.', 409);
}

async function codexPresets(runtime) {
  if (runtime.modePresets) return runtime.modePresets;
  try {
    const result = await runtime.rpc.request('collaborationMode/list', {}, 5000);
    runtime.modePresets = array(result?.data).filter((preset) => ['default', 'plan'].includes(preset?.mode));
  } catch (error) {
    if (!/method (?:not found|not supported)|unknown (?:method|variant)/i.test(error.message)) throw error;
    runtime.modePresets = [];
  }
  return runtime.modePresets;
}

export async function availableAgentModes(runtime, selected) {
  const native = runtime.provider !== 'codex' ? acpModes(runtime) : {
    current: 'default',
    options: (await codexPresets(runtime)).map(({ mode }) => mode === 'plan'
      ? choice(mode, 'Plan', 'Investigate the project and prepare a plan.')
      : choice(mode, 'Default', 'Carry out the request with the chat’s workspace access.')),
  };
  return {
    current: selected || native.current,
    options: native.options,
    unavailable: !!selected && !native.options.some(({ id }) => id === selected),
  };
}

export async function codexCollaborationMode(runtime, session) {
  const mode = session.agentMode;
  const preset = (await codexPresets(runtime)).find((candidate) => candidate.mode === mode);
  assert(preset, 'Эта версия Codex больше не предлагает выбранный режим.', 409);
  const model = session.model || runtime.codexModel;
  assert(model, 'Выберите модель Codex перед сменой режима.', 409);
  return {
    mode,
    settings: {
      model,
      reasoning_effort: session.reasoning || preset.reasoning_effort || runtime.defaultReasoning || null,
      developer_instructions: null,
    },
  };
}
