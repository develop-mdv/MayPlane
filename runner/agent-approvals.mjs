export function automaticApproval(method, params) {
  if (method === 'session/request_permission') {
    if (!Array.isArray(params.options)) return null;
    const toolName = params.toolCall?._meta?.claudeCode?.toolName;
    // Claude's plan approval can change the session's permission mode.
    if (['ExitPlanMode', 'AskUserQuestion'].includes(toolName)) return null;
    const option = params.options.find(
      (option) =>
        option?.kind === 'allow_once' &&
        typeof option.optionId === 'string' &&
        option.optionId.length > 0 &&
        !/^exit[_-]?plan/i.test(option.optionId),
    );
    return option
      ? { outcome: { outcome: 'selected', optionId: option.optionId } }
      : null;
  }
  if (
    [
      'item/commandExecution/requestApproval',
      'item/fileChange/requestApproval',
    ].includes(method) &&
    (params.availableDecisions == null ||
      (Array.isArray(params.availableDecisions) &&
        params.availableDecisions.includes('accept')))
  )
    return { decision: 'accept' };
  return null;
}
const codexChoices = [
  { value: 'decline', label: 'Decline' },
  { value: 'cancel', label: 'Cancel' },
  { value: 'acceptForSession', label: 'Allow for this session' },
  { value: 'accept', label: 'Permission once', primary: true },
];

export function permissionChoices(method, params) {
  if (method === 'session/request_permission') {
    const kinds = ['reject_always', 'reject_once', 'allow_always', 'allow_once'];
    const options = Array.isArray(params.options) ? params.options : [];
    return kinds.flatMap((kind) => options.filter((option) =>
      option?.kind === kind && typeof option.optionId === 'string' && option.optionId
    ).map(({ optionId, name }) => ({
      value: optionId,
      label: typeof name === 'string' && name.trim() ? name : {
        reject_always: 'Always decline', reject_once: 'Decline',
        allow_always: 'Always allow', allow_once: 'Permission once',
      }[kind],
      primary: kind === 'allow_once',
      ...(kind.endsWith('_always') ? { persistent: true } : {}),
    })));
  }
  if (method === 'item/permissions/requestApproval')
    return [
      { value: 'decline', label: 'Decline' },
      { value: 'accept', label: 'Allow for this turn', primary: true },
    ];
  if (Array.isArray(params.availableDecisions))
    return codexChoices.filter(({ value }) => params.availableDecisions.includes(value));
  // Older app-server versions omit availableDecisions. Keep the one-shot UI
  // unless the running agent explicitly advertises a wider grant.
  return codexChoices.filter(({ value }) =>
    value === 'decline' || value === 'accept' ||
    (value === 'acceptForSession' && method === 'item/fileChange/requestApproval' && params.grantRoot));
}

export function permissionResponse(method, params, decision) {
  if (method === 'session/request_permission' && decision === null)
    return { outcome: { outcome: 'cancelled' } };
  if (!permissionChoices(method, params).some(({ value }) => value === decision)) return null;
  if (method === 'session/request_permission')
    return { outcome: { outcome: 'selected', optionId: decision } };
  if (method === 'item/permissions/requestApproval')
    return { permissions: decision === 'accept' ? params.permissions : {}, scope: 'turn' };
  return { decision };
}
