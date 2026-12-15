'use client';

import { useLanguage } from '@/components/language';
import { lazy, Suspense, useEffect, useEffectEvent, useRef, useState } from 'react';
import {
  Server as ServerIcon,
  Boxes,
  Monitor,
  MessageSquare,
  Plus,
  ArrowLeft,
  ArrowUpRight,
  Eye,
  EyeOff,
  Terminal,
  RefreshCw,
  Network,
  ShieldCheck,
  Download,
  LogIn,
  LogOut,
  Check,
  Link2,
  Unplug,
  ChevronRight,
  LoaderCircle,
  MoreHorizontal,
  Settings2,
  Trash2,
  GripVertical,
  Pencil,
} from 'lucide-react';
import type { Server } from '@/lib/domain';
import type { Workspace } from '@/lib/use-workspace';
import {
  providerNames,
  agentProviders,
  type Hub,
  type AgentProvider,
  type AgentStatus,
} from '@/lib/hub';
import { Field, Modal, CopyButton, ErrorText, Submit } from './hub-ui';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from './ui/dropdown-menu';
import { ServerConsole } from './server-console';
import { agentPathSetup } from '@/lib/agent-path.mjs';
import { formatBytes, resourceSummary } from '@/lib/machine-metrics.mjs';
const MachineMetrics = lazy(() =>
  import('./machine-metrics').then((m) => ({ default: m.MachineMetrics })),
);
import { AccountSelect } from './agent-accounts';
import { AgentIcon } from './agent-icon';
import { automaticConnectorEndpoint, connectorInstallCommand, sshAddressFields, sshAddressInput } from '@/lib/machine-connection.mjs';
import { offerSshPasswordSave } from '@/lib/ssh-password';

const available = (s: Server) => ['online', 'needs_setup'].includes(s.status);
const pct = (v: number | null | undefined) =>
  v == null ? '—' : `${Math.round(v)}%`;
