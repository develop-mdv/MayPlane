'use client';

import { LanguageSelect, useLanguage } from '@/components/language';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  ShieldCheck,
  UserRound,
  LogOut,
  LoaderCircle,
  ChevronDown,
  Eye,
  EyeOff,
  RefreshCw,
} from 'lucide-react';
import { panelCsrf, setPanelCsrf } from '@/lib/panel-session';
import { panelJson } from '@/lib/panel-request';
import { CopyButton, ErrorText, Field, Submit } from './hub-ui';

type OwnerSession = {
  authenticated: boolean;
  configured?: boolean;
  user?: { username: string };
  csrf?: string;
  expiresAt?: string;
  publicUrl?: string;
  secure?: boolean;
  origin?: string;
};
const OwnerContext = createContext<{
  session: OwnerSession;
  refresh: () => Promise<void>;
  logout: () => Promise<void>;
  change: (body: Record<string, string>) => Promise<void>;
} | null>(null);
export function usePanelAuth() {
  const value = useContext(OwnerContext);
  if (!value) throw new Error('Owner authentication is not mounted');
  return value;
}
async function authRequest<T = OwnerSession>(
  path: string,
  body?: Record<string, string>,
): Promise<T> {
  return panelJson<T>('/api/auth/' + path, {
    method: body ? 'POST' : 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: body
      ? { 'Content-Type': 'application/json', 'X-MayPlane-CSRF': panelCsrf() }
      : {},
    ...(body ? { body: JSON.stringify(body) } : {}),
  }, 20000);
}

