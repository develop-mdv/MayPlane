export const invalidPanelResponse =
  'The panel returned an unexpected response. Please try again.';

export function timeoutMessage(text: string) {
  return /^(?:signal timed out|the (?:operation|signal) (?:was aborted due to timeout|timed out)|timeouterror: signal timed out)\.?$/i.test(
    text.trim(),
  );
}

// Use the same deadline for headers and the response body. A lost response
// does not tell us whether the server has already applied a write.
export async function panelJson<T>(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  onUnauthorized?: () => void,
): Promise<T> {
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = init.signal
    ? AbortSignal.any([init.signal, deadline])
    : deadline;
  const unavailable =
    init.method === 'POST' && url.endsWith('/message')
      ? 'Sending was not confirmed. Check the chat before sending again.'
      : init.method && !['GET', 'HEAD'].includes(init.method)
        ? 'No response from the panel. Check the result before trying again.'
        : 'No response from the panel. Please try again.';
  let response: Response | undefined;
  let value;
  try {
    response = await fetch(url, { ...init, signal });
    if (response.status === 401) onUnauthorized?.();
    value = await response.json();
  } catch (reason) {
    // Intentional cancellation (for example switching chats) is silent.
    if (init.signal?.aborted) throw reason;
    const invalid =
      response?.ok && reason instanceof SyntaxError && !deadline.aborted;
    throw Object.assign(
      new Error(invalid ? invalidPanelResponse : unavailable),
      {
        status: response?.status,
      },
    );
  }
  if (!response.ok) {
    const message = typeof value?.error === 'string' ? value.error : '';
    throw Object.assign(
      new Error(
        timeoutMessage(message) || (!message && response.status >= 500)
          ? unavailable
          : message || `Request failed (HTTP ${response.status})`,
      ),
      { status: response.status },
    );
  }
  return value as T;
}