// oxlint-disable-next-line eslint/no-control-regex -- ANSI formatting sequences start with ESC.
const ansiSequence = /\x1b\[[0-9;?]*[a-zA-Z]/g;

function AddressRow({ label, value }: { label: string; value?: string }) {
  const { t } = useLanguage();
  return (
    <div className="address-row">
      <span>{label}</span>
      <div>
        <code>{value || t('Unknown')}</code>
        {value && <CopyButton value={value} />}
      </div>
    </div>
  );
}
export function ServerForm({
  ws,
  existing,
  hostSshUser,
  onClose,
  onSaved,
}: {
  ws: Workspace;
  existing?: Server;
  hostSshUser?: 'root' | 'mayplane';
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t } = useLanguage();
  const [form, setForm] = useState({
    name: existing?.name || (hostSshUser ? t('Panel host - {0}', hostSshUser) : ''),
    ...sshAddressFields(existing || (hostSshUser ? { host: '127.0.0.1' } : undefined)),
    port: String(existing?.port || 22),
    username: existing?.username || hostSshUser || 'root',
    region: existing?.region || '',
    consoleUrl: existing?.consoleUrl || '',
    notes: '',
    password: '',
    privateKey: '',
  });
  const [method, setMethod] = useState(hostSshUser ? 'key' : 'password'),
    [fingerprint, setFingerprint] = useState(existing?.fingerprint || ''),
    [confirmed, setConfirmed] = useState(!!existing?.fingerprint),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const address = sshAddressInput(form, existing?.host);
  const changed = (name: keyof typeof form, value: string) => {
    const next = { ...form, [name]: value };
    setForm(next);
    if (name === 'port' || name === 'username' ||
        sshAddressInput(next, existing?.host).host !== address.host) {
      setFingerprint('');
      setConfirmed(false);
    }
  };
  return (
    <Modal
      title={hostSshUser ? t('Panel host over SSH · {0}', hostSshUser) : existing ? t('Settings of the SSH server') : t('Connect the server')}
      description={hostSshUser
        ? t('Specify the key or password for the {0} user who is allowed to log in via SSH on this server.', hostSshUser)
        : t('Any Linux server with SSH: VPS, dedicated server, or machine in a VPN.')}
      onClose={onClose}
    >
      <form
        className="hub-form"
        onSubmit={async (e) => {
          e.preventDefault();
          if (busy || !confirmed || !fingerprint) return;
          setError('');
          setBusy(true);
          try {
            const enteredPassword = new FormData(e.currentTarget).get('password');
            const password = method === 'password' && typeof enteredPassword === 'string'
              ? enteredPassword
              : undefined;
            const server = {
              name: form.name,
              ...address,
              port: Number(form.port),
              username: form.username,
            };
            await ws.action(
              existing ? `/servers/${existing.id}` : '/servers',
              {
                ...server,
                region: form.region,
                consoleUrl: form.consoleUrl,
                ...(!existing && !hostSshUser ? { notes: form.notes } : {}),
                fingerprint,
                password,
                privateKey: method === 'key' ? form.privateKey : undefined,
              },
              existing ? 'PATCH' : 'POST',
            );
            if (password) void offerSshPasswordSave(server, password);
            onSaved();
          } catch (e) {
            setError((e as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <div className={hostSshUser ? undefined : 'form-grid'}>
          <Field label={t('Name')}>
            <input
              required
              placeholder="Production"
              value={form.name}
              maxLength={64}
              onChange={(e) => changed('name', e.target.value)}
            />
          </Field>
          {!hostSshUser && (
            <Field label={t('Provider/location')}>
              <input
                placeholder="Hetzner · Helsinki"
                value={form.region}
                maxLength={80}
                onChange={(e) => changed('region', e.target.value)}
              />
            </Field>
          )}
        </div>
        <div className="form-grid host-fields">
          {hostSshUser ? (
            <Field label={t('IP address')}><input value={address.host} readOnly /></Field>
          ) : (
            <Field label="IPv4">
              <input
                required={!form.ipv6.trim()}
                placeholder="203.0.113.10"
                value={form.ipv4}
                onChange={(e) => changed('ipv4', e.target.value)}
              />
            </Field>
          )}
          <Field label={t('SSH port')}>
            <input
              required
              type="number"
              min={1}
              max={65535}
              value={form.port}
              onChange={(e) => changed('port', e.target.value)}
            />
          </Field>
        </div>
        {!hostSshUser && (
          <Field label="IPv6" hint={t('You can give one address or both.')}>
            <input
              required={!form.ipv4.trim()}
              placeholder="2001:db8::10"
              value={form.ipv6}
              onChange={(e) => changed('ipv6', e.target.value)}
            />
          </Field>
        )}
        <Field
          label={t('User')}
          hint={hostSshUser === 'root'
            ? t('The chats and SSH console on this connection run from root.')
            : hostSshUser ? undefined : t('For agents, we recommend a separate user without root access.')}
        >
          <input
            name="username"
            required
            value={form.username}
            readOnly={!!hostSshUser}
            onChange={(e) => changed('username', e.target.value)}
            autoComplete="username"
          />
        </Field>
        <div className="segmented-control">
          <button
            type="button"
            className={method === 'password' ? 'active' : ''}
            onClick={() => setMethod('password')}
          >{t('Password')}</button>
          <button
            type="button"
            className={method === 'key' ? 'active' : ''}
            onClick={() => setMethod('key')}
          >{t('SSH-key')}</button>
        </div>
        {method === 'password' ? (
          <Field
            label={t('SSH password')}
            hint={
              existing
                ? t('The empty field retains the previous accesses.')
                : t('It is stored encrypted on the server part of the panel.')
            }
          >
            <input
              name="password"
              type="password"
              required={!existing}
              value={form.password}
              onChange={(e) => changed('password', e.target.value)}
              autoComplete="current-password"
            />
          </Field>
        ) : (
          <Field
            label={t('Private key')}
            hint={t('The key is without passphrase. It\'s stored encrypted.')}
          >
            <textarea
              rows={4}
              required={!existing}
              value={form.privateKey}
              onChange={(e) => changed('privateKey', e.target.value)}
              placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
            />
          </Field>
        )}
        <div className="fingerprint-box">
          <button
            type="button"
            className="hub-button"
            disabled={busy || !address.host || !form.name}
            onClick={async () => {
              setBusy(true);
              setError('');
              try {
                const r = await ws.api<{ fingerprint: string }>(
                  '/servers/fingerprint',
                  'POST',
                  { name: form.name, ...address, port: Number(form.port), username: form.username },
                );
                setFingerprint(r.fingerprint);
                setConfirmed(false);
              } catch (e) {
                setError((e as Error).message);
              } finally {
                setBusy(false);
              }
            }}
          >
            <ShieldCheck size={16} />{t('Get an SSH print')}</button>
          {fingerprint && (
            <>
              <code>{fingerprint}</code>
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={confirmed}
                  onChange={(e) => setConfirmed(e.target.checked)}
                />{t('Checked the print with the console or panel provider')}</label>
            </>
          )}
        </div>
        {!hostSshUser && (
          <Field
            label={t('VNC/Console Provider · optional')}
            hint={t('HTTPS-link to the console in the provider dashboard, without tokens and passwords in the URL.')}
          >
            <input
              type="url"
              value={form.consoleUrl}
              onChange={(e) => changed('consoleUrl', e.target.value)}
              placeholder="https://provider.example.com/servers/console"
            />
          </Field>
        )}
        {!existing && !hostSshUser && (
          <Field label={t('Notes')}>
            <textarea rows={2} maxLength={4000} value={form.notes}
              onChange={(e) => changed('notes', e.target.value)} />
          </Field>
        )}
        <ErrorText error={error} />
        <div className="form-actions">
          <button type="button" className="hub-button" onClick={onClose}>{t('Cancel')}</button>
          <button
            className="hub-button primary"
            type="submit"
            disabled={busy || !confirmed || !fingerprint}
          >
            {busy && <LoaderCircle size={15} className="spin" />}
            {existing ? t('Save') : hostSshUser ? t('Connect {0}', hostSshUser) : t('Connect the server')}
          </button>
        </div>
      </form>
    </Modal>
  );
}

type ConnectorLan = {
  addresses: { name: string; address: string }[];
  active: { address: string; url: string; pin: string } | null;
  error: string;
  port: number;
};

export function PairComputer({
  hub,
  ws,
  onClose,
  onPaired,
}: {
  hub: Hub;
  ws: Workspace;
  onClose: () => void;
  onPaired: (machineId?: string) => void;
}) {
  const { t } = useLanguage();
  const [name, setName] = useState(t('Home PC')),
    [ticket, setTicket] = useState<{ code: string; endpoint: string; pin?: string } | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const [expires, setExpires] = useState(0);
  const [expiresAt, setExpiresAt] = useState(0),
    [pairId, setPairId] = useState(''),
    [pairedMachine, setPairedMachine] = useState(''),
    [platform, setPlatform] = useState('windows'),
    [lan, setLan] = useState<ConnectorLan | null>(null),
    [lanAddress, setLanAddress] = useState(''),
    [kind, setKind] = useState('computer'),
    [hostName, setHostName] = useState(t('Panel host'));
  useEffect(() => {
    if (!expiresAt) return;
    const timer = setInterval(
      () => setExpires(Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000))),
      1000,
    );
    return () => clearInterval(timer);
  }, [expiresAt]);
  const [pageOrigin] = useState(() => typeof window === 'undefined' ? '' : window.location.origin);
  let endpoint = '';
  let addressError = '';
  if (pageOrigin) {
    try {
      endpoint = automaticConnectorEndpoint({
        publicUrl: hub.data.connection?.connectorUrl,
        apiUrl: ws.connection?.url,
        pageOrigin,
      });
    } catch (e) {
      addressError = (e as Error).message;
    }
  }
  const local = endpoint.startsWith('ws://');
  const { api, refresh } = hub;
  const { action } = ws;
  async function refreshMachines() {
    await action('/hub', {}, 'GET');
    await refresh();
  }
  const finishPair = useEffectEvent(async (machineId: string, isOpen: () => boolean) => {
    await refreshMachines();
    if (isOpen()) onPaired(machineId);
  });
  useEffect(() => {
    if (!local) return;
    let live = true;
    void api<ConnectorLan>('/hub/connector-lan').then((state) => {
      if (!live) return;
      setLan(state);
      setLanAddress(state.active?.address || state.addresses[0]?.address || '');
    }).catch((e) => { if (live) setError((e as Error).message); });
    return () => { live = false; };
  }, [api, local]);
  useEffect(() => {
    if (!pairId) return;
    let live = true,
      inFlight = false;
    const poll = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const state = await api<{
          status: string;
          machineId: string | null;
          online?: boolean;
        }>(`/hub/pair/${pairId}`);
        if (!live) return;
        if (state.status === 'paired' && state.machineId)
          setPairedMachine(state.machineId);
        if (state.online && state.machineId)
          await finishPair(state.machineId, () => live);
      } catch (e) {
        if (live) setError((e as Error).message);
      } finally {
        inFlight = false;
      }
    };
    const timer = setInterval(poll, 1800);
    void poll();
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [pairId, api]);

  const useLanByDefault = local && (!ticket || !!ticket.pin);

  async function createPair(useLan = useLanByDefault) {
    setBusy(true);
    setError('');
    try {
      let nextEndpoint = endpoint;
      let pin: string | undefined;
      if (useLan) {
        const network = lan?.active
          ? lan
          : await api<ConnectorLan>('/hub/connector-lan', 'POST', { address: lanAddress });
        if (!network.active) throw new Error(t('The local network address is not available.'));
        setLan(network);
        nextEndpoint = network.active.url;
        pin = network.active.pin;
      }
      if (pairId) await api(`/hub/pair/${pairId}`, 'DELETE', {});
      const next = await api<{ code: string; expiresIn: number; pairingId: string; expiresAt: number }>(
        '/hub/pair', 'POST', { name },
      );
      setTicket({ code: next.code, endpoint: nextEndpoint, pin });
      setExpires(next.expiresIn);
      setExpiresAt(next.expiresAt);
      setPairId(next.pairingId);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const command = ticket && expires && !pairedMachine
    ? connectorInstallCommand({ platform, ...ticket })
    : '';
  return (
    <Modal
      title={t('Connect a machine')}
      description={t('Install the connector on Windows, macOS or Linux with one command.')}
      onClose={onClose}
    >
      <div className="hub-form">
        <div className="segmented-control">
          <button
            type="button"
            className={kind === 'computer' ? 'active' : ''}
            onClick={() => setKind('computer')}
          >{t('PC, Mac mini, or local server')}</button>
          <button
            type="button"
            className={kind === 'host' ? 'active' : ''}
            onClick={() => setKind('host')}
          >{t('Panel host')}</button>
        </div>
        {kind === 'host' ? (
          <>
            <Field label={t('Name of the host')}>
              <input
                value={hostName}
                onChange={(e) => setHostName(e.target.value)}
                maxLength={64}
              />
            </Field>
            <div className="connection-choice">
              <Monitor size={24} />
              <div>
                <strong>{t('Panel host ·') + ' '}{hub.data.host?.name || t('panel')}
                </strong>
                <p>{t('This machine runs the server part of the panel, and the agents will work with the files from the user')}{' '}
                  {hub.data.host?.username || t('panels')}.
                </p>
              </div>
              <button
                className="hub-button"
                disabled={busy || !!hub.data.localMachineId || !hostName.trim()}
                onClick={async () => {
                  setBusy(true);
                  try {
                    await ws.action('/hub/host', { name: hostName });
                    await hub.refresh();
                    onPaired();
                  } catch (e) {
                    setError((e as Error).message);
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                {hub.data.localMachineId ? t('Already added') : t('Add a host')}
              </button>
            </div>
            <p className="hub-note">{t('This is not the computer that opens the browser. If the panel is hosted on a VPS, VPS will be added here.')}</p>
          </>
        ) : (
          <>
            <Field label={t('Name')}>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                maxLength={64}
                disabled={!!ticket || busy}
              />
            </Field>
            <Field label={t('Connected computer system')}>
              <select value={platform} onChange={(e) => setPlatform(e.target.value)}>
                <option value="windows">Windows</option>
                <option value="macos">macOS</option>
                <option value="linux">Linux</option>
              </select>
            </Field>
            <ErrorText error={addressError} />
            {local && (
              <>
                <p className="hub-note">{t('Both computers must be on the same LAN, and if the OS asks about network access, allow it for a private network.')}</p>
                {!!lan?.addresses.length && (
                  <Field label={t('Address of the panel in the local network')}>
                    <select value={lanAddress} disabled={!!ticket || busy || !!lan.active} onChange={(e) => setLanAddress(e.target.value)}>
                      {lan.addresses.map(({ address, name }) => (
                        <option key={`${address}-${name}`} value={address}>{address} · {name}</option>
                      ))}
                    </select>
                  </Field>
                )}
                {lan && !lan.addresses.length && (
                  <p className="hub-note">{t('Local IP is not found. Connect the panel host to the network or open the panel at the available HTTPS address.')}</p>
                )}
                <ErrorText error={lan?.error || ''} />
              </>
            )}
            {command && (
              <div className="connector-command">
                <p className="hub-note">{t('On the other computer, open') + ' '}{platform === 'windows' ? 'PowerShell' : t('Terminal')}{t(', insert the command and press Enter. Come back here after installation.')}</p>
                <CopyButton value={command} label={t('Copy command')} showLabel />
                <details>
                  <summary>{t('Show command')}</summary>
                  <textarea aria-label={t('Pairing command')} readOnly value={command} rows={4} onFocus={(event) => event.target.select()} />
                </details>
                {!ticket?.pin && (
                  <details>
                    <summary>{t('Connect an already manually installed connector')}</summary>
                    <p className="hub-note">{t('Enter this code when the connector requests it.')}</p>
                    <div className="copy-code">
                      <code>{ticket?.code}</code>
                      <CopyButton value={ticket?.code || ''} label={t('Copy one-time code')} />
                    </div>
                  </details>
                )}
                <p className="hub-note">{t('We\'re waiting for the computer') + ' '}{Math.floor(expires / 60)}:{String(expires % 60).padStart(2, '0')}.
                  {ticket?.pin && <>{' ' + t('A TCP port must be available to connect') + ' '}{lan?.port}{' ' + t('on the panel host.')}</>}
                </p>
              </div>
            )}
            {pairedMachine && (
              <>
                <p className="hub-note"><output>{t('We\'re waiting for the connector to launch.')}</output></p>
                <button className="hub-button" onClick={async () => {
                  try {
                    await refreshMachines();
                    onPaired(pairedMachine);
                  } catch (e) {
                    setError((e as Error).message);
                  }
                }}>{t('Open a computer card')}</button>
              </>
            )}
            {!pairedMachine && !command && (
              <>
                {ticket && <p className="hub-note"><output>{t('The command has expired.')}</output></p>}
                <button
                  className="hub-button primary"
                  disabled={busy || !name.trim() || !endpoint || (useLanByDefault && !lanAddress)}
                  onClick={() => void createPair()}
                >
                  {busy ? <LoaderCircle size={16} className="spin" /> : <Link2 size={16} />}
                  {ticket ? t('Generate a new command') : t('Get pairing command')}
                </button>
              </>
            )}
            {!ticket && local && lan?.active && (
              <details>
                <summary>{t('Connection management in the local network')}</summary>
                <p className="hub-note">{t('Disabling will stop connections through this local address.')}</p>
                <button className="hub-button" disabled={busy} onClick={async () => {
                  setBusy(true);
                  setError('');
                  try {
                    const state = await api<ConnectorLan>('/hub/connector-lan', 'DELETE', {});
                    setLan(state);
                    setLanAddress(state.addresses[0]?.address || '');
                  } catch (e) {
                    setError((e as Error).message);
                  } finally {
                    setBusy(false);
                  }
                }}>{t('Disable local access')}</button>
              </details>
            )}
            {!ticket && local && (
              <details>
                <summary>{t('Connection through an already configured tunnel')}</summary>
                <p className="hub-note">{t('The tunnel must lead from the connected computer to the') + ' '}{endpoint}.</p>
                <button className="hub-button" disabled={busy || !name.trim()} onClick={() => void createPair(false)}>{t('Get a tunnel command')}</button>
              </details>
            )}
          </>
        )}
        <ErrorText error={error} />
      </div>
    </Modal>
  );
}

function ProviderPanel({
  machine,
  provider,
  hub,
  onLoginTerminal,
  onAccounts,
  onAccountChanged,
}: {
  machine: Server;
  provider: AgentProvider;
  hub: Hub;
  onLoginTerminal: () => void;
  onAccounts: () => void;
  onAccountChanged: (id: string | null) => Promise<unknown>;
}) {
  const { t } = useLanguage();
  const [status, setStatus] = useState<AgentStatus | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const [login, setLogin] = useState<{
      verificationUrl?: string;
      userCode?: string;
    } | null>(null),
    [taskId, setTaskId] = useState(''),
    [task, setTask] = useState<{
      status: string;
      output: string;
      operation: string;
      loginUrl?: string;
    } | null>(null),
    [input, setInput] = useState(''),
    [confirm, setConfirm] = useState<'install' | 'update' | null>(null);
  type UpdateInfo = { installedVersion: string; latestVersion: string; updateAvailable: boolean };
  const [updates, setUpdates] = useState<UpdateInfo | null>(null);
  const installed = status?.installed || !!updates;
  const base = `/machines/${machine.id}/agents/${provider}`;
  const api = hub.api;
  const seenTasks = useRef(new Set<string>());
  useEffect(() => {
    const running = hub.data.tasks?.find(
      (t) =>
        t.machineId === machine.id &&
        t.provider === provider &&
        !seenTasks.current.has(t.id),
    );
    if (running && !taskId) {
      seenTasks.current.add(running.id);
      setTaskId(running.id);
    }
  }, [hub.data.tasks, machine.id, provider, taskId]);
  async function check() {
    setBusy(true);
    try {
      const current = await api<AgentStatus>('/hub' + base);
      setStatus(current);
      setUpdates(null);
      setError('');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function checkUpdates() {
    setBusy(true);
    setError('');
    try {
      const info = await api<UpdateInfo>('/hub' + base + '/updates');
      setUpdates(info);
      setStatus((current) => current?.installed ? current : null);
    } catch (reason) {
      setUpdates(null);
      setError((reason as Error).message);
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    if (!taskId) return;
    let active = true,
      loading = false;
    const poll = async () => {
      if (loading) return;
      loading = true;
      try {
        const result = await api<{
          status: string;
          output: string;
          operation: string;
          loginUrl?: string;
        }>(`/hub/tasks/${taskId}`);
        if (active) {
          setTask(result);
          if (result.status !== 'running') {
            if (result.status === 'success') {
              const next = await api<AgentStatus>('/hub' + base);
              if (active) setStatus(next);
              if (result.operation === 'update' && next.installed) {
                const info = await api<UpdateInfo>('/hub' + base + '/updates');
                if (active) setUpdates(info);
              }
            }
            if (active) setTaskId('');
          }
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
  }, [taskId, api, base]);
  async function operate(action: string) {
    setBusy(true);
    setError('');
    try {
      const result = await hub.mutate<{
        id?: string;
        verificationUrl?: string;
        userCode?: string;
      }>(base + '/' + action, { confirm: true });
      if (result.id) setTaskId(result.id);
      if (result.verificationUrl) setLogin(result);
      if (action === 'install' || action === 'update') setUpdates(null);
      setConfirm(null);
      if (action === 'logout') await check();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="provider-panel">
      <div className="provider-panel-heading">
        <div className={`agent-logo ${provider}`}>
          <AgentIcon provider={provider} size={21} />
        </div>
        <div>
          <strong>{providerNames[provider]}</strong>
          <p>
            {installed
              ? updates?.installedVersion || status?.version || t('Installed')
              : t('Agent on this machine')}
          </p>
        </div>
        <span className={`state-badge ${installed ? 'online' : ''}`}>
          {installed
            ? t('Installed')
            : status
              ? status.error && !status.missing
                ? t('Check failed')
                : t('Not found')
              : t('Not checked')}
        </span>
      </div>
      <AccountSelect
        hub={hub}
        provider={provider}
        value={machine.agentAccounts?.[provider] || ''}
        disabled={busy || !!taskId}
        onChange={async (id) => {
          setBusy(true);
          setError('');
          try {
            await onAccountChanged(id || null);
            setStatus(null);
          } catch (e) {
            setError((e as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      />
      <div className="provider-panel-actions">
        <button
          className="hub-button"
          disabled={busy || !!taskId || !available(machine)}
          onClick={() => void check()}
        >
          <RefreshCw size={14} className={busy ? 'spin' : ''} />{t('Check')}</button>
        <button className="hub-button" disabled={busy || !!taskId || !available(machine)}
          onClick={() => void checkUpdates()}>
          <RefreshCw size={14} />{t('Check for updates')}
        </button>
        {(!installed || (provider === 'claude' && status && !status.adapterVersion)) && (
          <button className="hub-button" disabled={busy || !!taskId || !available(machine)}
            onClick={() => setConfirm('install')}>
            <Download size={14} />{t(installed ? 'Repair installation' : 'Install')}
          </button>
        )}
        {installed && (
          <button className="hub-button" disabled={busy || !!taskId || !available(machine) || updates?.updateAvailable === false}
            onClick={() => setConfirm('update')}>
            <Download size={14} />{t('Update')}
          </button>
        )}
        <button
          className="hub-button"
          disabled={busy || !!taskId || !available(machine)}
          onClick={() => {
            onAccounts();
          }}
        >
          <LogIn size={14} />
          {machine.agentAccounts?.[provider]
            ? t('Set up an account')
            : t('Add an account')}
        </button>
        {(provider === 'codex' || provider === 'claude') &&
          status?.account &&
          !machine.agentAccounts?.[provider] && (
            <button
              className="icon-button"
              title={t('Sign out of {0}', providerNames[provider])}
              aria-label={t('Sign out of {0}', providerNames[provider])}
              onClick={() => void operate('logout')}
              disabled={busy}
            >
              <LogOut size={16} />
            </button>
          )}
      </div>
      {updates && (
        <p className="hub-note"><output>{t(
          updates.updateAvailable ? 'Installed {0} · Latest published {1}' : 'No newer release · Installed {0}',
          updates.installedVersion, updates.latestVersion,
        )}</output></p>
      )}
      {!machine.agentAccounts?.[provider] &&
        provider === 'opencode' &&
        (!machine.transport || machine.transport === 'ssh') && (
          <button className="text-button" onClick={onLoginTerminal}>{t('Sign in directly on this machine')}</button>
        )}
      {provider === 'claude' && !machine.agentAccounts?.claude && (
        <button
          type="button"
          className="text-button"
          disabled={busy || !!taskId || !available(machine)}
          onClick={() => void operate('login')}
        >{t('Sign in with a Claude subscription on this machine')}</button>
      )}
      {provider === 'claude' && (
        <p className="hub-note">{t('Use your Claude subscription without an API key, or select an API account from your settings.The subscription is stored on that machine and used when selecting "Claude Subscription/Profile on the Machine."')}</p>
      )}
      {status?.account && (
        <p className="hub-note">
          <Check size={14} />{t('Account connected')}{' '}
          {[status.account.email, status.account.planType].filter(Boolean).map((part) => `· ${part}`).join(' ')}
        </p>
      )}
      {provider === 'codex' &&
        status?.installed &&
        status.ready &&
        !status.account && (
          <p className="hub-note">
            <LogIn size={14} />{' ' + t('Codex is installed. Sign in with ChatGPT or set up API access on this machine.')}</p>
        )}
      {status?.installed && status.ready === false && (
        <p className="hub-note">
          {providerNames[provider]}{' ' + t('it\'s installed, but it\'s not been able to connect to the agent.')}</p>
      )}
      <ErrorText error={status?.error || ''} />
      {login?.verificationUrl && (
        <div className="device-login">
          <p>{t('Open the login page and enter the code. The account will connect to')}{' '}
            <b>{machine.name}</b>.
          </p>
          <div>
            <code>{login.userCode}</code>
            <CopyButton value={login.userCode || ''} />
            <a
              className="hub-button primary"
              href={login.verificationUrl}
              target="_blank"
              rel="noreferrer"
            >{t('Sign in') + ' '}<ArrowUpRight size={15} />
            </a>
          </div>
          <button className="text-button" onClick={() => void check()}>{t('I signed in — check connection')}</button>
        </div>
      )}
      {task && (
        <div className="task-output">
          <div>
            <span>
              {task.status === 'running'
                ? t('Performed…')
                : task.status === 'success'
                  ? t('Ready')
                  : t('The operation failed')}
            </span>
            {taskId && (
              <button
                className="text-button"
                onClick={async () => {
                  await hub.mutate(`/tasks/${taskId}/stop`);
                }}
              >{t('Stop')}</button>
            )}
          </div>
          <pre>
            {task.output.replace(ansiSequence, '') ||
              t('Waiting for output…')}
          </pre>
          {task.loginUrl && task.status === 'running' && (
            <a
              className="hub-button primary"
              href={task.loginUrl}
              target="_blank"
              rel="noreferrer"
            >{t('Open the entrance to Claude Code') + ' '}<ArrowUpRight size={14} />
            </a>
          )}
          {task.status === 'running' && task.operation === 'login' && (
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                try {
                  await hub.mutate(`/tasks/${taskId}/input`, { input });
                  setInput('');
                } catch (e) {
                  setError((e as Error).message);
                }
              }}
            >
              <input
                type={provider === 'claude' ? 'password' : 'text'}
                autoComplete="off"
                value={input}
                onChange={(e) => setInput(e.target.value)}
                placeholder={
                  provider === 'claude'
                    ? t('Code from the login page if requested by Claude')
                    : t('Answer for CLI (you can use the SSH console for the menu)')
                }
                aria-label={t('Sign-in input for {0}', providerNames[provider])}
              />
              <button className="hub-button" type="submit">{t('Send')}</button>
            </form>
          )}
        </div>
      )}
      <ErrorText error={error} />
      {confirm && (
        <div className="install-confirm">
          {confirm === 'update' ? (
            <p>{t('Update {0} on {1}?', providerNames[provider], machine.name)}
              {provider === 'claude' && machine.platform !== 'win32' && <> {t('Claude Code uses the release channel configured on this machine.')}</>}
            </p>
          ) : <p>{t('Install')}{' '}
            <code>
              {provider === 'codex'
                ? '@openai/codex'
                : provider === 'claude'
                  ? 'Claude Code + Claude Agent ACP'
                  : '@opencode/cli'}
            </code>{' '}
            {provider === 'claude' ? (
              <>{t('to the user\'s personal directory; if necessary, a separate Node.js for the adapter will be installed')}</>
            ) : machine.platform !== 'win32' ? (
              <>{t('through the official installer') + ' '}{providerNames[provider]}{' ' + t('npm')}</>
            ) : (
              <>{t('through') + ' '}<code>npm install --global</code>
              </>
            )}{' '}{t('on') + ' '}<b>{machine.name}</b>{' ' + t('user-only')}{' '}
            <b>{machine.username || t('connector')}</b>?{' '}
            {provider === 'claude' ? (
              <>{t('You\'ll install a private adapter, and you\'ll keep the input, settings, and designs.')}</>
            ) : machine.platform !== 'win32' ? (
              <>{t('This machine needs curl.')}{' '}
                {provider === 'codex'
                  ? t('Codex will be installed or updated in ~/.local/bin; input and settings are saved.')
                  : t('Existing installation, settings and running processes are saved.')}
              </>
            ) : (
              <>{t('This machine needs Node.js and npm.')}</>
            )}
          </p>}
          <div>
            <button className="hub-button" onClick={() => setConfirm(null)}>{t('Cancel')}</button>
            <button
              className="hub-button primary"
              disabled={busy}
              onClick={() => void operate(confirm)}
            >{t(confirm === 'update' ? 'Update' : 'Install')}</button>
          </div>
        </div>
      )}
    </div>
  );
}

function MachineMetadata({ ws, machine, onClose }: {
  ws: Workspace;
  machine: Server;
  onClose: () => void;
}) {
  const { t } = useLanguage();
  const [name, setName] = useState(machine.name);
  const [notes, setNotes] = useState(machine.notes || '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  return (
    <Modal title={t('Edit machine details')} onClose={() => { if (!saving) onClose(); }}>
      <form className="hub-form" onSubmit={async (event) => {
        event.preventDefault();
        if (saving || !name.trim()) return;
        setSaving(true);
        setError('');
        try {
          await ws.action(`/hub/machines/${machine.id}/metadata`, { name, notes }, 'PATCH');
          onClose();
        } catch (reason) {
          setError((reason as Error).message);
        } finally {
          setSaving(false);
        }
      }}>
        <Field label={t('Name')}>
          <input required maxLength={64} value={name} onChange={(event) => setName(event.target.value)} />
        </Field>
        <Field label={t('Notes')}>
          <textarea rows={5} maxLength={4000} value={notes} onChange={(event) => setNotes(event.target.value)} />
        </Field>
        <ErrorText error={error} />
        <div className="form-actions">
          <button type="button" className="hub-button" disabled={saving} onClick={onClose}>{t('Cancel')}</button>
          <Submit busy={saving} disabled={!name.trim()}>{t('Save')}</Submit>
        </div>
      </form>
    </Modal>
  );
}

export function MachinesPanel({
  ws,
  hub,
  selectedId,
  onSelect,
  onAdd,
  onPair,
  onNewChat,
  onServices,
  onAccounts,
  onRemove,
}: {
  ws: Workspace;
  hub: Hub;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  onAdd: (server?: Server) => void;
  onPair: () => void;
  onNewChat: (machine: Server) => void;
  onServices: (id: string) => void;
  onAccounts: () => void;
  onRemove: (machine: Server) => void;
}) {
  const { t, locale } = useLanguage();
  const [consoleServer, setConsoleServer] = useState<Server | null>(null),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false),
    [password, setPassword] = useState(''),
    [revoke, setRevoke] = useState(false);
  const [consoleCommand, setConsoleCommand] = useState<string | undefined>();
  const [metadataId, setMetadataId] = useState<string | null>(null);
  const [reordering, setReordering] = useState(false);
  const [pendingOrder, setPendingOrder] = useState<string[] | null>(null);
  const [orderError, setOrderError] = useState('');
  const [drag, setDrag] = useState<{ id: string; over: string } | null>(null);
  const dragPointer = useRef<number | null>(null);
  const machines = ws.data.servers;
  const cards = pendingOrder
    ? pendingOrder.flatMap((id) => machines.find((item) => item.id === id) || [])
    : machines;
  const machine = ws.data.servers.find((s) => s.id === selectedId);
  const sshAddresses = sshAddressFields(machine);
  const isSsh = !machine?.transport || machine.transport === 'ssh';
  const ipv4 = isSsh ? sshAddresses.ipv4 || machine?.ipv4 : machine?.ipv4;
  const ipv6 = isSsh ? sshAddresses.ipv6 || machine?.ipv6 : machine?.ipv6;
  const api = hub.api;
  function machineUnderPointer(clientX: number, clientY: number) {
    return document.elementFromPoint(clientX, clientY)?.closest<HTMLElement>('[data-machine-order-id]')
      ?.dataset.machineOrderId;
  }
  async function moveMachine(id: string, over: string) {
    if (pendingOrder || id === over) return;
    const previousIds = machines.map((item) => item.id);
    const start = previousIds.indexOf(id), end = previousIds.indexOf(over);
    if (start < 0 || end < 0) return;
    const ids = [...previousIds];
    ids.splice(start, 1);
    ids.splice(end, 0, id);
    setPendingOrder(ids);
    setOrderError('');
    try {
      await ws.action('/hub/machines/order', { ids, previousIds }, 'PATCH');
    } catch (reason) {
      setOrderError((reason as Error).message);
    } finally {
      setPendingOrder(null);
    }
  }
  useEffect(() => {
    if (!password) return;
    const timer = setTimeout(() => setPassword(''), 15000);
    return () => clearTimeout(timer);
  }, [password]);
  useEffect(() => {
    if (!selectedId) return;
    let active = true,
      loading = false;
    const poll = async () => {
      if (loading || document.hidden) return;
      loading = true;
      try {
        await api(`/hub/machines/${selectedId}/metrics`, 'POST', {});
        if (active) setError('');
      } catch (e) {
        if (active) setError((e as Error).message);
      } finally {
        loading = false;
      }
    };
    void poll();
    const timer = setInterval(poll, 10000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [selectedId, api]);
  return (
    <div className="hub-page machines-page">
      {machine ? (
        <>
          <button className="back-link" onClick={() => onSelect(null)}>
            <ArrowLeft size={15} />{t('All machines')}</button>
          <div className="page-heading">
            <div>
              <div className="title-with-status">
                <h1>{machine.name}</h1>
                <span
                  className={`state-badge ${available(machine) ? 'online' : ''}`}
                >
                  <i />
                  {available(machine) ? t('Online') : t('Not online')}
                </span>
                <button type="button" className="icon-button" disabled={!ws.connection || !!ws.error}
                  aria-label={t('Edit machine details')} title={t('Edit machine details')}
                  onClick={() => setMetadataId(machine.id)}><Pencil size={15} /></button>
              </div>
              <p>
                {machine.region || t('Your server')}
                <span className="separator">·</span>
                {machine.specs}
              </p>
              {machine.notes && <p className="machine-notes">{machine.notes}</p>}
            </div>
            <div className="heading-actions">
              <button type="button" className="hub-button" disabled={!ws.connection || !!ws.error} onClick={() => onNewChat(machine)}>
                <MessageSquare size={15} />{' ' + t('New chat')}</button>
              <button type="button" className="hub-button" onClick={() => onServices(machine.id)}>
                <Boxes size={15} />{t('Services') + ' '}<span>{hub.data.services.filter((s) => s.machineId === machine.id).length}</span>
              </button>
              {machine.consoleUrl && (
                <a
                  className="hub-button"
                  href={machine.consoleUrl}
                  target="_blank"
                  rel="noreferrer"
                >
                  <Monitor size={16} />{t('VNC/console')}<ArrowUpRight size={13} />
                </a>
              )}
              {machine.transport !== 'connector' ? (
                <button
                  className="hub-button primary"
                  disabled={!available(machine)}
                  onClick={() => {
                    setConsoleCommand(undefined);
                    setConsoleServer(machine);
                  }}
                >
                  <Terminal size={16} />
                  {machine.transport === 'local' ? t('Host console') : t('SSH console')}
                </button>
              ) : (
                <span className="connection-pill">
                  <ShieldCheck size={14} />{t('Outgoing WSS')}</span>
              )}
              <DropdownMenu>
                <DropdownMenuTrigger className="icon-button" aria-label={t('Machine actions')}><MoreHorizontal size={18} /></DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="workspace-menu">
                  {(!machine.transport || machine.transport === 'ssh') && (
                    <DropdownMenuItem onClick={() => onAdd(machine)}><Settings2 />{t('Connection settings')}</DropdownMenuItem>
                  )}
                  <DropdownMenuItem variant="destructive" onClick={() => onRemove(machine)}><Trash2 />{t('Remove machine')}</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </div>
          <Suspense
            fallback={<p className="metrics-help">{t('Loading charts …')}</p>}
          >
            <MachineMetrics key={machine.id} machine={machine} />
          </Suspense>
          <ErrorText error={error} />
          <div className="machine-details-grid">
            <section className="detail-card">
              <div className="section-title">
                <h2>{t('Connection')}</h2>
                <ShieldCheck size={16} />
              </div>
              {ipv4 && <AddressRow label="IPv4" value={ipv4} />}
              {ipv6 && <AddressRow label="IPv6" value={ipv6} />}
              {isSsh && (
                <>
                  <AddressRow
                    label="SSH"
                    value={`ssh ${machine.port !== 22 ? '-p ' + machine.port + ' ' : ''}${machine.username}@${machine.host}`}
                  />
                  <div className="address-row">
                    <span>{t('SSH password')}</span>
                    <div>
                      <code>{password || '••••••••••••'}</code>
                      <button
                        className="icon-button"
                        title={
                          password
                            ? t('Hide password')
                            : t('Show your password for 15 seconds')
                        }
                        aria-label={
                          password ? t('Hide password') : t('Show password')
                        }
                        onClick={async () => {
                          if (password) {
                            setPassword('');
                            return;
                          }
                          try {
                            const r = await api<{ password: string }>(
                              `/hub/machines/${machine.id}/credentials`,
                              'POST',
                              { reveal: true },
                            );
                            setPassword(r.password);
                          } catch (e) {
                            setError((e as Error).message);
                          }
                        }}
                      >
                        {password ? <EyeOff size={15} /> : <Eye size={15} />}
                      </button>
                      {password && <CopyButton value={password} />}
                    </div>
                  </div>
                  <AddressRow
                    label={t('Server key')}
                    value={machine.fingerprint}
                  />
                </>
              )}
              {machine.transport === 'connector' && (
                <div className="address-row">
                  <span>{t('Computer access')}</span>
                  <button
                    className="text-button danger"
                    onClick={() => setRevoke(true)}
                  >
                    <Unplug size={13} />{t('Revoke the connection')}</button>
                </div>
              )}
            </section>
            <section className="detail-card">
              <div className="section-title">
                <h2>{t('Network and system')}</h2>
                <Network size={16} />
              </div>
              <AddressRow
                label={t('Platform')}
                value={machine.platform || 'Linux'}
              />
              <AddressRow
                label={t('User')}
                value={machine.username || t('The connector owner')}
              />
              <AddressRow
                label={t('Processor cores')}
                value={
                  machine.cpuCores ? `${machine.cpuCores} vCPU` : undefined
                }
              />
              <AddressRow
                label={t('RAM')}
                value={
                  machine.memoryTotalBytes
                    ? formatBytes(machine.memoryTotalBytes, locale)
                    : undefined
                }
              />
              <AddressRow
                label={t('Disk capacity')}
                value={
                  machine.diskTotalBytes
                    ? formatBytes(machine.diskTotalBytes, locale)
                    : undefined
                }
              />
              <AddressRow
                label={t('Monitored volume')}
                value={
                  machine.transport === 'local' ||
                  machine.transport === 'connector'
                    ? t('Home folder volume')
                    : t('Root volume /')
                }
              />
              <AddressRow
                label={t('Uptime')}
                value={
                  machine.uptime
                    ? t('{0} d {1} hr', Math.floor(machine.uptime / 86400), Math.floor((machine.uptime % 86400) / 3600))
                    : undefined
                }
              />
              <AddressRow
                label={t('Received')}
                value={
                  machine.networkRx == null
                    ? undefined
                    : formatBytes(machine.networkRx, locale)
                }
              />
              <AddressRow
                label={t('Sent')}
                value={
                  machine.networkTx == null
                    ? undefined
                    : formatBytes(machine.networkTx, locale)
                }
              />
              <p className="hub-note">{t('Network totals are measured since the machine booted.')}</p>
            </section>
          </div>
          {machine.transport === 'connector' && !machine.managedConnector && (
            <section className="detail-card">
              <h2>{t('Start connector automatically')}</h2>
              <p className="hub-note">{t('In the MayPlane directory on this machine, stop the manual connector (Ctrl+C) and enable auto-start for your user. The machine must remain on.')}</p>
              <div className="copy-code">
                <code>npm run connector -- --install-service</code>
                <CopyButton value="npm run connector -- --install-service" />
              </div>
              <p className="hub-note">{t('Shutdown:')}{' '}
                <code>npm run connector -- --uninstall-service</code>{t('Autostart is valid after the user logs in to the OS. Access revocation in the panel separately blocks the connection key.')}</p>
            </section>
          )}
          <div className="section-heading">
            <div>
              <h2>{t('Agents on this machine')}</h2>
              <p>{t('Installation, personal account and readiness to work.')}</p>
            </div>
            <span className="muted">{t('Panel account or machine profile')}</span>
          </div>
          <div className="agents-grid">
            {agentProviders.map((p) => (
              <ProviderPanel
                key={machine.id + p}
                machine={machine}
                provider={p}
                hub={hub}
                onAccounts={onAccounts}
                onAccountChanged={(id) =>
                  ws.action(`/hub/machines/${machine.id}/agents/${p}/account`, {
                    accountId: id,
                  })
                }
                onLoginTerminal={() => {
                  setConsoleCommand(`${agentPathSetup}\nopencode auth login`);
                  setConsoleServer(machine);
                }}
              />
            ))}
          </div>
          <div className="security-caption">
            <ShieldCheck size={16} />
            <p>{t('The SSH key is checked at each connection, the secrets in the panel are encrypted, the agents perform tasks with the machine\'s user rights.')}</p>
          </div>
        </>
      ) : (
        <>
          <div className="page-heading">
            <div>
              <h1>{t('Servers and computers')}<span className="heading-count">{ws.data.servers.length}</span>
              </h1>
            </div>
            {ws.data.servers.length > 0 && <div className="heading-actions">
              <button
                className="hub-button"
                onClick={onPair}
                disabled={!ws.connection}
              >
                <Monitor size={16} />{t('Connect a computer')}</button>
              <button
                className="hub-button primary"
                onClick={() => onAdd()}
                disabled={!ws.connection}
              >
                <Plus size={17} />{t('Add a server')}</button>
            </div>}
          </div>
          {machines.length > 0 && <div className="overview-strip">
            <div>
              <i className="live-dot" />
              <strong>{ws.data.servers.filter(available).length}</strong>
              <span>{t('online')}</span>
            </div>
            <div>
              <span className="offline-dot" />
              <strong>
                {ws.data.servers.filter((s) => !available(s)).length}
              </strong>
              <span>{t('offline')}</span>
            </div>
            {machines.length > 1 && (
              <button type="button" className="hub-button machine-order-toggle" aria-pressed={reordering}
                disabled={!ws.connection || !!ws.error || !!pendingOrder}
                onClick={() => { setOrderError(''); setReordering(!reordering); }}>
                {reordering ? <Check size={15} /> : <GripVertical size={15} />}
                {t(reordering ? 'Done' : 'Edit order')}
              </button>
            )}
            <div>
              <ShieldCheck size={15} />
              <span>{t('Encrypted connections')}</span>
            </div>
          </div>}
          {reordering && <p className="machine-order-hint">{t('Drag the handles to reorder machines. You can also use the arrow keys.')}</p>}
          <ErrorText error={orderError} />
          {ws.data.servers.length ? (
            <div className="machine-grid" data-reordering={reordering}>
              {cards.map((m, index) => (
                <div className="machine-card-shell" key={m.id} data-machine-order-id={m.id}
                  data-dragging={drag?.id === m.id} data-drop-target={drag?.over === m.id && drag.id !== m.id}>
                  <button
                    type="button"
                    className="machine-card"
                    disabled={reordering}
                    onClick={() => { setReordering(false); onSelect(m.id); }}
                  >
                    <div className="machine-card-top">
                      <div className="machine-icon">
                        {m.transport && m.transport !== 'ssh' ? (
                          <Monitor size={21} />
                        ) : (
                          <ServerIcon size={21} />
                        )}
                      </div>
                      <span
                        className={`state-badge ${available(m) ? 'online' : ''}`}
                      >
                        <i />
                        {available(m) ? t('Online') : t('Not online')}
                      </span>
                      {reordering ? <span className="machine-grip-space" /> : <ChevronRight size={17} />}
                    </div>
                    <h3>{m.name}</h3>
                    <p>
                      {m.transport === 'local'
                        ? t('Panel host')
                        : m.region || t('Your server')}
                      <span>·</span>
                      {m.transport === 'connector'
                        ? t('Connector')
                        : m.transport === 'local'
                          ? t('On the server panel')
                          : 'SSH'}
                    </p>
                    <code className="machine-host">
                      {m.ipv4 || m.host || t('Outgoing connection')}
                    </code>
                    {m.notes && <span className="machine-notes-preview">{m.notes}</span>}
                    <div className="mini-metrics">
                      {[
                        { label: 'CPU', value: m.cpu, kind: 'cpu' as const },
                        {
                          label: 'RAM',
                          value: m.memory,
                          kind: 'memory' as const,
                        },
                        { label: t('Disk'), value: m.disk, kind: 'disk' as const },
                      ].map((x) => (
                        <div key={x.label}>
                          <span>
                            {x.label}
                            <b>{pct(x.value)}</b>
                          </span>
                          <small className="mini-metric-capacity">
                            {resourceSummary(m, x.kind, locale)}
                          </small>
                          <div>
                            <i
                              style={{
                                width: `${Math.max(0, Math.min(100, x.value || 0))}%`,
                              }}
                            />
                          </div>
                        </div>
                      ))}
                    </div>
                    <footer>
                      {m.specs}
                      <ArrowUpRight size={14} />
                    </footer>
                  </button>
                  {reordering && (
                    <button type="button" className="icon-button machine-grip"
                      aria-disabled={!!pendingOrder} title={t('Reorder {0}', m.name)} aria-label={t('Reorder {0}', m.name)}
                      onPointerDown={(event) => {
                        if (event.button !== 0 || dragPointer.current !== null || pendingOrder) return;
                        event.currentTarget.setPointerCapture(event.pointerId);
                        dragPointer.current = event.pointerId;
                        setDrag({ id: m.id, over: m.id });
                      }}
                      onPointerMove={(event) => {
                        if (dragPointer.current !== event.pointerId) return;
                        const page = event.currentTarget.closest('.machines-page');
                        const bounds = page?.getBoundingClientRect();
                        if (page && bounds && event.clientY > bounds.bottom - 42) page.scrollBy(0, 14);
                        if (page && bounds && event.clientY < bounds.top + 42) page.scrollBy(0, -14);
                        const over = machineUnderPointer(event.clientX, event.clientY) || m.id;
                        setDrag((current) => current?.over === over ? current : { id: m.id, over });
                      }}
                      onPointerUp={(event) => {
                        if (dragPointer.current !== event.pointerId) return;
                        dragPointer.current = null;
                        setDrag(null);
                        const over = machineUnderPointer(event.clientX, event.clientY);
                        if (over) void moveMachine(m.id, over);
                      }}
                      onLostPointerCapture={(event) => {
                        if (dragPointer.current !== event.pointerId) return;
                        dragPointer.current = null;
                        setDrag(null);
                      }}
                      onKeyDown={(event) => {
                        if (!['ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown'].includes(event.key)) return;
                        event.preventDefault();
                        const step = event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1;
                        const over = cards[index + step];
                        if (over) void moveMachine(m.id, over.id);
                      }}><GripVertical size={18} /></button>
                  )}
                </div>
              ))}
            </div>
          ) : (
            <div className="empty-state">
              <div className="empty-icon">
                <ServerIcon size={29} />
              </div>
              <h2>{t('Connect your first machine')}</h2>
              <p>{t('SSH server or computer via a secure connector.')}<br />{t('Then add the project and start a dialogue with the agent.')}</p>
              <button
                className="hub-button primary"
                onClick={() => onAdd()}
                disabled={!ws.connection}
              >
                <Plus size={16} />{t('Add a server')}</button>
              <button
                className="text-button"
                onClick={onPair}
                disabled={!ws.connection}
              >{t('Connect a computer')}</button>
            </div>
          )}
        </>
      )}
      <ServerConsole
        server={consoleServer}
        ws={ws}
        initialCommand={consoleCommand}
        onClose={() => setConsoleServer(null)}
      />
      {machine && metadataId === machine.id && (
        <MachineMetadata key={machine.id} ws={ws} machine={machine} onClose={() => setMetadataId(null)} />
      )}
      {revoke && machine && (
        <Modal
          title={t('Revoke computer access?')}
          description={t('The {0} connector will disconnect and any running agent processes will stop. You\'ll need a new code to reconnect.', machine.name)}
          onClose={() => setRevoke(false)}
        >
          <div className="form-actions">
            <button className="hub-button" onClick={() => setRevoke(false)}>{t('Cancel')}</button>
            <button
              className="hub-button danger"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  await hub.mutate(`/machines/${machine.id}/revoke`);
                  setRevoke(false);
                } catch (e) {
                  setError((e as Error).message);
                } finally {
                  setBusy(false);
                }
              }}
            >{t('Withdraw access')}</button>
          </div>
        </Modal>
      )}
    </div>
  );
}