export function PanelAuth({ children }: { children: ReactNode }) {
  const { t } = useLanguage();
  const [session, setSession] = useState<OwnerSession | null>(null),
    [error, setError] = useState(''),
    [username, setUsername] = useState(''),
    [password, setPassword] = useState(''),
    [showPassword, setShowPassword] = useState(false),
    [busy, setBusy] = useState(false);
  const generation = useRef(0);
  useEffect(() => {
    if (!session?.authenticated) document.title = t('MayPlane — Workspace');
  }, [session?.authenticated, t]);
  const invalidate = useCallback(() => {
    ++generation.current;
  }, []);
  const refresh = useCallback(async () => {
    const requestGeneration = ++generation.current;
    const value = await authRequest('session');
    if (requestGeneration !== generation.current) return;
    setPanelCsrf(value.csrf || '');
    setSession({ ...value, origin: window.location.origin });
    setError('');
  }, []);
  useEffect(() => {
    let active = true;
    let checking = false;
    let failures = 0;
    let timer: ReturnType<typeof setTimeout>;
    const check = () => {
      if (checking) return;
      checking = true;
      clearTimeout(timer);
      // Only the session GET is retried. Never repeat login or credential changes.
      const request = refresh();
      const expected = generation.current;
      void request
        .then(() => { failures = 0; })
        .catch((e: Error & { status?: number }) => {
          if (!active || expected !== generation.current) return;
          const denied = e.status && e.status >= 400 && e.status < 500 && ![408, 429].includes(e.status);
          failures = denied ? 0 : failures + 1;
          if (denied || failures > 1) setError(e.message);
        })
        .finally(() => {
          checking = false;
          if (active) timer = setTimeout(check, failures
            ? Math.min(15000, 1000 * 2 ** Math.min(failures - 1, 4))
            : 60000);
        });
    };
    timer = setTimeout(check, 0);
    window.addEventListener('mayplane:unauthorized', check);
    window.addEventListener('online', check);
    return () => {
      active = false;
      invalidate();
      clearTimeout(timer);
      window.removeEventListener('mayplane:unauthorized', check);
      window.removeEventListener('online', check);
      setPanelCsrf('');
    };
  }, [refresh, invalidate]);
  const logout = useCallback(async () => {
    ++generation.current;
    await authRequest('logout', {});
    ++generation.current;
    setPanelCsrf('');
    setSession({ authenticated: false, configured: true });
  }, []);
  const change = useCallback(
    async (body: Record<string, string>) => {
      ++generation.current;
      await authRequest('credentials', body);
      await refresh();
    },
    [refresh],
  );
  return (
    <OwnerContext.Provider
      value={{
        session: session || { authenticated: false },
        refresh,
        logout,
        change,
      }}
    >
      {session?.authenticated ? (
        children
      ) : (
        <main className="owner-auth-page">
          <div className="owner-auth-card">
            <div className="owner-auth-brand">
              <span className="workspace-brand-mark" aria-hidden="true" />
              <strong>
                MayPlane<span>.</span>
              </strong>
            </div>
            <h1>
              {session?.configured === false
                ? t('Set up the owner account')
                : t('Sign in to MayPlane')}
            </h1>
            {session?.configured && (
              <p>{t('Enter your owner username and password.')}</p>
            )}
            {!session && !error ? (
              <div className="owner-auth-loading">
                <LoaderCircle size={18} className="spin" />{' ' + t('Checking connection…')}</div>
            ) : session?.configured === false ? (
              <div className="owner-setup-help">
                {t('On the panel host, run')}{' '}
                <code>npm run runner:setup</code>.{' '}
                {t('Setup creates the owner account and prints the initial password.')}
              </div>
            ) : session ? (
              <form
                className="hub-form"
                onSubmit={async (e) => {
                  e.preventDefault();
                  setBusy(true);
                  setError('');
                  try {
                    await authRequest('login', { username, password });
                    setPassword('');
                    setShowPassword(false);
                    await refresh();
                  } catch (e) {
                    setError((e as Error).message);
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                <Field label={t('Username')}>
                  <input
                    name="username"
                    autoComplete="username"
                    autoCapitalize="none"
                    spellCheck={false}
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    required
                    maxLength={64}
                    disabled={busy}
                  />
                </Field>
                <div className="hub-field">
                  <label htmlFor="owner-password">{t('Password')}</label>
                  <div className="password-input">
                    <input
                      id="owner-password"
                      name="password"
                      type={showPassword ? 'text' : 'password'}
                      autoComplete="current-password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      required
                      maxLength={1024}
                      disabled={busy}
                    />
                    <button
                      type="button"
                      aria-label={
                        showPassword ? t('Hide password') : t('Show password')
                      }
                      onClick={() => setShowPassword(!showPassword)}
                    >
                      {showPassword ? <EyeOff size={17} /> : <Eye size={17} />}
                    </button>
                  </div>
                </div>
                <ErrorText error={error} />
                <Submit busy={busy}>{t('Sign in')}</Submit>
              </form>
            ) : (
              <ErrorText error={error} />
            )}
            {((!session && error) || session?.configured === false) && (
              <button
                className="hub-button"
                type="button"
                onClick={() =>
                  void refresh().catch((e: Error) => setError(e.message))
                }
              >
                <RefreshCw size={14} />{' ' + t('Check connection')}</button>
            )}
            <LanguageSelect />
            <details className="access-help">
              <summary>{t('How do I recover access?') + ' '}<ChevronDown size={16} />
              </summary>
              <p>
                {t('Initial login details are printed during setup. To reset access, run')}{' '}
                <code>npm run auth:reset</code> {t('on the panel host.')}
              </p>
            </details>
          </div>
        </main>
      )}
    </OwnerContext.Provider>
  );
}

export function OwnerSettings() {
  const { t, locale } = useLanguage();
  const auth = usePanelAuth();
  const [username, setUsername] = useState(auth.session.user?.username || ''),
    [currentPassword, setCurrent] = useState(''),
    [newPassword, setNew] = useState(''),
    [confirmation, setConfirmation] = useState(''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [notice, setNotice] = useState('');
  const [certificate, setCertificate] = useState<{
    enabled: boolean;
    managed: boolean;
    state: string;
    expiresAt?: string;
    issuer?: string;
  } | null>(null);
  useEffect(() => {
    let active = true;
    const check = () =>
      void authRequest<NonNullable<typeof certificate>>('deployment')
        .then((value) => {
          if (active) setCertificate(value);
        })
        .catch(() => {
          if (active)
            setCertificate({
              enabled: true,
              managed: false,
              state: 'unavailable',
            });
        });
    const initial = setTimeout(check, 0),
      timer = setInterval(check, 60000);
    return () => {
      active = false;
      clearTimeout(initial);
      clearInterval(timer);
    };
  }, []);
  const address = auth.session.publicUrl || auth.session.origin || '';
  return (
    <section className="settings-section owner-settings">
      <header className="settings-section-heading">
        <h2>{t('Owner access')}</h2>
      </header>
      <div className="settings-surface">
        <div className="settings-owner-row">
          <span className="settings-row-icon">
            <UserRound size={19} />
          </span>
          <div>
            <h3>{auth.session.user?.username}</h3>
            <p>
              {auth.session.secure
                ? t('Secure HTTPS connection')
                : t('HTTP connection')}
            </p>
          </div>
          <button
            type="button"
            className="hub-button"
            disabled={busy}
            onClick={() =>
              void auth.logout().catch((e: Error) => setError(e.message))
            }
          >
            <LogOut size={14} />{' ' + t('Sign out')}</button>
        </div>
        <div className="settings-address">
          <strong>{t('Panel URL')}</strong>
          <div>
            <code>{address}</code>
            {address && (
              <CopyButton value={address} label={t('Copy the panel address')} />
            )}
          </div>
        </div>
        <div className="settings-info-row connection-info">
          <span className="settings-row-icon">
            <ShieldCheck size={18} />
          </span>
          <output className="settings-certificate">
            <strong>
              {!certificate
                ? t('Checking the certificate…')
                : !certificate.enabled
                  ? t('No public HTTPS address is given')
                  : certificate.state === 'valid'
                    ? t('HTTPS Certificate is valid')
                    : certificate.state === 'expiring'
                      ? t('The certificate expires soon')
                      : t('I was unable to verify the HTTPS certificate')}
            </strong>
            {certificate?.expiresAt && (
              <span>{t('Acts until')}{' '}
                {new Date(certificate.expiresAt).toLocaleString(locale)}
                {certificate.issuer ? ` · ${certificate.issuer}` : ''}
              </span>
            )}
            <small>
              {certificate?.managed
                ? t('Caddy automatically receives and renews the certificate, and the panel checks it every minute while the settings are open.')
                : certificate?.enabled
                  ? t('The certificate is managed by your HTTPS proxy. Check its setup and availability.')
                  : certificate
                    ? t('Certificate verification is enabled when configuring the public HTTPS address of the panel.')
                    : ''}
            </small>
          </output>
        </div>
      </div>
      <details className="access-help settings-credentials">
        <summary>{t('Change the username or password') + ' '}<ChevronDown size={16} />
        </summary>
        <form
          className="hub-form"
          onSubmit={async (e) => {
            e.preventDefault();
            setError('');
            setNotice('');
            if (newPassword !== confirmation) {
              setError(t('The new passwords don\'t match.'));
              return;
            }
            setBusy(true);
            try {
              await auth.change({ username, currentPassword, newPassword });
              setCurrent('');
              setNew('');
              setConfirmation('');
              setNotice(t('Entry data updated. Other sessions completed.'));
            } catch (e) {
              setError((e as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          <Field label={t('Owner\'s login')}>
            <input
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              required
              minLength={3}
              maxLength={64}
              autoComplete="username"
              disabled={busy}
            />
          </Field>
          <Field label={t('Current password')}>
            <input
              type="password"
              value={currentPassword}
              onChange={(e) => setCurrent(e.target.value)}
              autoComplete="current-password"
              required
              disabled={busy}
            />
          </Field>
          <Field
            label={t('New password')}
            hint={t('At least 15 characters. Leave blank to change only the login.')}
          >
            <input
              type="password"
              value={newPassword}
              onChange={(e) => setNew(e.target.value)}
              minLength={15}
              maxLength={1024}
              autoComplete="new-password"
              disabled={busy}
            />
          </Field>
          <Field label={t('Confirm the new password')}>
            <input
              type="password"
              value={confirmation}
              onChange={(e) => setConfirmation(e.target.value)}
              autoComplete="new-password"
              disabled={busy}
              required={!!newPassword}
            />
          </Field>
          <p className="hub-note">{t('The change requires the current password and completes the remaining inputs, as well as open SSH consoles. Chats and data are saved. The normal session is valid for up to 12 hours.')}</p>
          <Submit
            busy={busy}
            disabled={
              !currentPassword ||
              (!newPassword && username === auth.session.user?.username)
            }
          >{t('Save login details')}</Submit>
        </form>
      </details>
      <ErrorText error={error} />
      {notice && <output className="owner-settings-notice">{notice}</output>}
    </section>
  );
}
