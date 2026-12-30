'use client';

import { useId } from 'react';
import { useLanguage } from './language';
import type { Translate } from '@/lib/i18n/translate.mjs';
import type { AgentAccount, AgentProvider, Hub } from '@/lib/hub';
import { WorkspaceSelect, type WorkspaceOption } from './workspace-select';

export const labels = {
  connected: 'Connected',
  pending: 'Waiting for sign-in',
  disconnected: 'Disconnected',
  error: 'Sign-in required',
};

export function accountChoices(
  t: Translate,
  accounts: AgentAccount[],
  provider: AgentProvider,
  value: string,
  defaultName?: string,
  allowNative = true,
): WorkspaceOption[] {
  const local =
    provider === 'claude'
      ? t('Subscription / machine profile')
      : t('Machine account');
  const choices: WorkspaceOption[] = [];
  if (defaultName !== undefined)
    choices.push({
      value: '__default',
      label: t('Machine default · {0}', defaultName || local),
    });
  if (allowNative) choices.push({ value: '', label: local });
  for (const account of accounts) {
    if (
      account.provider !== provider ||
      (account.status !== 'connected' && account.id !== value)
    )
      continue;
    choices.push({
      value: account.id,
      label: account.name,
      disabled: account.status !== 'connected',
      description: [
        account.email,
        account.status !== 'connected' && t(labels[account.status]),
      ]
        .filter(Boolean)
        .join(' · '),
    });
  }
  if (value && !choices.some((choice) => choice.value === value)) {
    choices.push({ value, label: t('Account unavailable'), disabled: true });
  }
  return choices;
}

export function AccountSelect({
  hub,
  provider,
  value,
  onChange,
  disabled = false,
  defaultName,
  allowNative = true,
}: {
  hub: Hub;
  provider: AgentProvider;
  value: string;
  onChange: (id: string) => void;
  disabled?: boolean;
  defaultName?: string;
  allowNative?: boolean;
}) {
  const { t } = useLanguage();
  const accounts = hub.data.accounts || [];
  const accountInputId = useId();
  return (
    <label htmlFor={accountInputId} className="hub-field account-select">
      <span>{t('Account')}</span>
      <WorkspaceSelect
        id={accountInputId}
        aria-label={t('Agent account')}
        value={value}
        disabled={disabled}
        onValueChange={onChange}
        options={accountChoices(
          t,
          accounts,
          provider,
          value,
          defaultName,
          allowNative,
        )}
      />
    </label>
  );
}
