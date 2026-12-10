'use client';
import { WorkspaceSelect } from './workspace-select';
import { OwnerSettings } from './panel-auth';
import { useEffect, useRef, useState } from 'react';
import {
  ArrowUpRight,
  Bell,
  Fingerprint,
  KeyRound,
  LockKeyhole,
  Plus,
  ShieldCheck,
  UsersRound,
} from 'lucide-react';
import { Tabs, TabsContent, TabsList, TabsTrigger } from './ui/tabs';
import type { Server as Machine } from '@/lib/domain';
import type { Hub, HubProject } from '@/lib/hub';
import type { Workspace } from '@/lib/use-workspace';
import { ErrorText, Field, Modal, Submit } from './hub-ui';
import { AccountsSettings } from './agent-accounts';
import { PathField } from './path-picker';
import { ReplySettings } from './reply-notifications';
import type { ReplyNotifications } from '@/hooks/use-reply-notifications';
import { ServerForm } from './machines-panel';
import { panelHostSshUser } from '@/lib/machine-connection.mjs';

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
      title="Добавить проект"
      description="Проект — это рабочая папка на одной из ваших машин. Все диалоги сохраняют её контекст."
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
        <Field label="Название проекта">
          <input
            required
            ref={nameInput}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Мой проект"
            maxLength={80}
          />
        </Field>
        <Field label="Машина">
          <WorkspaceSelect
            aria-label="Машина"
            required
            value={machineId}
            onValueChange={(choice) => {
              setMachineId(choice);
              setPath('');
            }}
            options={[
              { value: '', label: 'Выберите машину', disabled: true },
              ...machines.map((m) => ({
                value: m.id,
                label: `${m.name} · ${m.transport === 'local' ? 'Хост панели' : m.region || m.host}`,
              })),
            ]}
          />
        </Field>
        {!machines.length && (
          <button type="button" className="hub-button" onClick={onAddMachine}>
            <Plus size={15} />
            Сначала подключить машину
          </button>
        )}
        <PathField
          api={hub.api}
          machineId={machine?.id}
          machineName={machine?.name}
          platform={machine?.platform}
          label="Рабочая папка"
          hint="Выберите существующую папку на машине или введите её полный путь."
          value={path}
          onChange={setPath}
          required
        />
        <Field
          label="Git-репозиторий · необязательно"
          hint="Ссылка для быстрого перехода. Git использует доступы, настроенные на машине проекта."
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
          <button type="button" className="hub-button" onClick={onClose}>
            Отмена
          </button>
          <Submit busy={busy}>Добавить проект</Submit>
        </div>
      </form>
    </Modal>
  );
}
export type SettingsSection = 'accounts' | 'access' | 'security' | 'notifications';
const settingsSections = [
  {
    id: 'accounts',
    label: 'Аккаунты агентов',
    short: 'Аккаунты',
    icon: UsersRound,
  },
  { id: 'notifications', label: 'Уведомления', short: 'Уведомления', icon: Bell },
  { id: 'access', label: 'Доступ к панели', short: 'Доступ', icon: KeyRound },
  {
    id: 'security',
    label: 'Безопасность',
    short: 'Безопасность',
    icon: ShieldCheck,
  },
] as const;

const securityNotes = [
  {
    icon: LockKeyhole,
    title: 'Шифрование данных',
    text: 'Панель хранит SSH-пароли, ключи, токены аккаунтов и историю диалогов с шифрованием AES-256-GCM. Ключ шифрования хранится отдельно от базы.',
  },
  {
    icon: UsersRound,
    title: 'Аккаунты агентов',
    text: 'Codex получает доступ к аккаунту на время работы процесса. OpenCode использует отдельные профили. Для OAuth в OpenCode доступен один активный чат на аккаунт, а API-ключ поддерживает параллельные чаты.',
  },
  {
    icon: ShieldCheck,
    title: 'Разрешения в чате',
    text: 'Codex работает в песочнице проекта и запрашивает дополнительные права. OpenCode запрашивает доступ к инструментам и выполняет действия с правами пользователя машины.',
  },
  {
    icon: Fingerprint,
    title: 'Вход владельца',
    text: 'Вход в личную панель защищён логином и паролем. При установке для доступа через интернет настраиваются HTTPS и продление сертификата. Сервер разработки слушает 127.0.0.1.',
  },
];

