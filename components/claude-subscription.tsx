'use client';

import { useLanguage } from '@/components/language';
import { WorkspaceSelect } from './workspace-select';
import { useCallback, useEffect, useState } from 'react';
import {
  Check,
  Download,
  ExternalLink,
  LoaderCircle,
  LogIn,
  RefreshCw,
} from 'lucide-react';
import type { Server } from '@/lib/domain';
import type { AgentStatus, Hub } from '@/lib/hub';
import { isClaudeSubscription } from '@/lib/claude-auth.mjs';
import { ErrorText, Field } from './hub-ui';

type Task = {
  id: string;
  machineId: string;
  provider: string;
  operation: string;
  status: string;
  output: string;
  loginUrl?: string;
};

export function ClaudeSubscription({
  hub,
  machines,
  onUse,
}: {
  hub: Hub;
  machines: Server[];
  onUse: (machineId: string) => Promise<unknown>;
}) {
  const { t } = useLanguage();
  const [machineId, setMachineId] = useState('');
  const machine = machines.find((m) => m.id === machineId);
  const available =
    !!machine &&
    (machine.transport !== 'connector' || machine.status === 'online');
  const [status, setStatus] = useState<AgentStatus | null>(null),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false),
    [checking, setChecking] = useState(available),
    [taskId, setTaskId] = useState(
      hub.data.tasks?.find(
        (t) => t.machineId === machineId && t.provider === 'claude',
      )?.id || '',
    ),
    [task, setTask] = useState<Task | null>(null),
    [code, setCode] = useState(''),
    [confirmInstall, setConfirmInstall] = useState(false);
  const api = hub.api;
  const base = `/machines/${machineId}/agents/claude`;
  const check = useCallback(async () => {
    if (!machineId) return;
    setBusy(true);
    setError('');
    try {
      setStatus(
        await api<AgentStatus>(
          `/hub/machines/${machineId}/agents/claude/subscription`,
        ),
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }, [api, machineId]);
  useEffect(() => {
    let active = true;
    if (!machineId || !available) return;
    void api<AgentStatus>(
      `/hub/machines/${machineId}/agents/claude/subscription`,
    )
      .then((s) => {
        if (active) setStatus(s);
      })
      .catch((e) => {
        if (active) setError(e.message);
      })
      .finally(() => {
        if (active) setChecking(false);
      });
    return () => {
      active = false;
    };
  }, [api, machineId, available]);
  useEffect(() => {
    if (!taskId) return;
    let active = true,
      loading = false;
    const poll = async () => {
      if (loading) return;
      loading = true;
      try {
        const result = await api<Task>(`/hub/tasks/${taskId}`);
        if (!active) return;
        setTask(result);
        if (result.status !== 'running') {
          setTaskId('');
          setCode('');
          if (result.status === 'success') await check();
        }
      } catch (e) {
        if (active) {
          setError((e as Error).message);
          setTaskId('');
        }
      } finally {
        loading = false;
      }
    };
    void poll();
    const timer = setInterval(poll, 1500);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [taskId, api, check]);
  async function operate(operation: 'install' | 'login') {
    setBusy(true);
    setError('');
    setTask(null);
    setCode('');
    try {
      const result = await hub.mutate<{ id: string }>(base + '/' + operation, {
        confirm: true,
      });
      setTaskId(result.id);
      setConfirmInstall(false);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function sendCode() {
    if (!taskId || !code.trim()) return;
    setBusy(true);
    setError('');
    try {
      await hub.mutate(`/tasks/${taskId}/input`, { input: code.trim() });
      setCode('');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const subscription = status?.ready && isClaudeSubscription(status.account);
  return (
    <div className="hub-form">
      <Field
        label={t('Sign-in machine')}
        hint={
          machines.length
            ? t('Select where to connect your Claude account. Installation and login are done in this window.')
            : t('First, add the machine in the "Servers" section.')
        }
      >
        <WorkspaceSelect
          aria-label={t('Machine for the Claude subscription')}
          required
          value={machineId}
          disabled={busy || !!taskId}
          onValueChange={(choice) => {
            const id = choice;
            setMachineId(id);
            setStatus(null);
            setTask(null);
            setCode('');
            setError('');
            setConfirmInstall(false);
            setTaskId(
              hub.data.tasks?.find(
                (t) => t.machineId === id && t.provider === 'claude',
              )?.id || '',
            );
            const next = machines.find((m) => m.id === id);
            setChecking(
              !!next &&
                (next.transport !== 'connector' || next.status === 'online'),
            );
          }}
          options={[
            { value: '', label: t('Select a machine to sign in on'), disabled: true },
            ...machines.map((m) => ({
              value: m.id,
              label:
                m.name +
                (m.transport === 'connector' && m.status !== 'online'
                  ? (' ' + t('· Offline'))
                  : ''),
            })),
          ]}
        />
      </Field>
      <p className="hub-note">{t('The Claude subscription connects without an API key, and the session stays on the selected machine.')}</p>
      {!available && !!machine && (
        <p className="hub-note">{t('Connect this machine to install Claude and enter.')}</p>
      )}
      {checking && !status && (
        <p className="hub-note">
          <LoaderCircle className="spin" size={15} />{' ' + t('Checking Claude Code and the machine account…')}</p>
      )}
      {status && (
        <div className="hub-note">
          {subscription ? <Check size={16} /> : <LogIn size={16} />}{' '}
          {subscription
            ? t('Subscription connected{0}{1}', status.account?.email ? ` · ${status.account.email}` : '', status.account?.planType ? ` · ${status.account.planType}` : '')
            : status.missing
              ? t('Claude Code is not yet installed on this machine. Click "Install Claude Code", then sign in with a subscription.')
              : status.account?.type === 'api_key'
                ? t('The machine now has an API key active. Sign in with a subscription; if the key is set in the CLI environment or settings, remove it to use the subscription.')
                : status.ready
                  ? t('Sign in to your Claude account.')
                  : status.error || t('Claude Code is not installed yet.')}
        </div>
      )}
      <div className="provider-actions">
        <button
          type="button"
          className="hub-button"
          disabled={busy || checking || !!taskId || !available}
          onClick={() => void check()}
        >
          <RefreshCw size={14} />{' ' + t('Check connection')}</button>
        {(!status?.installed || !status.adapterVersion) && (
          <button
            type="button"
            className="hub-button"
            disabled={busy || checking || !!taskId || !available}
            onClick={() => setConfirmInstall(true)}
          >
            <Download size={14} />{' ' + t('Install Claude Code')}</button>
        )}
        <button
          type="button"
          className="hub-button primary"
          disabled={
            busy || checking || !!taskId || !available || !status?.installed
          }
          onClick={() => void operate('login')}
        >
          <LogIn size={14} />{' '}
          {subscription ? t('Change your Claude account') : t('Sign in with a Claude subscription')}
        </button>
      </div>
      {confirmInstall && (
        <div className="device-login">
          <p>{t('Install Claude Code and Adapter on') + ' '}<b>{machine?.name}</b>{' ' + t('user-only') + ' '}<b>{machine?.username}</b>{t('Packages will be downloaded and, if necessary, Node.js. settings and designs will be saved.')}</p>
          <div className="provider-actions">
            <button
              type="button"
              className="hub-button"
              onClick={() => setConfirmInstall(false)}
            >{t('Cancellation of the installation')}</button>
            <button
              type="button"
              className="hub-button primary"
              disabled={busy}
              onClick={() => void operate('install')}
            >{t('Install on this machine')}</button>
          </div>
        </div>
      )}
      {task && (
        <div className="task-output">
          <div>
            <span>
              {task.status === 'running'
                ? t('Looking forward to completion…')
                : task.status === 'success'
                  ? t('Ready')
                  : t('The operation was interrupted or ended with an error')}
            </span>
            {taskId && (
              <button
                className="text-button"
                type="button"
                onClick={async () => {
                  try {
                    await hub.mutate(`/tasks/${taskId}/stop`);
                  } catch (e) {
                    setError((e as Error).message);
                  }
                }}
              >{t('Stop')}</button>
            )}
          </div>
          <pre>{task.output || t('Waiting for Claude Code output…')}</pre>
          {task.loginUrl && task.status === 'running' && (
            <>
              <p>{t('Open the Claude page and sign in with a subscription account. The password is entered only on the Claude website.')}</p>
              <a
                className="hub-button primary"
                href={task.loginUrl}
                target="_blank"
                rel="noreferrer"
              >{t('Open entrance to Claude') + ' '}<ExternalLink size={14} />
              </a>
              <Field label={t('Code from the login page if requested by Claude')}>
                <input
                  aria-label={t('Claude entry code')}
                  type="password"
                  autoComplete="off"
                  value={code}
                  disabled={busy}
                  onChange={(e) => setCode(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void sendCode();
                    }
                  }}
                />
              </Field>
              <button
                type="button"
                className="hub-button"
                disabled={busy || !code.trim()}
                onClick={() => void sendCode()}
              >{t('Send the Claude code')}</button>
            </>
          )}
        </div>
      )}
      {subscription && (
        <>
          <p className="hub-note">{t('The new Claude chats on this machine will use a subscription. The chats already created will save the selected accounts. For another subscription account, use Change Account; the machine\'s full-time profile is shared with its chats.')}</p>
          <button
            type="button"
            className="hub-button primary"
            disabled={busy || !!taskId}
            onClick={async () => {
              setBusy(true);
              setError('');
              try {
                await onUse(machineId);
              } catch (e) {
                setError((e as Error).message);
              } finally {
                setBusy(false);
              }
            }}
          >{t('Use a subscription for new chats')}</button>
        </>
      )}
      <ErrorText error={error} />
    </div>
  );
}
