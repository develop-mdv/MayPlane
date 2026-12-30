'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { formatBytes } from '@/lib/machine-metrics.mjs';
import { useWorkspace } from '@/lib/use-workspace';
import { serviceStatusLabels, type HubService } from '@/lib/hub';
import { useLanguage } from './language';
import { ErrorText } from './hub-ui';
import { ServiceDashboard } from './service-customization';

export function ServicePageView({ id }: { id: string }) {
  const { t, locale } = useLanguage();
  const { api, connection, error: connectionError } = useWorkspace(null);
  const [service, setService] = useState<HubService>();
  const [error, setError] = useState('');
  useEffect(() => {
    if (!connection) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const path = '/hub/services/' + encodeURIComponent(id);
    async function load() {
      try {
        const next = await api<HubService>(path);
        if (!active) return;
        setService(next);
        if (next.page?.type === 'ssh') {
          const launch = await api<{ url: string; token: string }>(
            path + '/page-open',
            'POST',
            {},
          );
          if (!active) return;
          const form = document.createElement('form');
          form.method = 'POST';
          form.action = launch.url;
          form.hidden = true;
          const ticket = document.createElement('input');
          ticket.type = 'hidden';
          ticket.name = 'ticket';
          ticket.value = launch.token;
          form.append(ticket);
          document.body.append(form);
          form.submit();
        } else if (next.page?.type === 'panel') {
          timer = setTimeout(() => void load(), 10000);
        } else {
          setError(t('The service page is unavailable.'));
        }
      } catch (reason) {
        if (active) setError((reason as Error).message);
      }
    }
    void load();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [api, connection, id, t]);

  const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
  const metrics = [
    {
      label: 'CPU',
      value:
        service?.cpuCores != null
          ? number.format(service.cpuCores) + ' vCPU'
          : null,
    },
    {
      label: t('Memory'),
      value:
        service?.memoryBytes != null
          ? formatBytes(service.memoryBytes, locale)
          : null,
    },
    {
      label: t('Restarts'),
      value: service?.restarts != null ? number.format(service.restarts) : null,
    },
  ].filter(({ value }) => value !== null);

  return (
    <main className="hub-page services-page">
      <Link className="back-link" href="/">
        {t('Back to MayPlane')}
      </Link>
      <ErrorText error={error || connectionError} />
      {service?.page?.type === 'panel' ? (
        <>
          <div className="page-heading service-detail-heading">
            <div>
              <div className="title-with-status">
                <h1>{service.name}</h1>
                <span>{t(serviceStatusLabels[service.status])}</span>
              </div>
              {service.description && <p>{service.description}</p>}
            </div>
            <div className="heading-actions">
              {service.url && (
                <a
                  className="hub-button"
                  href={service.url}
                  target="_blank"
                  rel="noreferrer"
                >
                  {t('Application')}
                </a>
              )}
              {service.repo && (
                <a
                  className="hub-button"
                  href={service.repo}
                  target="_blank"
                  rel="noreferrer"
                >
                  {t('Repository')}
                </a>
              )}
            </div>
          </div>
          {service.environment && (
            <p>
              {t('Environment')} · {service.environment}
            </p>
          )}
          {!!metrics.length && (
            <section className="detail-card service-detail-card">
              <dl className="service-metrics">
                {metrics.map(({ label, value }) => (
                  <div key={label}>
                    <dt>{label}</dt>
                    <dd>{value}</dd>
                  </div>
                ))}
              </dl>
            </section>
          )}
          {service.customization && (
            <section className="detail-card service-detail-card">
              <ServiceDashboard
                configuration={service.customization}
                subject={service}
                values={service.customMetricValues}
              />
              {service.customMetricError && (
                <p className="hub-note">{service.customMetricError}</p>
              )}
            </section>
          )}
          {service.notes && (
            <section className="detail-card service-detail-card">
              <h2>{t('Notes')}</h2>
              <div className="service-notes">
                <p>{service.notes}</p>
              </div>
            </section>
          )}
        </>
      ) : (
        !(error || connectionError) && (
          <output>{t('Opening service page…')}</output>
        )
      )}
    </main>
  );
}
