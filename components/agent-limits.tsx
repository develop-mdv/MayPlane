'use client';

import { useLanguage } from '@/components/language';
import type { Translate } from '@/lib/i18n/translate.mjs';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Gauge, LoaderCircle, RefreshCw, Clock3 } from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover';
import type {
  Hub,
  AgentProvider,
  AgentLimits,
  LimitWindow,
  SessionDetail,
} from '@/lib/hub';
import { providerNames } from '@/lib/hub';
import { useNow } from '@/lib/use-now';

function duration(t: Translate, minutes: number | null) {
  if (!minutes) return t('Usage window');
  if (minutes === 10080) return t('Week');
  if (minutes % 1440 === 0) return t('{0} d', minutes / 1440);
  if (minutes % 60 === 0) return t('{0} hr', minutes / 60);
  return t('{0} min', minutes);
}
function countdown(t: Translate, reset: string, now: number) {
  const minutes = Math.ceil((Date.parse(reset) - now) / 60000);
  if (minutes <= 0) return t('Period completed · waiting for updates');
  if (minutes < 60) return t('in {0} min', minutes);
  if (minutes < 1440)
    return t('in {0} hr {1} min', Math.floor(minutes / 60), minutes % 60);
  return t('in {0} d {1} hr', Math.floor(minutes / 1440), Math.floor((minutes % 1440) / 60));
}
function QuotaWindow({ value, now }: { value: LimitWindow; now: number }) {
  const { t, locale } = useLanguage();
  const num = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
  const remaining = Math.max(0, 100 - value.usedPercent);
  const expired = !!value.resetsAt && Date.parse(value.resetsAt) <= now;
  return (
    <div
      className={`quota-window ${remaining <= 10 ? 'low' : ''} ${expired ? 'expired' : ''}`}
    >
      <div className="quota-window-heading">
        <span>{duration(t, value.windowDurationMins)}</span>
        <strong>{t('{0}% remaining', num.format(remaining))}</strong>
      </div>
      <progress
        className="quota-bar"
        aria-label={t('Remaining quota: {0}', duration(t, value.windowDurationMins))}
        max={100}
        value={remaining}
      />
      <small>{t('Used') + ' '}{num.format(value.usedPercent)}%</small>
      {value.resetsAt ? (
        <div className="quota-reset">
          <Clock3 size={12} />
          <span>{t('Reset') + ' '}{countdown(t, value.resetsAt, now)}
            <time dateTime={value.resetsAt}>
              {new Date(value.resetsAt).toLocaleString(locale, {
                day: 'numeric',
                month: 'short',
                hour: '2-digit',
                minute: '2-digit',
                timeZoneName: 'short',
              })}
            </time>
          </span>
        </div>
      ) : (
        <small>{t('The agent did not report a reset time')}</small>
      )}
    </div>
  );
}

type LimitsProps = {
  hub: Hub;
  machineId: string;
  provider: AgentProvider;
  accountId?: string | null;
  sessionId?: string;
  usage?: SessionDetail['usage'];
  disabled?: boolean;
};

export function AgentLimitsControl(props: LimitsProps) {
  return (
    <LimitsControl
      key={`${props.machineId}:${props.provider}:${props.accountId === undefined ? 'default' : props.accountId || 'native'}:${props.sessionId || ''}`}
      {...props}
    />
  );
}

