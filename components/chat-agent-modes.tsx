'use client';

import { useEffect, useState } from 'react';
import { Check } from 'lucide-react';
import { useLanguage } from '@/components/language';
import type { Hub } from '@/lib/hub';
import { ErrorText } from './hub-ui';

const knownModes: Record<string, string> = {
  default: 'Default', plan: 'Plan', auto: 'Agent auto mode', build: 'Build',
  acceptEdits: 'Accept edits', dontAsk: 'Deny unapproved actions',
  bypassPermissions: 'Bypass permissions',
};

export function agentModeLabel(id: string, name = id) {
  return Object.hasOwn(knownModes, id) ? knownModes[id] : name;
}

type Mode = { id: string; name: string; description?: string; dangerous?: boolean };
type Modes = { current: string | null; options: Mode[]; unavailable?: boolean };

export function ChatAgentModes({ api, sessionId, disabled, onChange }: {
  api: Hub['api'];
  sessionId: string;
  disabled: boolean;
  onChange: () => Promise<void>;
}) {
  const { t } = useLanguage();
  const [modes, setModes] = useState<Modes | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState<Mode | null>(null);
  const path = `/hub/sessions/${sessionId}/modes`;
  useEffect(() => {
    if (disabled) return;
    let active = true;
    void api<Modes>(path, 'POST', {}).then(
      (result) => { if (active) { setModes(result); setError(''); } },
      (reason: Error) => { if (active) setError(reason.message); },
    );
    return () => { active = false; };
  }, [api, disabled, path]);

  async function change(modeId: string | null, confirmBypass = false) {
    if (disabled || busy) return;
    setBusy(true);
    setError('');
    try {
      setModes(await api<Modes>(path, 'POST', { modeId, confirmBypass }));
      setConfirm(null);
      await onChange();
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <fieldset className="chat-native-modes">
      <legend>{t('Agent mode')}</legend>
      {disabled ? <small>{t('Agent mode can be changed between turns.')}</small>
        : !modes && !error ? <small>{t('Loading agent modes…')}</small> : null}
      {!disabled && modes && (confirm ? (
        <div className="chat-mode-confirm">
          <small>{t('The agent may run tools without asking in this mode.')}</small>
          <div className="form-actions">
            <button type="button" className="hub-button" disabled={busy} onClick={() => setConfirm(null)}>{t('Cancel')}</button>
            <button type="button" className="hub-button" disabled={busy}
              onClick={() => void change(confirm.id, true)}>{t('Bypass permissions')}</button>
          </div>
        </div>
      ) : (
        <div className="chat-native-mode-options">
          {modes.options.map((mode) => (
            <button type="button" key={mode.id} disabled={busy}
              aria-pressed={mode.id === modes.current}
              title={mode.description ? t(mode.description) : undefined}
              onClick={() => {
                if (mode.id === modes.current) return;
                if (mode.dangerous) setConfirm(mode);
                else void change(mode.id);
              }}>
              <span>{t(agentModeLabel(mode.id, mode.name))}</span>
              {mode.id === modes.current && <Check size={14} />}
            </button>
          ))}
          {!modes.options.length && <small>{t('This agent version does not expose any modes.')}</small>}
          {modes.unavailable && <button type="button" disabled={busy} onClick={() => void change(null)}>{t('Reset unavailable mode')}</button>}
        </div>
      ))}
      <ErrorText error={error} />
    </fieldset>
  );
}
