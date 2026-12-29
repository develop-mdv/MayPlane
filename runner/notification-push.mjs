import { createHash } from 'node:crypto';
import webPush from 'web-push';
import { assert } from './security.mjs';

const settingsId = 'chat-push-subscriptions';
const record = { id: settingsId, recordType: 'chat-push' };
const endpointId = (endpoint) =>
  createHash('sha256').update(endpoint).digest('hex');

function subscriptionInput(input) {
  const { endpoint, keys } = input || {};
  const url =
    typeof endpoint === 'string' &&
    endpoint.length <= 4096 &&
    URL.canParse(endpoint)
      ? new URL(endpoint)
      : null;
  const host = url?.hostname;
  // Only send outbound requests to the push services used by supported browsers.
  assert(
    url &&
      url.protocol === 'https:' &&
      !url.port &&
      !url.username &&
      !url.password &&
      !url.hash &&
      (host === 'fcm.googleapis.com' ||
        host === 'updates.push.services.mozilla.com' ||
        host === 'web.push.apple.com' ||
        host.endsWith('.push.apple.com') ||
        host.endsWith('.notify.windows.com')),
    'Этот сервис доставки пушей не поддерживается',
  );
  assert(
    typeof keys?.p256dh === 'string' &&
      /^[\w-]{87}$/.test(keys.p256dh) &&
      typeof keys?.auth === 'string' &&
      /^[\w-]{22}$/.test(keys.auth),
    'Не удалось прочитать ключи подписки браузера',
  );
  return { endpoint: url.href, keys: { p256dh: keys.p256dh, auth: keys.auth } };
}

export function createNotificationPush(
  store,
  {
    ownerActive = () => false,
    sendNotification = webPush.sendNotification,
  } = {},
) {
  let closed = false;
  const load = () => store.get('settings', settingsId)?.secret;
  const save = (state) => store.save('settings', record, state);
  const active = (entries) =>
    Object.fromEntries(
      Object.entries(entries).filter(([, item]) => ownerActive(item.owner)),
    );

  function config() {
    const current = load();
    if (current) return current;
    const state = { keys: webPush.generateVAPIDKeys(), subscriptions: {} };
    save(state);
    return state;
  }

  function remove(endpoint, owner) {
    const state = load();
    if (!state) return;
    const id = endpointId(endpoint);
    if (state.subscriptions[id]?.owner !== owner) return;
    delete state.subscriptions[id];
    save(state);
  }

  return {
    handle(method, body, owner, send) {
      assert(owner, 'Войдите в MayPlane, чтобы подключить пуши', 401);
      if (method === 'GET') return send({ publicKey: config().keys.publicKey });
      if (method === 'POST') {
        const subscription = subscriptionInput(body?.subscription);
        const state = config();
        state.subscriptions = active(state.subscriptions);
        const id = endpointId(subscription.endpoint);
        assert(
          state.subscriptions[id] ||
            Object.keys(state.subscriptions).length < 20,
          'Достигнут лимит подписок на пуши',
          409,
        );
        state.subscriptions[id] = {
          subscription,
          owner,
          previews: body.previews !== false,
          sound: body.sound !== false,
          language: body.language === 'ru' ? 'ru' : 'en',
        };
        save(state);
        return send({ ok: true });
      }
      if (method === 'DELETE') {
        assert(
          typeof body?.endpoint === 'string' && body.endpoint.length <= 4096,
          'Некорректный адрес подписки',
        );
        remove(body.endpoint, owner);
        return send({ ok: true });
      }
      send({ error: 'Метод не поддерживается' }, 405);
    },
    async publish(notice) {
      const mcp = notice.kind === 'mcp';
      if (
        mcp &&
        (typeof notice.id !== 'string' ||
          !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(notice.id))
      )
        return;
      const state = load();
      if (!state || closed) return;
      const subscriptions = active(state.subscriptions);
      if (
        Object.keys(subscriptions).length <
        Object.keys(state.subscriptions).length
      )
        save({ ...state, subscriptions });
      // Collapse queued external approvals into one reminder per device.
      // The central queue still contains every outstanding request.
      const topic = endpointId(
        mcp ? 'mcp:approval' : `${notice.kind}:${notice.id}`,
      ).slice(0, 32);
      await Promise.all(
        Object.values(subscriptions).map(
          async ({ subscription, owner, previews, sound, language }) => {
            const payload = {
              id: notice.id,
              version: mcp ? 1 : notice.version,
              kind: notice.kind,
              provider: mcp ? 'MayPlane' : notice.provider,
              sound,
              language,
            };
            if (previews && !mcp)
              Object.assign(payload, {
                chat: notice.chat,
                preview: notice.preview,
              });
            try {
              await sendNotification(subscription, JSON.stringify(payload), {
                TTL: notice.kind === 'reply' ? 900 : 120,
                urgency: notice.kind === 'reply' ? 'normal' : 'high',
                topic,
                timeout: 8000,
                vapidDetails: {
                  ...state.keys,
                  subject: 'https://github.com/develop-mdv/MayPlane',
                },
              });
            } catch (error) {
              if (!closed && [404, 410].includes(error.statusCode))
                remove(subscription.endpoint, owner);
            }
          },
        ),
      );
    },
    close() {
      closed = true;
    },
  };
}