function LimitsControl({
  hub,
  machineId,
  provider,
  accountId,
  sessionId,
  usage,
  disabled = false,
}: LimitsProps) {
  const { t, locale } = useLanguage();
  const num = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
  const [open, setOpen] = useState(false),
    [limits, setLimits] = useState<AgentLimits | null>(null),
    [loading, setLoading] = useState(provider === 'codex'),
    [error, setError] = useState('');
  const now = useNow();
  const lifetime = useRef({ active: false, pending: false });
  const api = hub.api;
  const load = useCallback(
    async (refresh = false) => {
      const scope = lifetime.current;
      if (!machineId || disabled || !scope.active || scope.pending) return;
      scope.pending = true;
      try {
        const value = await api<AgentLimits>(
          `/hub/machines/${machineId}/agents/${provider}/limits`,
          'POST',
          {
            ...(sessionId ? { sessionId } : {}),
            ...(accountId !== undefined ? { accountId } : {}),
            refresh,
          },
        );
        if (scope.active) {
          setLimits(value);
          setError('');
        }
      } catch (e) {
        if (scope.active) setError((e as Error).message);
      } finally {
        if (scope.active) {
          scope.pending = false;
          setLoading(false);
        }
      }
    },
    [api, machineId, provider, accountId, sessionId, disabled],
  );
  useEffect(() => {
    const scope = { active: true, pending: false };
    lifetime.current = scope;
    if (provider !== 'codex') return () => { scope.active = false; };
    const initial = setTimeout(() => { if (!document.hidden) void load(); }, 0);
    const timer = setInterval(() => {
      if (!document.hidden) void load();
    }, 60000);
    const focus = () => {
      if (!document.hidden) void load();
    };
    window.addEventListener('focus', focus);
    return () => {
      scope.active = false;
      clearTimeout(initial);
      clearInterval(timer);
      window.removeEventListener('focus', focus);
    };
  }, [load, provider]);
  const account = (hub.data.accounts || []).find(
    (a) => a.id === (accountId === undefined ? limits?.accountId : accountId),
  );
  const mainBucket =
    limits?.buckets.find((b) => b.id === 'codex') || limits?.buckets[0];
  const windows = [mainBucket?.primary, mainBucket?.secondary].filter(
    (w): w is LimitWindow => !!w,
  );
  const currentWindows = windows.filter(
    (w) => !w.resetsAt || Date.parse(w.resetsAt) > now,
  );
  const remaining = currentWindows.length
    ? Math.min(...currentWindows.map((w) => 100 - w.usedPercent))
    : null;
  const label =
    loading && !limits
      ? t('Limits…')
      : limits?.status === 'available' && remaining != null
        ? t('Limits · {0}%', num.format(remaining))
        : t('Limits');
  let note =
    t('The agent didn\'t return the limits. Check the connection and authorization, or try to update later.');
  if (provider !== 'codex' || limits?.reason === 'provider')
    note = t('{0} does not provide the panel with the balance of the account quota.Limits and reset time, see the office of the selected provider.', providerNames[provider]);
  else if (limits?.status === 'unauthenticated')
    note =
      t('To view the limits, log in to the agent account. You can select the account next to the model or connect it in the settings.');
  else if (limits?.reason === 'api-key')
    note =
      t('ChatGPT subscription limits are not available when working with the API key. Costs and restrictions check in the provider\'s office.');
  else if (limits?.status === 'unsupported')
    note =
      t('This version or agent configuration does not provide account limits.');
  return (
    <Popover
      open={open}
      onOpenChange={(value) => {
        setOpen(value);
        if (value && provider === 'codex') void load();
      }}
    >
      <PopoverTrigger
        type="button"
        className={`chat-model-trigger agent-limits-trigger ${remaining != null && remaining <= 10 ? 'low' : ''}`}
        disabled={disabled || !machineId}
        aria-label={t('Limits for the selected agent and account')}
      >
        <Gauge size={13} />
        <span>{label}</span>
        {limits?.stale && (
          <i className="quota-stale-dot" title={t('The data is outdated')} />
        )}
      </PopoverTrigger>
      <PopoverContent side="top" align="start" className="agent-limits-popup">
        <div className="quota-heading">
          <div>
            <strong>{t('Limits') + ' '}{providerNames[provider]}</strong>
            <small>
              {account?.name || t('Machine account')}
              {account?.planType ? ` · ${account.planType}` : ''}
            </small>
          </div>
          <button
            type="button"
            className="icon-button"
            onClick={() => {
              setLoading(true);
              void load(true);
            }}
            disabled={loading || disabled}
            aria-label={t('Update limits')}
          >
            {loading ? (
              <LoaderCircle size={15} className="spin" />
            ) : (
              <RefreshCw size={15} />
            )}
          </button>
        </div>
        {loading && !limits && (
          <output className="quota-note">{t('Receiving account details…')}</output>
        )}
        {limits?.buckets.map((bucket) => (
          <section className="quota-bucket" key={bucket.id}>
            <div className="quota-bucket-title">
              <b>{bucket.name}</b>
              {bucket.planType && <small>{bucket.planType}</small>}
            </div>
            {bucket.primary && <QuotaWindow value={bucket.primary} now={now} />}
            {bucket.secondary && (
              <QuotaWindow value={bucket.secondary} now={now} />
            )}
            {bucket.credits && (
              <p className="quota-credits">{t('Additional credits:')}{' '}
                {bucket.credits.unlimited
                  ? t('limitlessly')
                  : bucket.credits.balance != null
                    ? num.format(bucket.credits.balance)
                    : bucket.credits.hasCredits === false
                      ? t('finished')
                      : bucket.credits.hasCredits
                        ? t('available')
                        : t('balance not transferred')}
              </p>
            )}
          </section>
        ))}
        {limits && limits.status !== 'available' && (
          <p className="quota-note">{note}</p>
        )}
        {limits?.availableResets != null && (
          <p className="quota-credits">{t('Limit resets available:') + ' '}{limits.availableResets}
          </p>
        )}
        {usage && (
          <section className="quota-context">
            <strong>{t('Chat context')}</strong>
            <p>
              {num.format(usage.used)}{' ' + t('from') + ' '}{num.format(usage.size)}{' ' + t('token')}{' '}
              <b>
                · {num.format(Math.min(100, (100 * usage.used) / usage.size))}%
              </b>
            </p>
            <small>{t('The size of the context transmitted by the agent changes when the story is compressed.')}</small>
            {usage.cost && (
              <p>{t('Chat cost:')}{' '}
                {new Intl.NumberFormat(locale, {
                  style: 'currency',
                  currency: usage.cost.currency,
                  maximumFractionDigits: 6,
                }).format(usage.cost.amount)}
              </p>
            )}
          </section>
        )}
        {provider === 'opencode' && !usage && (
          <p className="quota-note">{t('Context expense and cost will appear after the response, if the agent\'s version conveys them.')}</p>
        )}
        {error && (
          <p className="hub-error" role="alert">
            {t(error)}
          </p>
        )}
        {limits?.stale && (
          <p className="quota-note quota-warning">{t('Failed to update. This is the latest data.')}</p>
        )}
        {limits && (
          <footer className="quota-footer">{t('Checked')}{' '}
            {new Date(limits.fetchedAt).toLocaleTimeString(locale, {
              hour: '2-digit',
              minute: '2-digit',
            })}{' '}{t('· Auto-refresh')}{limits.status === 'available' && (
              <span>{t('The account quota is shared by his chat rooms and machines.')}</span>
            )}
          </footer>
        )}
      </PopoverContent>
    </Popover>
  );
}