export function SettingsPanel({
  ws,
  hub,
  notifications,
  section,
  onSection,
  onMachine,
}: {
  ws: Workspace;
  hub: Hub;
  notifications: ReplyNotifications;
  section: SettingsSection;
  onSection: (value: SettingsSection) => void;
  onMachine: (id: string) => void;
}) {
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
      setHostError('Подтверждение запуска не получено. Проверьте journalctl -u mayplane-service-user-change на сервере.');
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
            <h1>Настройки</h1>
            <TabsList
              className="settings-tab-list"
              aria-label="Раздел настроек"
            >
              {settingsSections.map(({ id, label, short, icon: Icon }) => (
                <TabsTrigger key={id} value={id} aria-label={label}>
                  <Icon size={16} aria-hidden="true" />
                  {short}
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
          <TabsContent value="security">
            {hub.data.host?.platform === 'linux' && (
              <section className="settings-section">
                <header className="settings-section-heading">
                  <h2>Доступ к хосту панели</h2>
                </header>
                <div className="settings-surface">
                  {serviceUser && (
                    <div className="settings-info-row">
                      <span className="settings-row-icon"><ShieldCheck size={19} /></span>
                      <div>
                        <h3>Служба MayPlane работает от {serviceUser}</h3>
                        <p>{serviceUser === 'root'
                          ? 'У панели и локальных агентов есть права администратора хоста.'
                          : 'Для переключения службы на root подключите root по SSH ниже.'}</p>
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
                            {switchingUser ? 'Перезапускаем MayPlane…' : `Запустить службу от ${nextServiceUser}`}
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
                          <h3>{machine?.name || `SSH под ${username}`}</h3>
                          <p>{username === 'root' ? 'Для чатов и команд с правами администратора.' : 'Для чатов и команд с правами пользователя mayplane.'}</p>
                          <div className="form-actions">
                            {machine && (
                              <button type="button" className="hub-button" onClick={() => onMachine(machine.id)}>
                                Открыть подключение
                              </button>
                            )}
                            <button
                              type="button"
                              className="hub-button"
                              disabled={!ws.connection}
                              onClick={() => setHostSshUser(username)}
                            >
                              {machine ? 'Настроить SSH' : `Подключить ${username}`}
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
                <h2>Защита рабочего пространства</h2>
              </header>
              <div className="settings-surface">
                {securityNotes.map(({ icon: Icon, title, text }) => (
                  <div className="settings-info-row" key={title}>
                    <span className="settings-row-icon">
                      <Icon size={19} />
                    </span>
                    <div>
                      <h3>{title}</h3>
                      <p>{text}</p>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          </TabsContent>
        </Tabs>
        <div className="settings-footer">
          <span>
            MayPlane <code>0.2.0</code>
          </span>
          <a
            href="https://github.com/develop-mdv/MayPlane"
            target="_blank"
            rel="noreferrer"
          >
            Репозиторий проекта <ArrowUpRight size={14} />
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
          title={`Запустить MayPlane от ${serviceUserDialog}?`}
          description={serviceUserDialog === 'root'
            ? 'Сама панель и агенты на «Хосте панели» получат права администратора. Служба перезапустится и будет использовать профиль root.'
            : 'MayPlane перезапустится и вернёт локальным агентам профиль пользователя mayplane.'}
          onClose={() => { if (!savingHost) setServiceUserDialog(null); }}
        >
          <div className="hub-form">
            <ErrorText error={hostError} />
            <div className="form-actions">
              <button type="button" className="hub-button" disabled={savingHost} onClick={() => setServiceUserDialog(null)}>Отмена</button>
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
              }}>Подтвердить</button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
