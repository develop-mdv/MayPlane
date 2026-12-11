'use client';

import { useLanguage } from '@/components/language';
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from 'react';
import { providerNames, type AgentSession, type Hub } from '@/lib/hub';
import { useReplySound } from './use-reply-sound';
import { disablePush, replyWorker, useBrowserPush } from './use-browser-push';

const prefix = 'mayplane:replies:';
type Preference = 'sound' | 'banner' | 'desktop' | 'previews';
type Permission = NotificationPermission | 'unavailable';
export type ChatNotice = {
  id: string;
  kind: 'reply' | 'approval' | 'input';
  version: number;
  preview?: string;
  chat: string;
  provider: AgentSession['provider'];
};
const deliveryKey = (notice: ChatNotice) =>
  'delivered:' + (notice.kind === 'reply' ? 'reply:' : 'request:') + notice.id;
const notificationTag = 'mayplane-replies';
const memory = new Map<string, string | null>();

function stored(key: string) {
  if (memory.has(key)) return memory.get(key) ?? null;
  try {
    return localStorage.getItem(prefix + key);
  } catch {
    return null;
  }
}
function store(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(prefix + key);
    else localStorage.setItem(prefix + key, value);
    memory.delete(key);
  } catch {
    memory.set(key, value);
  }
}
function preferences() {
  return {
    sound: stored('sound') !== 'off',
    banner: stored('banner') !== 'off',
    desktop: stored('desktop') === 'on',
    previews: stored('previews') !== 'off',
  };
}
function desktopPermission(): Permission {
  return typeof window !== 'undefined' &&
    window.isSecureContext &&
    'Notification' in window &&
    'serviceWorker' in navigator &&
    'ServiceWorkerRegistration' in window &&
    'showNotification' in ServiceWorkerRegistration.prototype
    ? Notification.permission
    : 'unavailable';
}
const inForeground = () =>
  document.visibilityState === 'visible' && document.hasFocus();
