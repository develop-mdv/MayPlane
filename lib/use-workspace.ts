'use client';

import { useLanguage } from '@/components/language';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Snapshot, Job } from './domain';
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
  const response = await fetch(custom.url + '/api' + path, {
    method,
    credentials: 'same-origin',
    headers: {
      ...(body !== undefined && !multipart ? { 'Content-Type': 'application/json' } : {}),
      ...(!['GET', 'HEAD'].includes(method)
        ? { 'X-MayPlane-CSRF': panelCsrf() }
        : {}),
    },
    ...(method !== 'GET' && body !== undefined
      ? { body: multipart ? body : JSON.stringify(body) }
      : {}),
    signal: AbortSignal.timeout(multipart ? 90000 : 30000),
  });
  const result = (await response
    .json()
    .catch(() => ({ error: 'This address does not serve the MayPlane API' }))) as T & {
    error?: string;
  };
  if (response.status === 401) notifySignedOut();
  if (!response.ok)
    throw new Error(result.error || `Request failed (HTTP ${response.status})`);
  if (path === '/state') {
    const state = result as unknown as Snapshot;
    if (
      !Array.isArray(state.projects) ||
      !Array.isArray(state.servers) ||
      !Array.isArray(state.jobs)
    )
      throw new Error('This address does not serve the MayPlane API');
  }
  return result;
}
export function useWorkspace() {
  const { t } = useLanguage();
  const [data, setData] = useState<Snapshot>(empty);
  const [connection, setConnection] = useState<Connection | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [initializing, setInitializing] = useState(true);
  const generation = useRef(0);
  const stateRevision = useRef(0);
  const request = useCallback(
    <T>(path: string, method = 'GET', body?: unknown, custom = connection) =>
      apiRequest<T>(custom, path, method, body),
    [connection],
  );
  useEffect(() => {
    let active = true;
    const expected = generation.current;
    const local = { url: '', token: '' };
    void apiRequest<Snapshot>(local, '/state')
      .then((state) => {
        if (active && generation.current === expected) {
          setData(state);
          setConnection(local);
          setError('');
        }
      })
      .catch(() => {
        if (active && generation.current === expected)
          setError(
            'I couldn\'t connect to the server part. Check the MayPlane launch and update the page.',
          );
      })
      .finally(() => {
        if (active) setInitializing(false);
      });
    return () => {
      active = false;
    };
    // Workspace mounts only after owner login; requests use its same-origin cookie.
  }, []);
  useEffect(() => {
    if (!connection) return;
    let active = true,
      inFlight = false;
    const expected = generation.current;
    const timer = setInterval(async () => {
      if (inFlight) return;
      inFlight = true;
      const version = stateRevision.current;
      try {
        const state = await request<Snapshot>('/state');
        if (
          active &&
          expected === generation.current &&
          version === stateRevision.current
        ) {
          setData(state);
          setError('');
        }
      } catch (e) {
        if (active) setError((e as Error).message);
      } finally {
        inFlight = false;
      }
    }, 4000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [connection, request]);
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
    const state = await request<Snapshot>('/state', 'GET', undefined, next);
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
      const state = await request<Snapshot>('/state');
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
