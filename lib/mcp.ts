'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { AgentApproval, AgentProvider, ChatReference, Hub } from './hub';

export type McpRule = 'deny' | 'ask' | 'auto';
export type McpCategory = 'logs' | 'chats' | 'delegate' | 'projects' | 'services' | 'machines';
export type McpMode = 'read' | 'ask' | 'safe' | 'custom';
export type McpAgentPolicy = {
  serverId: string;
  provider: AgentProvider;
  accountId: string;
  models: string[];
};
export type McpOAuthClient = {
  name: string;
  redirectUri: string;
  resource: string;
  offlineAccess: boolean;
};
export type McpOAuthSession = McpOAuthClient & {
  id: string;
  createdAt?: string;
  lastUsedAt?: string;
  expiresAt?: string;
  accessExpiresAt: string;
};
export type McpConnection = {
  id: string;
  name: string;
  mode: McpMode;
  machineIds: string[];
  agentPolicies?: McpAgentPolicy[];
  rules: Record<McpCategory, McpRule>;
  allowAgentAutoApprove?: boolean;
  delegationRevision?: number;
  createdAt: string;
  expiresAt?: string;
  lastUsedAt?: string;
  oauthClient?: McpOAuthClient;
  oauthClients?: McpOAuthSession[];
};
type McpMention = ChatReference | { kind: 'server'; id: string };
type McpParameters = {
  [key: string]: string | number | boolean | McpMention[] | string[] | undefined;
  command?: string;
  message?: string;
  mentions?: McpMention[];
  cardIds?: string[];
};
export type McpApproval = {
  id: string;
  connectionId: string;
  connectionName: string;
  tool: string;
  summary: string;
  details: string;
  target?: string;
  labels?: string[] | { action: 'create' | 'update' | 'saved'; label: string }[];
  parameters?: McpParameters;
  category?: McpCategory;
  status: 'pending' | 'completed' | 'failed' | 'denied' | 'expired' | 'running';
  createdAt: string;
  expiresAt: string;
  allowTemporary?: boolean;
  automaticDelegation?: boolean;
  allowAutoApproveTurn?: boolean;
  autoApproveTurn?: boolean;
  chatId?: string;
  error?: string;
};
export type McpSnapshot = {
  url: string;
  tunnel: {
    configured: boolean;
    managed: boolean;
    origin: string;
    enabled: boolean;
    connected: boolean;
    url: string;
    error?: string;
  };
  connections: McpConnection[];
  approvals: McpApproval[];
  history: McpApproval[];
  nativeApprovals: Array<{ sessionId: string; approvals: AgentApproval[] }>;
  oauth?: { id: string; name: string; redirectUri: string; resource: string; offlineAccess?: boolean; canRefresh: boolean };
};

// Only offer the current instance URL once its WebSocket is connected.
export function activeRelayUrl(tunnel: McpSnapshot['tunnel']) {
  const { configured, enabled, connected, origin, url, managed } = tunnel;
  if (!configured || !enabled || !connected || tunnel.error || !origin || !URL.canParse(url)) return '';
  const target = new URL(url);
  const local = !managed && target.protocol === 'http:' &&
    ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname);
  return (target.protocol === 'https:' || local) &&
    target.origin === origin && url === origin + target.pathname &&
    /^\/[a-f0-9]{32}\/mcp$/.test(target.pathname) ? url : '';
}

// Fetch owner-only details while the corresponding panel is visible. The badge
// in the rest of the app uses the count included in the hub snapshot.
export function useMcp(hub: Hub, view: 'approvals' | 'settings', authorizeId = '') {
  const { api } = hub;
  const [data, setData] = useState<McpSnapshot>();
  const [error, setError] = useState('');
  const version = useRef(0);
  const invalidate = useCallback(() => { ++version.current; }, []);
  const refresh = useCallback(async () => {
    const current = ++version.current;
    try {
      const query = new URLSearchParams();
      if (view === 'settings') query.set('view', view);
      if (authorizeId) query.set('authorize', authorizeId);
      const next = await api<McpSnapshot>('/hub/mcp' + (query.size ? '?' + query : ''));
      if (current === version.current) {
        setData(next);
        setError('');
      }
    } catch (reason) {
      if (current === version.current) setError((reason as Error).message);
    }
  }, [api, authorizeId, view]);
  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      if (!document.hidden) await refresh();
      if (!disposed) timer = setTimeout(poll, 4000);
    }
    void poll();
    const onVisibilityChange = () => { if (!document.hidden) void refresh(); };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      disposed = true;
      invalidate();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [refresh, invalidate]);
  return { data, error, refresh };
}
