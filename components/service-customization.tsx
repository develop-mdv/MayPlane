'use client';

import { ServicePageSummary } from './service-page-fields';

import { ServiceInputFieldPreview } from './service-input-fields';

import { serviceSourceLabel } from './service-form';
import { useLanguage } from '@/components/language';

import { useState } from 'react';
import { ArrowUpRight, Check, LoaderCircle, MessageSquare, Settings2 } from 'lucide-react';
import type {
  Hub,
  ServiceCardDetails,
  ServiceCardField,
  ServiceCardMetric,
  ServiceCardSection,
  ServiceCustomization,
  ServiceCustomizationDraft,
} from '@/lib/hub';
import {
  allServiceMetrics,
  hasServiceCustomizationChanges,
  serviceCardDetailKeys,
  serviceFieldLink,
  serviceMetricKey,
  serviceMetricText as metricText,
  serviceMetricTone,
} from '@/lib/service-customization.mjs';
import { CopyButton, ErrorText } from './hub-ui';
import { ServiceDesign, type ServiceDesignSubject } from './service-design';

function ServiceFieldValue({ field }: { field: ServiceCardField }) {
  const { t } = useLanguage();
  const link = serviceFieldLink(field);
  if (link) {
    return (
      <a
        className="service-widget-link"
        href={link.url}
        target="_blank"
        rel="noopener noreferrer"
      >
        {link.label} <ArrowUpRight size={12} aria-hidden />
      </a>
    );
  }
  if (field.type === 'badge')
    return (
      <span className="service-widget-badge" data-tone={field.tone}>
        {field.value}
      </span>
    );
  if (field.type === 'code') {
    return (
      <span className="service-widget-code">
        <code>{field.value}</code>
        <CopyButton
          value={field.value}
          label={(t('Copy ·') + ' ') + field.label}
        />
      </span>
    );
  }
  return (
    <span className={field.type === 'note' ? 'service-widget-note' : undefined}>
      {field.value}
    </span>
  );
}

function ServiceMetricValue({
  metric,
  value,
  source,
  preview,
}: {
  metric: ServiceCardMetric;
  value?: number;
  source: string;
  preview: boolean;
}) {
  const { t, locale } = useLanguage();
  const { path, unit, warningAt, criticalAt, alertWhen } = metric;
  const direction = alertWhen === 'below' ? '≤' : '≥';
  const thresholds = [
    warningAt === undefined
      ? ''
      : (t('Attention') + ' ') + direction + ' ' + metricText(warningAt, unit, locale),
    criticalAt === undefined
      ? ''
      : (t('Critically') + ' ') + direction + ' ' + metricText(criticalAt, unit, locale),
  ]
    .filter(Boolean)
    .join(' · ');
  if (preview) {
    return (
      <>
        <code>{path}</code>
        {unit && ' · ' + unit}
        <small>
          {metric.source === 'runtime' ? t('Performance environment metric') : source}
        </small>
        {thresholds && <small>{thresholds}</small>}
      </>
    );
  }
  if (value === undefined || !Number.isFinite(value)) return t('No data');
  const tone = serviceMetricTone(metric, value);
  return (
    <span className="service-widget-measure" title={thresholds || undefined}>
      {metricText(value, unit, locale)}
      {(tone === 'danger' || tone === 'warning') && (
        <span className="service-widget-badge" data-tone={tone}>
          {tone === 'danger' ? t('Critically') : t('Attention')}
        </span>
      )}
    </span>
  );
}

function StandardDashboard({
  configuration,
  values,
  preview = false,
}: {
  configuration: ServiceCustomization;
  values?: Record<string, number>;
  preview?: boolean;
}) {
  const { fields, metrics, sections = [], metricsUrl } = configuration;
  const groups: (ServiceCardSection & { key: string })[] = [
    { key: 'fields', title: '', layout: 'rows', fields, metrics: [] },
    { key: 'metrics', title: '', layout: 'grid', fields: [], metrics },
    ...sections.map((section) => ({
      ...section,
      key: 'section-' + section.title,
    })),
  ];
  return (
    <div className="service-dashboard">
      {groups
        .filter(
          (group) => group.title || group.fields.length || group.metrics.length,
        )
        .map((group) => (
          <div className="service-widget-group" key={group.key}>
            {group.title && <h3>{group.title}</h3>}
            {group.description && (
              <p className="hub-note">{group.description}</p>
            )}
            {(group.fields.length > 0 || group.metrics.length > 0) && (
              <dl className={'service-widget-list ' + group.layout}>
                {group.fields.map((field) => (
                  <div key={'field-' + field.label}>
                    <dt>{field.label}</dt>
                    <dd>
                      <ServiceFieldValue field={field} />
                    </dd>
                  </div>
                ))}
                {group.metrics.map((metric) => (
                  <div key={'metric-' + metric.label}>
                    <dt>{metric.label}</dt>
                    <dd
                      className={preview ? 'service-widget-preview' : undefined}
                    >
                      <ServiceMetricValue
                        metric={metric}
                        value={values?.[serviceMetricKey(metric)]}
                        source={metric.url || metricsUrl}
                        preview={preview}
                      />
                    </dd>
                  </div>
                ))}
              </dl>
            )}
          </div>
        ))}
    </div>
  );
}

export function ServiceDashboard({
  configuration,
  subject,
  values,
  preview = false,
}: {
  configuration: ServiceCustomization;
  subject: ServiceDesignSubject;
  values?: Record<string, number>;
  preview?: boolean;
}) {
  const { t } = useLanguage();
  const standard = (
    <StandardDashboard
      configuration={configuration}
      values={values}
      preview={preview}
    />
  );
  if (!configuration.design) return standard;
  return (
    <div className="service-dashboard">
      <ServiceDesign
        configuration={configuration}
        subject={subject}
        values={values}
      />
      {(configuration.fields.length > 0 ||
        allServiceMetrics(configuration).length > 0 ||
        !!configuration.sections?.length) && (
        <details className="service-design-data">
          <summary>{t('Fields and metrics')}</summary>
          {standard}
        </details>
      )}
    </div>
  );
}

