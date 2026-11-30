'use client';
import { useEffect, useState } from 'react';
import {
  ArrowUpRight,
  Bell,
  MessageSquareCheck,
  Monitor,
  Play,
  ShieldCheck,
  Volume2,
  X,
} from 'lucide-react';
import { providerNames, type AgentSession } from '@/lib/hub';
import {
  requestTitle,
  type ChatNotice,
  type ReplyNotifications,
} from '@/hooks/use-reply-notifications';
import { Switch } from './ui/switch';

export function ReplyBanner({
  sessions,
  notices,
  onOpen,
  onDismiss,
}: {
  sessions: AgentSession[];
  notices: ChatNotice[];
  onOpen: (session?: AgentSession, request?: number) => void;
  onDismiss: () => void;
}) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const arrivals = notices
    .map((n) => n.id + ':' + n.kind + ':' + n.version)
    .join(',');
  useEffect(() => {
    if (hovered || focused || !arrivals) return;
    const timer = setTimeout(onDismiss, 8000);
    return () => clearTimeout(timer);
  }, [arrivals, hovered, focused, onDismiss]);
  const chats = sessions.filter((s) => notices.some((n) => n.id === s.id));
  if (!chats.length) return null;
  const request = notices.find((n) => n.kind !== 'reply');
  const single = request
    ? chats.find((s) => s.id === request.id)
    : chats.length === 1
      ? chats[0]
      : undefined;
  const title = request
    ? requestTitle(request.kind)
    : single
      ? providerNames[single.provider] + ' ответил'
      : 'Новые ответы агентов';
  const detail = single ? single.title : chats.map((s) => s.title).join(' · ');
  const preview = (
    request ||
    (single
      ? notices.find((notice) => notice.id === single.id)
      : notices.at(-1))
  )?.preview;
  const pauseDismissal = {
    onMouseEnter: () => setHovered(true),
    onMouseLeave: () => setHovered(false),
    onFocus: () => setFocused(true),
    onBlur: () => setFocused(false),
  };
  return (
    <aside className={'reply-banner' + (request ? ' needs-decision' : '')}>
      <output className="sr-only">
        {title}. {detail}. {preview}
      </output>
      <button
        type="button"
        className="reply-banner-link"
        {...pauseDismissal}
        aria-label={
          single
            ? `Открыть чат «${single.title}»`
            : 'Открыть чаты с новыми ответами'
        }
        onClick={() => {
          onDismiss();
          onOpen(single, request?.version);
        }}
      >
        <span className="reply-banner-icon">
          {request ? (
            <ShieldCheck size={19} />
          ) : (
            <MessageSquareCheck size={19} />
          )}
        </span>
        <span className="reply-banner-copy">
          <strong>{title}</strong>
          <span className="reply-banner-chat" title={detail}>
            {detail}
          </span>
          {preview && <span className="reply-banner-preview">{preview}</span>}
        </span>
        <ArrowUpRight className="reply-banner-arrow" size={15} />
      </button>
      <button
        type="button"
        className="icon-button"
        aria-label="Скрыть уведомление"
        onClick={onDismiss}
        {...pauseDismissal}
      >
        <X size={15} />
      </button>
    </aside>
  );
}

export function ReplySettings({
  notifications,
}: {
  notifications: ReplyNotifications;
}) {
  const {
    settings,
    permission,
    change,
    play,
    pushSupported,
    pushReady,
    pushFailed,
    retryPush,
  } = notifications;
  const [feedback, setFeedback] = useState('');
  const [busy, setBusy] = useState(false);
  const desktopHint =
    permission === 'denied'
      ? 'Уведомления заблокированы в настройках этого сайта.'
      : permission === 'unavailable'
        ? 'В этом браузере системные уведомления недоступны.'
        : pushSupported && !pushFailed
          ? settings.desktop && !pushReady
            ? 'Подключаем доставку при закрытой вкладке.'
            : 'Приходят, даже если окно свёрнуто или вкладка закрыта.'
          : 'Приходят, пока вкладка MayPlane открыта в фоне.';
  const rows = [
    {
      key: 'sound',
      icon: Volume2,
      title: 'Звуковой сигнал',
      hint: 'Две тихие ноты в панели. Для пушей используется звук системы.',
    },
    {
      key: 'banner',
      icon: Bell,
      title: 'Карточка в панели',
      hint: 'Переход к ответу или запросу в другом чате.',
    },
    {
      key: 'desktop',
      icon: Monitor,
      title: 'Системные уведомления',
      hint: desktopHint,
    },
    {
      key: 'previews',
      icon: MessageSquareCheck,
      title: 'Текст в пушах',
      hint: 'Название чата, начало ответа или суть запроса.',
    },
  ] as const;
  return (
    <section className="settings-section">
      <header className="settings-section-heading">
        <div>
          <h2>Ответы и запросы агентов</h2>
          <p>
            Пока вы читаете последние сообщения, сигналом отмечаются только
            запросы агента.
          </p>
        </div>
      </header>
      <div className="settings-surface">
        {rows
          .filter(({ key }) => key !== 'previews' || settings.desktop)
          .map(({ key, icon: Icon, title, hint }) => (
            <div className="settings-info-row reply-setting" key={key}>
              <span className="settings-row-icon">
                <Icon size={18} aria-hidden="true" />
              </span>
              <div className="reply-setting-copy">
                <h3 id={'reply-' + key}>{title}</h3>
                <p id={'reply-hint-' + key}>{hint}</p>
                {key === 'sound' && (
                  <button
                    type="button"
                    className="reply-preview"
                    onClick={async () =>
                      setFeedback(
                        (await play(true))
                          ? ''
                          : 'Не удалось воспроизвести звук. Попробуйте ещё раз.',
                      )
                    }
                  >
                    <Play size={12} /> Послушать
                  </button>
                )}
                {key === 'desktop' && pushFailed && (
                  <button
                    className="reply-preview"
                    type="button"
                    onClick={retryPush}
                  >
                    Подключить доставку при закрытой вкладке
                  </button>
                )}
              </div>
              <Switch
                aria-labelledby={'reply-' + key}
                aria-describedby={'reply-hint-' + key}
                checked={
                  settings[key] &&
                  (key !== 'desktop' || permission === 'granted')
                }
                disabled={
                  key === 'desktop' &&
                  (busy ||
                    permission === 'unavailable' ||
                    permission === 'denied')
                }
                onCheckedChange={async (value) => {
                  setFeedback('');
                  if (key === 'desktop') setBusy(true);
                  try {
                    if (
                      !(await change(key, value)) &&
                      Notification.permission === 'default'
                    )
                      setFeedback(
                        'Чтобы включить уведомления, разрешите их в браузере.',
                      );
                  } catch {
                    setFeedback(
                      'Не удалось изменить настройки системных уведомлений. Попробуйте ещё раз.',
                    );
                  } finally {
                    if (key === 'desktop') setBusy(false);
                  }
                }}
              />
            </div>
          ))}
      </div>
      <output className="settings-feedback">{feedback}</output>
    </section>
  );
}
