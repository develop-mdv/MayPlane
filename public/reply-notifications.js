const providers = {
  codex: 'Codex',
  opencode: 'OpenCode',
  claude: 'Claude Code',
};

self.addEventListener('install', (event) =>
  event.waitUntil(self.skipWaiting()),
);
self.addEventListener('activate', (event) =>
  event.waitUntil(self.clients.claim()),
);

self.addEventListener('push', (event) => {
  if (!event.data) return;
  event.waitUntil(
    (async () => {
      const notice = event.data.json();
      if (
        !notice ||
        !/^[a-z0-9-]+$/i.test(notice.id) ||
        !['reply', 'approval', 'input'].includes(notice.kind)
      )
        return;
      const tabs = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
      });
      if (
        tabs.some(
          (tab) =>
            tab.focused &&
            tab.visibilityState === 'visible' &&
            new URL(tab.url).pathname === '/',
        )
      )
        return;
      const isReply = notice.kind === 'reply';
      const provider = providers[notice.provider] || 'Агент';
      const title = isReply
        ? provider + ' ответил'
        : notice.kind === 'input'
          ? 'Агент ждёт вашего ответа'
          : 'Нужно подтверждение';
      const tag = isReply ? 'mayplane-replies' : 'mayplane-approval';
      await self.registration.showNotification(title, {
        body:
          [notice.chat, notice.preview].filter(Boolean).join('\n') ||
          (isReply ? 'Открыть чат в MayPlane' : 'Посмотреть запрос в MayPlane'),
        icon: '/favicon.svg',
        tag,
        silent: notice.sound === false,
        data: {
          sessionId: notice.id,
          request: isReply ? undefined : notice.version,
        },
      });
    })(),
  );
});

self.addEventListener('notificationclick', (event) => {
  const { sessionId, request } = event.notification.data || {};
  const hash = sessionId
    ? '#reply=' +
      encodeURIComponent(sessionId) +
      (Number.isSafeInteger(request) ? '&request=' + request : '')
    : '#replies';
  event.notification.close();
  event.waitUntil(
    (async () => {
      const tabs = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
      });
      const tab = tabs.find((client) => new URL(client.url).pathname === '/');
      if (!tab) return self.clients.openWindow('/' + hash);
      tab.postMessage({ type: 'mayplane:open-reply', hash });
      await tab.focus();
    })(),
  );
});
