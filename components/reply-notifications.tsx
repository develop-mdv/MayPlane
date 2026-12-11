'use client';

import { useLanguage } from '@/components/language';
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
  const { t } = useLanguage();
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
    ? t(requestTitle(request.kind))
    : single
      ? providerNames[single.provider] + (' ' + t('replied'))
      : t('New agent replies');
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
            ? t('Open chat "{0}"', single.title)
            : t('Open chats with new answers')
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
        aria-label={t('Hide the notice')}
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
  const { t } = useLanguage();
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
      ? t('Notifications are blocked in the settings of this site.')
      : permission === 'unavailable'
        ? t('In this browser, system notifications are not available.')
        : pushSupported && !pushFailed
          ? settings.desktop && !pushReady
            ? t('Connect delivery with a closed tab.')
            : t('They come even if the window is closed or the tab is closed.')
          : t('Come while the MayPlane tab is open in the background.');
  const rows = [
    {
      key: 'sound',
      icon: Volume2,
      title: t('Notification sound'),
      hint: t('Play two soft notes in the panel. Push notifications use the system sound.'),
    },
    {
      key: 'banner',
      icon: Bell,
      title: t('Card in the panel'),
      hint: t('Jump to a reply or request in another chat.'),
    },
    {
      key: 'desktop',
      icon: Monitor,
      title: t('System notifications'),
      hint: desktopHint,
    },
    {
      key: 'previews',
      icon: MessageSquareCheck,
      title: t('Push notification previews'),
      hint: t('The name of the chat, the beginning of the response or the essence of the request.'),
    },
  ] as const;
  return (
    <section className="settings-section">
      <header className="settings-section-heading">
        <div>
          <h2>{t('Responses and requests from agents')}</h2>
          <p>{t('While you’re reading the latest messages, only the agent’s requests are flagged.')}</p>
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
                          : t('I couldn\'t make the sound. Try it again.'),
                      )
                    }
                  >
                    <Play size={12} />{' ' + t('Listen')}</button>
                )}
                {key === 'desktop' && pushFailed && (
                  <button
                    className="reply-preview"
                    type="button"
                    onClick={retryPush}
                  >{t('Connect delivery with a closed tab')}</button>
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
                        t('To enable notifications, allow them in the browser.'),
                      );
                  } catch {
                    setFeedback(
                      t('Couldn\'t change the system notification settings. Try again.'),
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
