const providers = {
  codex: 'Codex',
  opencode: 'OpenCode',
  claude: 'Claude Code',
};
const approvalIdPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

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
        typeof notice.id !== 'string' ||
        !/^[a-z0-9-]+$/i.test(notice.id) ||
        !['reply', 'approval', 'input', 'mcp'].includes(notice.kind) ||
        (notice.kind === 'mcp' && !approvalIdPattern.test(notice.id))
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
      const russian = notice.language === 'ru';
      if (notice.kind === 'mcp') {
        // Keep external requests out of chat notifications and lock-screen
        // previews. The owner inspects the exact action after signing in.
        return self.registration.showNotification(
          russian ? 'Запрос MCP в MayPlane' : 'MayPlane MCP request',
          {
            body: russian
              ? 'Откройте MayPlane, чтобы подтвердить или отклонить запрос.'
              : 'Open MayPlane to approve or decline this request.',
            lang: russian ? 'ru' : 'en',
            icon: '/favicon.svg',
            tag: 'mayplane-mcp-approval',
            silent: notice.sound === false,
            data: { approvalId: notice.id },
          },
        );
      }
      const provider =
        providers[notice.provider] || (russian ? 'Агент' : 'Agent');
      const title = isReply
        ? provider + (russian ? ' ответил' : ' replied')
        : notice.kind === 'input'
          ? russian
            ? 'Агент ждёт вашего ответа'
            : 'The agent needs a reply'
          : russian
            ? 'Нужно подтверждение'
            : 'Approval required';
      const tag = isReply ? 'mayplane-replies' : 'mayplane-approval';
      const fallbackBody = russian
        ? isReply
          ? 'Открыть чат в MayPlane'
          : 'Посмотреть запрос в MayPlane'
        : isReply
          ? 'Open chat in MayPlane'
          : 'View request in MayPlane';
      await self.registration.showNotification(title, {
        body:
          [notice.chat, notice.preview].filter(Boolean).join('\n') ||
          fallbackBody,
        lang: russian ? 'ru' : 'en',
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
  const { sessionId, request, approvalId } = event.notification.data || {};
  event.notification.close();
  if (
    approvalId !== undefined &&
    (typeof approvalId !== 'string' || !approvalIdPattern.test(approvalId))
  )
    return;
  const hash = approvalId
    ? '#approval=' + approvalId
    : sessionId
      ? '#reply=' +
        encodeURIComponent(sessionId) +
        (Number.isSafeInteger(request) ? '&request=' + request : '')
      : '#replies';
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
