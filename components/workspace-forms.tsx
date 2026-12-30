'use client';

import { LanguageSelect, useLanguage } from '@/components/language';
import { version as panelVersion } from '@/package.json';
import { WorkspaceSelect } from './workspace-select';
import { OwnerSettings } from './panel-auth';
import { lazy, useEffect, useRef, useState } from 'react';
import {
  ArrowUpRight,
  Bell,
  Fingerprint,
  KeyRound,
  Languages,
  LockKeyhole,
  Plug,
  Plus,
  ShieldCheck,
  UsersRound,
} from 'lucide-react';
import { Tabs, TabsContent, TabsList, TabsTrigger } from './ui/tabs';
import type { Server as Machine } from '@/lib/domain';
import type { Hub, HubProject } from '@/lib/hub';
import type { Workspace } from '@/lib/use-workspace';
import { ErrorText, Field, Modal, Submit } from './hub-ui';
import { PathField } from './path-picker';
import { ReplySettings } from './reply-notifications';
import type { ReplyNotifications } from '@/hooks/use-reply-notifications';
import { panelHostSshUser } from '@/lib/machine-connection.mjs';

const AccountsSettings = lazy(() => import('./agent-accounts').then(m => ({ default: m.AccountsSettings })));

const McpSettings = lazy(() => import('./mcp-settings').then(m => ({ default: m.McpSettings })));

const ServerForm = lazy(() => import('./machines-panel').then(m => ({ default: m.ServerForm })));

