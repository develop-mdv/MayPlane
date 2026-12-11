'use client';
import { useEffect, useState } from 'react';
import type { Hub } from '@/lib/hub';
import { useLanguage } from '@/components/language';

const route = '/hub/notifications/push';
let registration: Promise<ServiceWorkerRegistration> | undefined;
let subscriptionUpdate: Promise<unknown> = Promise.resolve();

function updateSubscription<T>(update: () => Promise<T>) {
  const next = subscriptionUpdate.then(update);
  subscriptionUpdate = next.catch(() => {});
  return next;
}

export function replyWorker() {
  registration ??= navigator.serviceWorker
    .register('/reply-notifications.js')
    .then(() => navigator.serviceWorker.ready)
    .catch((error) => {
      registration = undefined;
      throw error;
    });
  return registration;
}

async function subscription(api: Hub['api']) {
  const [{ publicKey }, worker] = await Promise.all([
    api<{ publicKey: string }>(route),
    replyWorker(),
  ]);
  const current = await worker.pushManager.getSubscription();
  const key = Uint8Array.from(
    atob(publicKey.replace(/-/g, '+').replace(/_/g, '/')),
    (value) => value.charCodeAt(0),
  );
  const previous = current?.options.applicationServerKey;
  if (
    current &&
    previous &&
    previous.byteLength === key.length &&
    new Uint8Array(previous).every((value, index) => value === key[index])
  )
    return current;
  await current?.unsubscribe();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      worker.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: key,
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('Push subscription timed out')),
          12000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function disablePush(api: Hub['api'], supported: boolean) {
  if (!supported) return;
  await updateSubscription(async () => {
    const worker = await navigator.serviceWorker.getRegistration();
    const current = await worker?.pushManager.getSubscription();
    if (!current) return;
    await api(route, 'DELETE', { endpoint: current.endpoint });
    await current.unsubscribe();
  });
}

export function useBrowserPush(
  api: Hub['api'],
  supported: boolean,
  enabled: boolean,
  previews: boolean,
  sound: boolean,
) {
  const { locale } = useLanguage();
  const [registered, setRegistered] = useState<{
    api: Hub['api'];
    ok: boolean;
  }>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!supported) return;
    // Start activating the service worker before the owner grants permission.
    void replyWorker().catch(() => {});
  }, [supported]);
  useEffect(() => {
    if (!supported || !enabled) return;
    let alive = true;
    void updateSubscription(async () => {
      if (!alive) return;
      try {
        const current = await subscription(api);
        if (!alive) return;
        await api(route, 'POST', {
          subscription: current.toJSON(),
          previews,
          sound,
          language: locale,
        });
        if (alive) setRegistered({ api, ok: true });
      } catch {
        if (alive) setRegistered({ api, ok: false });
      }
    });
    return () => {
      alive = false;
    };
  }, [api, supported, enabled, previews, sound, attempt, locale]);
  return {
    pushReady: enabled && registered?.api === api && registered.ok,
    pushFailed: enabled && registered?.api === api && !registered.ok,
    retryPush: () => setAttempt((value) => value + 1),
  };
}