export function useReplyNotifications(
  sessions: AgentSession[],
  ready: boolean,
  openId: string | null,
  api: Hub['api'],
  pushAvailable: boolean,
) {
  const { t } = useLanguage();
  const [settings, setSettings] = useState(preferences);
  const [permission, setPermission] = useState(desktopPermission);
  const [unread, setUnread] = useState<Set<string>>(() => new Set());
  const [banners, setBanners] = useState<ChatNotice[]>([]);
  const previous = useRef<Map<string, number> | null>(null);
  const latestRequests = useRef(new Map<string, number>());
  const systemNotice = useRef<ChatNotice | null>(null);
  const scheduled = useRef(false);
  const tab = useRef('');
  const mounted = useRef(false);
  const play = useReplySound(settings.sound);
  const dismiss = useCallback(() => setBanners([]), []);
  const pushSupported =
    pushAvailable && permission !== 'unavailable' && 'PushManager' in window;
  const { pushReady, pushFailed, retryPush } = useBrowserPush(
    api,
    pushSupported,
    settings.desktop && permission === 'granted',
    settings.previews,
    settings.sound,
  );
  async function loadPreview(notice: ChatNotice) {
    try {
      type Preview = { version: number; preview?: string };
      const { reply, request } = await api<{
        reply?: Preview;
        request?: Preview;
      }>(`/hub/sessions/${notice.id}/notice-preview`);
      const current = notice.kind === 'reply' ? reply : request;
      return current?.version === notice.version ? current.preview : undefined;
    } catch {
      return undefined;
    }
  }

  const reconcile = useEffectEvent(() => {
    if (!ready) {
      previous.current = null;
      latestRequests.current.clear();
      return;
    }
    const foreground = inForeground();
    const before = previous.current;
    const next = new Map<string, number>();
    const pending = new Set<string>();
    const arrivals: ChatNotice[] = [];
    const requests = new Map<string, number>();
    for (const session of sessions) {
      const { id, replyVersion = 0, pendingRequest } = session;
      const source = { id, chat: session.title, provider: session.provider };
      next.set(id, replyVersion);
      const requestKey = 'request:' + id;
      const lastRequest = before?.get(requestKey) ?? 0;
      next.set(requestKey, Math.max(lastRequest, pendingRequest?.version ?? 0));
      if (pendingRequest && !session.archived) {
        requests.set(id, pendingRequest.version);
        if (before && pendingRequest.version > lastRequest)
          arrivals.push({ ...source, ...pendingRequest });
      }
      const key = 'read:' + id;
      const seen = stored(key);
      // The first snapshot establishes a quiet baseline, including older chats.
      if (
        ((!before || !replyVersion) && seen === null) ||
        (id === openId && foreground) ||
        session.archived
      ) {
        if (seen === null || Number(seen) < replyVersion)
          store(key, String(replyVersion));
      } else if (replyVersion > Number(seen)) {
        pending.add(id);
        if (before && replyVersion > (before.get(id) ?? 0))
          arrivals.push({
            ...source,
            kind: 'reply',
            version: replyVersion,
          });
      }
    }
    previous.current = next;
    latestRequests.current = requests;
    setUnread((old) =>
      old.size === pending.size && [...old].every((id) => pending.has(id))
        ? old
        : pending,
    );
    const isPending = (notice: ChatNotice) =>
      notice.kind === 'reply'
        ? pending.has(notice.id)
        : requests.get(notice.id) === notice.version;
    const showBanner = (notice: ChatNotice) =>
      foreground &&
      settings.banner &&
      notice.id !== openId &&
      isPending(notice);
    setBanners((old) => (old.every(showBanner) ? old : old.filter(showBanner)));
    const shown = systemNotice.current;
    if (
      shown &&
      (!isPending(shown) ||
        !settings.desktop ||
        (foreground && openId === shown.id))
    ) {
      systemNotice.current = null;
      void replyWorker()
        .then((worker) => worker.getNotifications({ tag: notificationTag }))
        .then((items) => {
          for (const item of items)
            if (item.data?.event === deliveryKey(shown) + ':' + shown.version)
              item.close();
        })
        .catch(() => {});
    }
    if (!arrivals.length) return;

    // The last focused workspace handles sound and popups for all its tabs.
    if (!stored('tab') || foreground) store('tab', tab.current);
    if (stored('tab') !== tab.current) return;
    const fresh = arrivals.filter(
      (notice) => notice.version > Number(stored(deliveryKey(notice))),
    );
    if (!fresh.length) return;
    for (const notice of fresh)
      store(deliveryKey(notice), String(notice.version));

    const useSystemSound =
      !foreground && settings.desktop && desktopPermission() === 'granted';
    if (
      !useSystemSound &&
      settings.sound &&
      Date.now() - Number(stored('chimeAt')) >= 5000
    ) {
      store('chimeAt', String(Date.now()));
      void play();
    }
    if (foreground && settings.banner) {
      const visible = fresh.filter(showBanner);
      if (visible.length) {
        setBanners((old) => [
          ...old.filter(
            (notice) =>
              !visible.some(
                (item) => deliveryKey(item) === deliveryKey(notice),
              ),
          ),
          ...visible,
        ]);
        const featured =
          visible.find((notice) => notice.kind !== 'reply') ?? visible.at(-1);
        if (featured)
          void loadPreview(featured).then((preview) => {
            if (preview && mounted.current)
              setBanners((old) =>
                old.map((notice) =>
                  notice === featured ? { ...notice, preview } : notice,
                ),
              );
          });
      }
    } else if (
      !foreground &&
      settings.desktop &&
      !pushReady &&
      desktopPermission() === 'granted'
    ) {
      void replyWorker()
        .then(async (worker) => {
          if (
            !mounted.current ||
            inForeground() ||
            stored('tab') !== tab.current ||
            stored('desktop') !== 'on'
          )
            return;
          const remaining = fresh.filter((notice) =>
            notice.kind === 'reply'
              ? notice.version > Number(stored('read:' + notice.id))
              : latestRequests.current.get(notice.id) === notice.version,
          );
          if (!remaining.length) return;
          const request = remaining.find((notice) => notice.kind !== 'reply');
          if (
            !request &&
            systemNotice.current &&
            systemNotice.current.kind !== 'reply' &&
            latestRequests.current.get(systemNotice.current.id) ===
              systemNotice.current.version
          )
            return;
          const target =
            request || (remaining.length === 1 ? remaining[0] : undefined);
          const event = target ?? remaining[0];
          systemNotice.current = event;
          const title = request
            ? t(requestTitle(request.kind))
            : target
              ? providerNames[target.provider] + (' ' + t('replied'))
              : t('New agent replies');
          let context = '';
          if (target && settings.previews) {
            const preview = await loadPreview(target);
            if (stored('previews') !== 'off')
              context = [target.chat, preview].filter(Boolean).join('\n');
          }
          if (
            !mounted.current ||
            inForeground() ||
            stored('tab') !== tab.current ||
            stored('desktop') !== 'on' ||
            systemNotice.current !== event
          )
            return;
          await worker.showNotification(title, {
            body:
              context ||
              (request
                ? t('View the request in MayPlane')
                : target
                  ? t('Open a chat in MayPlane')
                  : remaining.filter((item) => item.kind === 'reply').length +
                    (' ' + t('chats with replies'))),
            icon: '/favicon.svg',
            tag: notificationTag,
            silent: !settings.sound,
            data: {
              sessionId: target?.id ?? null,
              request: request?.version,
              event: deliveryKey(event) + ':' + event.version,
            },
          });
        })
        .catch(() => {});
    }
  });
  // Focus, visibility and a hub refresh can arrive in the same turn.
  const scheduleReconcile = useEffectEvent(() => {
    if (scheduled.current) return;
    scheduled.current = true;
    queueMicrotask(() => {
      scheduled.current = false;
      if (mounted.current) reconcile();
    });
  });
  useEffect(() => {
    mounted.current = true;
    tab.current = Math.random().toString(36).slice(2);
    const release = () => {
      if (stored('tab') === tab.current) store('tab', null);
    };
    const focusChanged = () => {
      if (inForeground()) {
        store('tab', tab.current);
        setPermission(desktopPermission());
      }
      scheduleReconcile();
    };
    const sync = (event: StorageEvent) => {
      if (
        event.key === null ||
        ['sound', 'banner', 'desktop', 'previews'].some(
          (key) => event.key === prefix + key,
        )
      )
        setSettings(preferences());
      if (event.key === null || event.key.startsWith(prefix + 'read:'))
        scheduleReconcile();
    };
    if (inForeground()) store('tab', tab.current);
    window.addEventListener('storage', sync);
    window.addEventListener('focus', focusChanged);
    window.addEventListener('blur', focusChanged);
    window.addEventListener('pageshow', focusChanged);
    window.addEventListener('pagehide', release);
    document.addEventListener('visibilitychange', focusChanged);
    return () => {
      mounted.current = false;
      release();
      window.removeEventListener('storage', sync);
      window.removeEventListener('focus', focusChanged);
      window.removeEventListener('blur', focusChanged);
      window.removeEventListener('pageshow', focusChanged);
      window.removeEventListener('pagehide', release);
      document.removeEventListener('visibilitychange', focusChanged);
    };
  }, []);
  useEffect(() => {
    scheduleReconcile();
  }, [sessions, ready, openId, settings]);

  const count = ready ? unread.size : 0;
  const awaitingDecision =
    ready && sessions.some((s) => !s.archived && s.pendingRequest);
  useEffect(() => {
    const baseTitle = t('MayPlane — Workspace');
    document.title = awaitingDecision
      ? t('Action needed · {0}', baseTitle)
      : count ? `(${count}) ${baseTitle}` : baseTitle;
  }, [count, awaitingDecision, t]);

  async function change(key: Preference, enabled: boolean) {
    if (key === 'desktop' && enabled) {
      let choice = desktopPermission();
      if (choice === 'default') choice = await Notification.requestPermission();
      setPermission(choice);
      if (choice !== 'granted') return false;
      await replyWorker();
    } else if (key === 'desktop') {
      await disablePush(api, pushSupported);
    }
    store(key, enabled ? 'on' : 'off');
    setSettings((old) => ({ ...old, [key]: enabled }));
    return true;
  }
  return {
    settings,
    permission,
    change,
    play,
    unread,
    banners,
    dismiss,
    pushSupported,
    pushReady,
    pushFailed,
    retryPush,
    offerPermission:
      ready &&
      (permission === 'default' || permission === 'granted') &&
      !settings.desktop &&
      stored('desktop') === null,
  };
}

export const requestTitle = (kind: ChatNotice['kind']) =>
  kind === 'input' ? 'Your agent is waiting for your response' : 'Approval required';
export type ReplyNotifications = ReturnType<typeof useReplyNotifications>;
