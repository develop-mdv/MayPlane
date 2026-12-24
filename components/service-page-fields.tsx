'use client';

import { useState } from 'react';
import { useLanguage } from './language';
import { ErrorText, Field } from './hub-ui';
import { WorkspaceSelect } from './workspace-select';
import { isSshMachine } from '@/lib/machine-connection.mjs';
import type { Server } from '@/lib/domain';
import type { Hub, HubService, ServicePage } from '@/lib/hub';

const pageTypes = {
  panel: 'MayPlane page',
  external: 'External link',
  ssh: 'Private page over SSH',
};

export function ServicePageSummary({ page }: { page: ServicePage | null }) {
  const { t } = useLanguage();
  if (!page) return <span>{t('Remove page')}</span>;
  return (
    <span>
      {page.label || t('Open page')} · {t(pageTypes[page.type])}
      {page.type === 'external' && (
        <>
          {' '}
          · <code>{page.url}</code>
        </>
      )}
      {page.type === 'ssh' && (
        <>
          {' '}
          · <code>{'127.0.0.1:' + page.port + page.path}</code>
        </>
      )}
    </span>
  );
}

export function ServicePageFields({
  page,
  onChange,
  machine,
  service,
  api,
}: {
  page: ServicePage | null;
  onChange: (page: ServicePage | null) => void;
  machine?: Server;
  service?: HubService;
  api: Hub['api'];
}) {
  const { t } = useLanguage();
  const [check, setCheck] = useState<{
    page: ServicePage;
    message: string;
    error?: boolean;
  }>();
  const [busy, setBusy] = useState(false);
  const savedPage = service?.page;
  const canCheck =
    service &&
    machine?.id === service.machineId &&
    page?.type === 'ssh' &&
    savedPage?.type === 'ssh' &&
    page.port === savedPage.port &&
    page.path === savedPage.path;
  async function verify() {
    if (!canCheck) return;
    setBusy(true);
    setCheck(undefined);
    try {
      const result = await api<{ status: number; available: boolean }>(
        '/hub/services/' + service.id + '/page-check',
        'POST',
        {},
      );
      setCheck({
        page,
        message:
          t('Application returned HTTP {0}.', result.status) +
          (result.available
            ? ''
            : ' ' + t('Configure the HTTPS domain for private pages.')),
      });
    } catch (reason) {
      setCheck({ page, message: (reason as Error).message, error: true });
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Field label={t('Service page')}>
        <WorkspaceSelect
          aria-label={t('Service page')}
          value={page?.type ?? ''}
          onValueChange={(type) => {
            const label = page?.label ?? '';
            if (type === 'ssh')
              onChange({ type, label, port: 8080, path: '/' });
            else if (type === 'external') onChange({ type, label, url: '' });
            else if (type === 'panel') onChange({ type, label });
            else onChange(null);
          }}
          options={[
            { value: '', label: t('No page') },
            { value: 'panel', label: t(pageTypes.panel) },
            { value: 'external', label: t(pageTypes.external) },
            ...(isSshMachine(machine)
              ? [{ value: 'ssh', label: t(pageTypes.ssh) }]
              : []),
          ]}
        />
      </Field>
      {page && (
        <Field label={t('Button label')}>
          <input
            maxLength={60}
            placeholder={t('Open page')}
            value={page.label}
            onChange={(event) =>
              onChange({ ...page, label: event.target.value })
            }
          />
        </Field>
      )}
      {page?.type === 'external' && (
        <Field label={t('Page URL')}>
          <input
            required
            type="url"
            maxLength={1000}
            value={page.url}
            onChange={(event) => onChange({ ...page, url: event.target.value })}
          />
        </Field>
      )}
      {page?.type === 'ssh' && (
        <>
          <div className="form-grid">
            <Field label={t('Loopback port')}>
              <input
                required
                type="number"
                min={1}
                max={65535}
                value={page.port || ''}
                onChange={(event) =>
                  onChange({ ...page, port: Number(event.target.value) })
                }
              />
            </Field>
            <Field label={t('Initial path')}>
              <input
                required
                maxLength={1000}
                placeholder="/admin/"
                value={page.path}
                onChange={(event) =>
                  onChange({ ...page, path: event.target.value })
                }
              />
            </Field>
          </div>
          <button
            className="hub-button"
            type="button"
            disabled={busy || !canCheck}
            onClick={() => void verify()}
          >
            {t(busy ? 'Checking connection…' : 'Check connection')}
          </button>
          {!canCheck && (
            <p className="hub-note">
              {t('Save the page settings to check the connection.')}
            </p>
          )}
          {check?.page === page &&
            (check.error ? (
              <ErrorText error={check.message} />
            ) : (
              <output className="hub-note">{check.message}</output>
            ))}
        </>
      )}
    </>
  );
}