export function NewProject({
  hub,
  machines,
  onClose,
  onSaved,
  onAddMachine,
}: {
  hub: Hub;
  machines: Machine[];
  onClose: () => void;
  onSaved: (p: HubProject) => void;
  onAddMachine: () => void;
}) {
  const { t } = useLanguage();
  const [name, setName] = useState(''),
    [machineId, setMachineId] = useState(machines[0]?.id || ''),
    [path, setPath] = useState(''),
    [repo, setRepo] = useState(''),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const nameInput = useRef<HTMLInputElement>(null);
  const machine = machines.find((m) => m.id === machineId);
  return (
    <Modal
      title={t('Add project')}
      description={t('A project is a work folder on one of your machines, and all the dialogues keep the context of that folder.')}
      onClose={onClose}
      initialFocus={nameInput}
    >
      <form
        className="hub-form"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError('');
          try {
            const p = await hub.mutate<HubProject>('/projects', {
              name,
              machineId,
              path,
              repo,
            });
            onSaved(p);
          } catch (e) {
            setError((e as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <Field label={t('Project name')}>
          <input
            required
            ref={nameInput}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t('My project')}
            maxLength={80}
          />
        </Field>
        <Field label={t('Machine')}>
          <WorkspaceSelect
            aria-label={t('Machine')}
            required
            value={machineId}
            onValueChange={(choice) => {
              setMachineId(choice);
              setPath('');
            }}
            options={[
              { value: '', label: t('Select a machine'), disabled: true },
              ...machines.map((m) => ({
                value: m.id,
                label: `${m.name} · ${m.transport === 'local' ? t('Panel host') : m.region || m.host}`,
              })),
            ]}
          />
        </Field>
        {!machines.length && (
          <button type="button" className="hub-button" onClick={onAddMachine}>
            <Plus size={15} />{t('Connect a machine first')}</button>
        )}
        <PathField
          api={hub.api}
          machineId={machine?.id}
          machineName={machine?.name}
          platform={machine?.platform}
          label={t('Working directory')}
          hint={t('Select an existing folder on the machine or enter its full path.')}
          value={path}
          onChange={setPath}
          required
        />
        <Field
          label={t('Git repository · not necessarily')}
          hint={t('Link for quick transition. Git uses accesses configured on the project machine.')}
        >
          <input
            type="url"
            value={repo}
            onChange={(e) => setRepo(e.target.value)}
            placeholder="https://github.com/owner/project"
          />
        </Field>
        <ErrorText error={error} />
        <div className="form-actions">
          <button type="button" className="hub-button" onClick={onClose}>{t('Cancel')}</button>
          <Submit busy={busy}>{t('Add project')}</Submit>
        </div>
      </form>
    </Modal>
  );
}
export type SettingsSection = 'accounts' | 'access' | 'security' | 'notifications' | 'language' | 'mcp';
const settingsSections = [
  {
    id: 'accounts',
    label: 'Agent accounts',
    short: 'Accounts',
    icon: UsersRound,
  },
  { id: 'notifications', label: 'Notifications', short: 'Notifications', icon: Bell },
  { id: 'mcp', label: 'MCP', short: 'MCP', icon: Plug },
  { id: 'language', label: 'Language', short: 'Language', icon: Languages },
  { id: 'access', label: 'Panel access', short: 'Access', icon: KeyRound },
  {
    id: 'security',
    label: 'Security',
    short: 'Security',
    icon: ShieldCheck,
  },
] as const;

const securityNotes = [
  {
    icon: LockKeyhole,
    title: 'Data encryption',
    text: 'MayPlane encrypts SSH passwords, keys, account tokens, and chat history with AES-256-GCM. It stores the encryption key separately from the database.',
  },
  {
    icon: UsersRound,
    title: 'Agent accounts',
    text: 'Codex accesses the account while its process runs. OpenCode uses separate profiles. Each OpenCode OAuth account supports one active chat. API keys support concurrent chats.',
  },
  {
    icon: ShieldCheck,
    title: 'Chat permissions',
    text: 'Codex uses a project sandbox and requests additional permissions. OpenCode asks for tool access and runs with the machine user’s permissions.',
  },
  {
    icon: Fingerprint,
    title: 'Owner sign-in',
    text: 'The owner signs in with a username and password. The installer configures HTTPS and certificate renewal when you choose Internet access. The development server listens on 127.0.0.1.',
  },
];

export function SettingsPanel({
  ws,
  hub,
  notifications,
  authorizeId,
  onApprovals,
  section,
  onSection,
  onMachine,
}: {
  ws: Workspace;
  hub: Hub;
  notifications: ReplyNotifications;
  authorizeId: string;
  onApprovals: () => void;
  section: SettingsSection;
  onSection: (value: SettingsSection) => void;
  onMachine: (id: string) => void;
}) {
  const { t } = useLanguage();
  const [hostSshUser, setHostSshUser] = useState<'root' | 'mayplane' | null>(null);
  const [savingHost, setSavingHost] = useState(false);
  const [hostError, setHostError] = useState('');
  const [serviceUserDialog, setServiceUserDialog] = useState<'root' | 'mayplane' | null>(null);
  const [requestedUser, setRequestedUser] = useState<'root' | 'mayplane' | null>(null);
  const serviceUser = hub.data.host?.serviceUser;
  const nextServiceUser = serviceUser === 'root' ? 'mayplane' : 'root';
  const switchingUser = Boolean(requestedUser && requestedUser !== serviceUser);
  const hostConnections = {
    root: ws.data.servers.find((machine) => panelHostSshUser(machine) === 'root'),
    mayplane: ws.data.servers.find((machine) => panelHostSshUser(machine) === 'mayplane'),
  };
  useEffect(() => {
    if (!switchingUser) return;
    const timer = setTimeout(() => {
      setRequestedUser(null);
      setHostError('MayPlane could not confirm the restart. Check journalctl -u mayplane-service-user-change on the server.');
    }, 90000);
    return () => clearTimeout(timer);
  }, [switchingUser]);
  return (
    <div className="hub-page settings-page">
      <div className="settings-inner">
        <Tabs
          value={section}
          onValueChange={(value) => onSection(value as SettingsSection)}
          className="settings-tabs"
        >
          <header className="settings-heading">
            <h1>{t('Settings')}</h1>
            <TabsList
              className="settings-tab-list"
              aria-label={t('Settings section')}
            >
              {settingsSections.map(({ id, label, short, icon: Icon }) => (
                <TabsTrigger key={id} value={id} aria-label={t(label)}>
                  <Icon size={16} aria-hidden="true" />
                  {t(short)}
                </TabsTrigger>
              ))}
            </TabsList>
          </header>
          <TabsContent value="accounts">
            <AccountsSettings hub={hub} ws={ws} />
          </TabsContent>
          <TabsContent value="access">
            <OwnerSettings />
          </TabsContent>
          <TabsContent value="notifications">
            <ReplySettings notifications={notifications} />
          </TabsContent>
          <TabsContent value="mcp">
            {section === 'mcp' && (
              <McpSettings key={authorizeId} hub={hub} machines={ws.data.servers}
                authorizeId={authorizeId} onApprovals={onApprovals}
                onDismiss={() => onSection('mcp')} />
            )}
          </TabsContent>
          <TabsContent value="language">
            <section className="settings-section">
              <header className="settings-section-heading">
                <h2>{t('Language')}</h2>
                <p>{t('Choose the language for this browser.')}</p>
              </header>
              <div className="settings-surface language-settings">
                <LanguageSelect />
              </div>
            </section>
          </TabsContent>
          <TabsContent value="security">
            {hub.data.host?.platform === 'linux' && (
              <section className="settings-section">
                <header className="settings-section-heading">
                  <h2>{t('Access to the panel host')}</h2>
                </header>
                <div className="settings-surface">
                  {serviceUser && (
                    <div className="settings-info-row">
                      <span className="settings-row-icon"><ShieldCheck size={19} /></span>
                      <div>
                        <h3>{t('MayPlane runs as') + ' '}{serviceUser}</h3>
                        <p>{serviceUser === 'root'
                          ? t('The panel and local agents have host administrator rights.')
                          : t('To switch the service to root, connect root to SSH below.')}</p>
                        <div className="form-actions">
                          <button
                            type="button"
                            className="hub-button"
                            disabled={!ws.connection || switchingUser || (nextServiceUser === 'root' && !hostConnections.root)}
                            onClick={() => {
                              setHostError('');
                              setServiceUserDialog(nextServiceUser);
                            }}
                          >
                            {switchingUser ? t('Relaunching MayPlane…') : t('Run service as {0}', nextServiceUser)}
                          </button>
                        </div>
                        {!serviceUserDialog && <ErrorText error={hostError} />}
                      </div>
                    </div>
                  )}
                  {(['root', 'mayplane'] as const).map((username) => {
                    const machine = hostConnections[username];
                    return (
                      <div className="settings-info-row" key={username}>
                        <span className="settings-row-icon"><KeyRound size={19} /></span>
                        <div>
                          <h3>{machine?.name || t('SSH as {0}', username)}</h3>
                          <p>{username === 'root' ? t('For chat rooms and teams with administrator rights.') : t('For chat rooms and commands with mayplane user rights.')}</p>
                          <div className="form-actions">
                            {machine && (
                              <button type="button" className="hub-button" onClick={() => onMachine(machine.id)}>{t('Open the connection')}</button>
                            )}
                            <button
                              type="button"
                              className="hub-button"
                              disabled={!ws.connection}
                              onClick={() => setHostSshUser(username)}
                            >
                              {machine ? t('Set up SSH') : t('Connect {0}', username)}
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}
            <section className="settings-section">
              <header className="settings-section-heading">
                <h2>{t('Workspace protection')}</h2>
              </header>
              <div className="settings-surface">
                {securityNotes.map(({ icon: Icon, title, text }) => (
                  <div className="settings-info-row" key={title}>
                    <span className="settings-row-icon">
                      <Icon size={19} />
                    </span>
                    <div>
                      <h3>{t(title)}</h3>
                      <p>{t(text)}</p>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          </TabsContent>
        </Tabs>
        <div className="settings-footer">
          <span>
            MayPlane <code>{panelVersion}</code>
          </span>
          <a
            href="https://github.com/develop-mdv/MayPlane"
            target="_blank"
            rel="noreferrer"
          >{t('Project repository') + ' '}<ArrowUpRight size={14} />
          </a>
        </div>
      </div>
      {hostSshUser && (
        <ServerForm
          ws={ws}
          existing={hostConnections[hostSshUser]}
          hostSshUser={hostSshUser}
          onClose={() => setHostSshUser(null)}
          onSaved={() => {
            setHostSshUser(null);
            void hub.refresh();
          }}
        />
      )}
      {serviceUserDialog && (
        <Modal
          title={t('Run MayPlane as {0}?', serviceUserDialog)}
          description={serviceUserDialog === 'root'
            ? t('The panel and local agents will gain administrator permissions on the host. MayPlane will restart and use the root profile.')
            : t('MayPlane will restart and return the mayplane user profile to local agents.')}
          onClose={() => { if (!savingHost) setServiceUserDialog(null); }}
        >
          <div className="hub-form">
            <ErrorText error={hostError} />
            <div className="form-actions">
              <button type="button" className="hub-button" disabled={savingHost} onClick={() => setServiceUserDialog(null)}>{t('Cancel')}</button>
              <button type="button" className="hub-button primary" disabled={savingHost} onClick={async () => {
                setSavingHost(true);
                setHostError('');
                try {
                  await hub.api('/hub/host/service-user', 'POST', {
                    user: serviceUserDialog,
                    machineId: hostConnections.root?.id,
                    confirm: true,
                  });
                  setRequestedUser(serviceUserDialog);
                  setServiceUserDialog(null);
                } catch (error) {
                  setHostError((error as Error).message);
                } finally {
                  setSavingHost(false);
                }
              }}>{t('Confirm')}</button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
