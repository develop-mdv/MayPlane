'use client';

import { useLanguage } from '@/components/language';
import type { Language, Translate } from '@/lib/i18n/translate.mjs';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  serviceStatusLabels,
  type ServiceCardDetails,
  type ServiceCustomization,
  type ServiceStatus,
} from '@/lib/hub';
import {
  allServiceMetrics,
  serviceCardDetailKeys,
  serviceFieldLink,
  serviceMetricKey,
  serviceMetricText,
  serviceMetricTone,
} from '@/lib/service-customization.mjs';

export type ServiceDesignSubject = ServiceCardDetails & {
  directory?: string;
  status?: ServiceStatus;
};

type ServiceBinding = [string, { text: string; href?: string; value?: string }];

function designBindings(
  subject: ServiceDesignSubject,
  configuration: ServiceCustomization,
  values: Record<string, number> | undefined,
  locale: Language,
  t: Translate,
) {
  const service = [
    ...serviceCardDetailKeys,
    'directory' as const,
  ].map<ServiceBinding>((key) => {
    const text = subject[key] ?? '';
    return [
      key,
      { text, href: key === 'url' || key === 'repo' ? text : undefined },
    ];
  });
  const status = subject.status ?? 'unknown';
  service.push([
    'status',
    { text: t(serviceStatusLabels[status]), value: status },
  ]);
  const fields = [
    { title: '', fields: configuration.fields },
    ...(configuration.sections || []),
  ].flatMap(({ title, fields }) =>
    fields.map((field) => {
      const link = serviceFieldLink(field);
      return [
        JSON.stringify([title, field.label]),
        {
          text: link?.label ?? field.value,
          href: link?.url ?? '',
          tone: field.tone,
        },
      ];
    }),
  );
  const metrics = allServiceMetrics(configuration).map((metric) => {
    const key = serviceMetricKey(metric);
    const value = values?.[key];
    const tone = serviceMetricTone(metric, value);
    return [
      key,
      {
        value: tone === 'unknown' ? undefined : value,
        text:
          tone === 'unknown' || value === undefined
            ? undefined
            : serviceMetricText(value, metric.unit, locale),
        tone,
      },
    ];
  });
  return JSON.stringify([service, fields, metrics]);
}

export function ServiceDesign({
  configuration,
  subject,
  values,
}: {
  configuration: ServiceCustomization;
  subject: ServiceDesignSubject;
  values?: Record<string, number>;
}) {
  const { t, locale } = useLanguage();
  const { html = '', css = '' } = configuration.design || {};
  const bindings = designBindings(subject, configuration, values, locale, t);
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(96);
  const send = useCallback(() => {
    frame.current?.contentWindow?.postMessage(
      {
        type: 'mayplane-service-design',
        html,
        css,
        bindings,
      },
      '*',
    );
  }, [html, css, bindings]);

  useEffect(() => {
    function resize(event: MessageEvent) {
      if (
        event.origin !== 'null' ||
        event.source !== frame.current?.contentWindow ||
        event.data?.type !== 'mayplane-service-design-height'
      )
        return;
      const height = event.data.height;
      if (Number.isFinite(height))
        setHeight(Math.min(4096, Math.max(32, height)));
    }
    window.addEventListener('message', resize);
    return () => window.removeEventListener('message', resize);
  }, []);
  useEffect(send, [send]);
  return (
    <iframe
      ref={frame}
      className="service-design-frame"
      src={`/service-card-design?lang=${locale}`}
      title={
        subject.name ? t('Design · {0}', subject.name) : t('Service card design')
      }
      sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox"
      referrerPolicy="no-referrer"
      height={height}
      onLoad={send}
    />
  );
}
