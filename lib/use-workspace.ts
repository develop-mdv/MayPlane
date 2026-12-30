'use client';

import { useLanguage } from '@/components/language';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Snapshot, Job } from './domain';
import { createPanelFeed } from './panel-feed';
import { invalidPanelResponse, panelJson } from './panel-request';
import { panelCsrf, notifySignedOut } from './panel-session';
export type Connection = { url: string; token: string };
const empty: Snapshot = {
  servers: [],
  projects: [],
  jobs: [],
  gitConnections: [],
};
async function apiRequest<T>(
  custom: Connection | null,
  path: string,
  method = 'GET',
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  if (!custom)
    throw new Error(
      'No connection to the panel. Check its launch and update the page.',
    );
  if (
    custom.url &&
    new URL(custom.url, window.location.origin).origin !==
      window.location.origin
  )
    throw new Error(
      'Open the desired panel at its address and enter there. There is no access between the different panels.',
    );
  const multipart = body instanceof FormData;
  const result = await panelJson<T>(
    custom.url + '/api' + path,
    {
      method,
      credentials: 'same-origin',
      headers: {
        ...(body !== undefined && !multipart
          ? { 'Content-Type': 'application/json' }
          : {}),
        ...(!['GET', 'HEAD'].includes(method)
          ? { 'X-MayPlane-CSRF': panelCsrf() }
          : {}),
      },
      ...(method !== 'GET' && body !== undefined
        ? { body: multipart ? body : JSON.stringify(body) }
        : {}),
      signal,
    },
    multipart ? 90000 : signal && method === 'GET' ? 10000 : 30000,
    notifySignedOut,
  );
  const route = path.split('?')[0];
  const data = result as Record<string, unknown> | null;
  if (
    method === 'GET' &&
    ((route === '/state' &&
      (!Array.isArray(data?.projects) ||
        !Array.isArray(data?.servers) ||
        !Array.isArray(data?.jobs))) ||
      (route === '/hub' &&
        (!Array.isArray(data?.projects) ||
          !Array.isArray(data?.sessions) ||
          !Array.isArray(data?.services))))
  )
    throw new Error(invalidPanelResponse);
  return result;
}

export function useWorkspace(history?: string | null) {
  const { t } = useLanguage();
  const [reconnecting, setReconnecting] = useState(false);
  const [feed] = useState(() => createPanelFeed(setReconnecting));
  const [data, setData] = useState<Snapshot>(empty);
  // PanelAuth already verified the same-origin cookie. Start state and hub in parallel.
  const [connection, setConnection] = useState<Connection | null>({
    url: '',
    token: '',
  });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [initializing, setInitializing] = useState(true);
  const generation = useRef(0);
  const stateRevision = useRef(0);
  const statePath =
    history === undefined
      ? '/state'
      : '/state?view=panel' +
        (history ? '&history=' + encodeURIComponent(history) : '');
  const request = useCallback(
    <T>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal) =>
      apiRequest<T>(connection, path, method, body, signal),
    [connection],
  );
  useEffect(() => (connection ? feed.start() : undefined), [connection, feed]);
  useEffect(() => {
    if (!connection) return;
    const expected = generation.current;
    return feed.watch(
      'state',
      async (signal) => {
        const version = stateRevision.current;
        const state = await request<Snapshot>(
          statePath,
          'GET',
          undefined,
          signal,
        );
        if (
          !signal.aborted &&
          expected === generation.current &&
          version === stateRevision.current
        ) {
          setData(state);
          setInitializing(false);
        }
      },
      setError,
      6000,
    );
  }, [feed, connection, statePath, request]);
  async function connect(url: string, token: string) {
    let normalized = '';
    if (url) {
      const parsed = new URL(url);
      if (parsed.username || parsed.password || parsed.search || parsed.hash)
        throw new Error(t('Enter the address without settings and passwords'));
      if (
        parsed.protocol !== 'https:' &&
        !(
          parsed.protocol === 'http:' &&
          ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)
        )
      )
        throw new Error(t('HTTPS is required for a remote performer'));
      normalized = parsed.href.replace(/\/$/, '');
    }
    const next = { url: normalized, token };
    const state = await apiRequest<Snapshot>(next, statePath);
    generation.current++;
    setData(state);
    setConnection(next);
    setError('');
    setInitializing(false);
  }
  function disconnect() {
    generation.current++;
    setConnection(null);
    setData(empty);
    setError(t('The server part is disabled. Connect to the settings.'));
  }
  async function action<T = Job>(
    path: string,
    body: Record<string, unknown> = {},
    method = 'POST',
  ): Promise<T> {
    const expected = generation.current;
    setBusy(true);
    try {
      const result = await request<T>(path, method, body);
      ++stateRevision.current;
      const state = await request<Snapshot>(statePath);
      if (expected !== generation.current)
        throw new Error(t('The connection changed during the request'));
      setData(state);
      return result;
    } finally {
      setBusy(false);
    }
  }
  async function runtimeLogs(id: string) {
    return (await request<{ logs: string[] }>(`/projects/${id}/logs`)).logs;
  }
  const terminalTicket = useCallback(
    (id: string, sessionId?: string) =>
      request<{ ticket: string }>(`/servers/${id}/terminal-ticket`, 'POST', {
        sessionId,
      }),
    [request],
  );
  return {
    data,
    feed,
    reconnecting,
    connection,
    error,
    busy,
    initializing,
    action,
    connect,
    disconnect,
    runtimeLogs,
    terminalTicket,
    api: request,
  };
}
export function keys(text: string) {
  return text
    .split(/\r?\n/)
    .map((l) => l.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/)?.[1])
    .filter((v): v is string => !!v);
}
export type Workspace = ReturnType<typeof useWorkspace>;