const cardDetailLabels = {
  directory: 'Directory',
  healthUrl: 'HTTP check',
  name: 'Name',
  description: 'Description',
  environment: 'Environment',
  notes: 'Notes',
  url: 'Application URL',
  repo: 'Repository',
} satisfies Record<keyof ServiceCardDetails | 'directory' | 'healthUrl', string>;

export function ServiceCustomizationCard({
  draft,
  sessionId,
  hub,
  disabled,
  onRefresh,
  onOpen,
  onRefine,
}: {
  draft: ServiceCustomizationDraft;
  sessionId: string;
  hub: Hub;
  disabled: boolean;
  onRefresh: () => Promise<void>;
  onOpen: (id: string) => void;
  onRefine: () => void;
}) {
  const { t } = useLanguage();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const configuration = draft.configuration;
  const hasChanges = hasServiceCustomizationChanges(draft);
  const removed = [
    ...(draft.removedFields || []),
    ...(draft.removedMetrics || []),
    ...(draft.removedSections || []),
  ];
  const service = hub.data.services.find(
    (service) => service.id === draft.serviceId,
  );
  const subject = { ...service, name: draft.serviceName, ...draft.card };
  const sources = draft.card?.source?.type === 'manual' ? []
    : draft.card?.source ? [draft.card.source, ...(draft.card.additionalSources || [])] : null;
  async function apply() {
    setSaving(true);
    setError('');
    try {
      await hub.api(
        `/hub/sessions/${sessionId}/service-customizations/${draft.id}/apply`,
        'POST',
        {},
      );
      await Promise.all([hub.refresh(), onRefresh()]);
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setSaving(false);
    }
  }
  return (
    <section
      className="chat-service-batch"
      aria-label={t('Service card changes')}
    >
      <div className="chat-service-batch-heading">
        <Settings2 size={17} />{' '}
        <strong>{draft.serviceName} · {t('Service card changes')}</strong>
      </div>
      {draft.warning && <p className="hub-note">{draft.warning}</p>}
      {draft.replaced && (
        <p className="hub-note">{t('There’s a newer suggestion in this chat.')}</p>
      )}
      {!service && <p className="hub-note">{t('The service is no longer available.')}</p>}
      {hasChanges && (
        <>
          {draft.card && (
            <dl className="service-widget-list rows">
              {draft.card.page !== undefined && <div>
                <dt>{t('Service page')}</dt><dd><ServicePageSummary page={draft.card.page} /></dd>
              </div>}
              {([...serviceCardDetailKeys, 'directory', 'healthUrl'] as const).map((key) => {
                const value = draft.card?.[key];
                if (value === undefined) return null;
                const label = cardDetailLabels[key];
                return (
                  <div key={key}>
                    <dt>{t(label)}</dt>
                    <dd>
                      <ServiceFieldValue
                        field={{
                          label,
                          value: value || t('It\'ll be cleaned'),
                          type: 'note',
                        }}
                      />
                    </dd>
                  </div>
                );
              })}
              {sources && (
                <div>
                  <dt>{t('Status and log source')}</dt>
                  <dd>{sources.map(serviceSourceLabel).join(', ') || t('Manual')}</dd>
                </div>
              )}
              {draft.card.projectId !== undefined && (
                <div>
                  <dt>{t('Project')}</dt>
                  <dd>{hub.data.projects.find(({ id }) => id === draft.card?.projectId)?.name || t('No project')}</dd>
                </div>
              )}
            </dl>
          )}
          {draft.removedDesign && (
            <p className="hub-note">{t('The standard design will be restored.')}</p>
          )}
          {configuration && !draft.card &&
            !draft.inputFields?.length &&
            !draft.removedDesign &&
            !configuration.design &&
            !configuration.fields.length &&
            !configuration.metrics.length &&
            !configuration.sections?.length && (
              <p className="hub-note">{t('There are no additional fields or metrics in this version.')}</p>
            )}
          {configuration && (
            <ServiceDashboard configuration={configuration} subject={subject} preview />
          )}
          {!!draft.inputFields?.length && <ServiceInputFieldPreview fields={draft.inputFields} />}
          {!!removed.length && (
            <p className="hub-note">{t('Will be removed') + ' '}{removed.join(', ')}</p>
          )}
        </>
      )}
      <ErrorText error={error} />
      {draft.warning && !draft.replaced && service && (
        <div className="chat-service-actions">
          <button type="button" className="hub-button" disabled={disabled} onClick={onRefine}>
            <MessageSquare size={14} />{' ' + t('Discuss in chat')}
          </button>
        </div>
      )}
      {(draft.appliedAt || (hasChanges && !draft.replaced && service)) && (
        <div className="chat-service-actions">
          {draft.appliedAt ? (
            <>
              <span className="hub-note">
                <Check size={14} />{' ' + t('Applied')}</span>
              {service && (
                <button
                  type="button"
                  className="hub-button"
                  onClick={() => onOpen(draft.serviceId)}
                >{t('Open the card') + ' '}<ArrowUpRight size={14} />
                </button>
              )}
            </>
          ) : (
            <button
              type="button"
              className="hub-button primary"
              disabled={disabled || saving}
              onClick={() => void apply()}
            >
              {saving ? (
                <LoaderCircle size={14} className="spin" />
              ) : (
                <Check size={14} />
              )}{t('Apply to the card')}</button>
          )}
        </div>
      )}
    </section>
  );
}
