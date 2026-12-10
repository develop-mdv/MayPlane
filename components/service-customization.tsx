'use client';

import { useState } from 'react';
import { ArrowUpRight, Check, LoaderCircle, Settings2 } from 'lucide-react';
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
  serviceCardDetailKeys,
  serviceFieldLink,
  serviceMetricKey,
  serviceMetricText as metricText,
  serviceMetricTone,
} from '@/lib/service-customization.mjs';
import { CopyButton, ErrorText } from './hub-ui';
import { ServiceDesign, type ServiceDesignSubject } from './service-design';

function ServiceFieldValue({ field }: { field: ServiceCardField }) {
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
          label={'Скопировать · ' + field.label}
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
  const { path, unit, warningAt, criticalAt, alertWhen } = metric;
  const direction = alertWhen === 'below' ? '≤' : '≥';
  const thresholds = [
    warningAt === undefined
      ? ''
      : 'Внимание ' + direction + ' ' + metricText(warningAt, unit),
    criticalAt === undefined
      ? ''
      : 'Критично ' + direction + ' ' + metricText(criticalAt, unit),
  ]
    .filter(Boolean)
    .join(' · ');
  if (preview) {
    return (
      <>
        <code>{path}</code>
        {unit && ' · ' + unit}
        <small>
          {metric.source === 'runtime' ? 'Метрика среды выполнения' : source}
        </small>
        {thresholds && <small>{thresholds}</small>}
      </>
    );
  }
  if (value === undefined || !Number.isFinite(value)) return 'Нет данных';
  const tone = serviceMetricTone(metric, value);
  return (
    <span className="service-widget-measure" title={thresholds || undefined}>
      {metricText(value, unit)}
      {(tone === 'danger' || tone === 'warning') && (
        <span className="service-widget-badge" data-tone={tone}>
          {tone === 'danger' ? 'Критично' : 'Внимание'}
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
          <summary>Поля и метрики</summary>
          {standard}
        </details>
      )}
    </div>
  );
}

const cardDetailLabels: Record<keyof ServiceCardDetails, string> = {
  name: 'Название',
  description: 'Описание',
  environment: 'Окружение',
  notes: 'Заметки',
  url: 'Адрес приложения',
  repo: 'Репозиторий',
};

export function ServiceCustomizationCard({
  draft,
  sessionId,
  hub,
  disabled,
  onRefresh,
  onOpen,
}: {
  draft: ServiceCustomizationDraft;
  sessionId: string;
  hub: Hub;
  disabled: boolean;
  onRefresh: () => Promise<void>;
  onOpen: (id: string) => void;
}) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const configuration = draft.configuration;
  const removed = [
    ...(draft.removedFields || []),
    ...(draft.removedMetrics || []),
    ...(draft.removedSections || []),
  ];
  const service = hub.data.services.find(
    (service) => service.id === draft.serviceId,
  );
  const subject = { ...service, name: draft.serviceName, ...draft.card };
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
      aria-label="Предпросмотр оформления карточки"
    >
      <div className="chat-service-batch-heading">
        <Settings2 size={17} />{' '}
        <strong>{draft.serviceName} · оформление</strong>
      </div>
      {draft.warning && <p className="hub-note">{draft.warning}</p>}
      {draft.replaced && (
        <p className="hub-note">В чате есть более новое предложение.</p>
      )}
      {!service && <p className="hub-note">Сервис больше недоступен.</p>}
      {configuration && (
        <>
          {draft.card && (
            <dl className="service-widget-list rows">
              {serviceCardDetailKeys.map((key) => {
                const value = draft.card?.[key];
                if (value === undefined) return null;
                const label = cardDetailLabels[key];
                return (
                  <div key={key}>
                    <dt>{label}</dt>
                    <dd>
                      <ServiceFieldValue
                        field={{
                          label,
                          value: value || 'Будет очищено',
                          type: 'note',
                        }}
                      />
                    </dd>
                  </div>
                );
              })}
            </dl>
          )}
          {draft.removedDesign && (
            <p className="hub-note">
              Будет восстановлено стандартное оформление.
            </p>
          )}
          {!draft.card &&
            !draft.removedDesign &&
            !configuration.design &&
            !configuration.fields.length &&
            !configuration.metrics.length &&
            !configuration.sections?.length && (
              <p className="hub-note">
                Дополнительных полей и метрик в этой версии нет.
              </p>
            )}
          <ServiceDashboard
            configuration={configuration}
            subject={subject}
            preview
          />
          {!!removed.length && (
            <p className="hub-note">Будут убраны · {removed.join(', ')}</p>
          )}
        </>
      )}
      <ErrorText error={error} />
      {(draft.appliedAt || (configuration && !draft.replaced && service)) && (
        <div className="chat-service-actions">
          {draft.appliedAt ? (
            <>
              <span className="hub-note">
                <Check size={14} /> Применено
              </span>
              {service && (
                <button
                  type="button"
                  className="hub-button"
                  onClick={() => onOpen(draft.serviceId)}
                >
                  Открыть карточку <ArrowUpRight size={14} />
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
              )}
              Применить к карточке
            </button>
          )}
        </div>
      )}
    </section>
  );
}
