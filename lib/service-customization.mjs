const header = '[[MAYPLANE_SERVICE_CUSTOMIZATION]]\n';
const boundary = '\n[[/MAYPLANE_SERVICE_CUSTOMIZATION]]\n';

export const maxServiceProposalSize = 768_000;
export const serviceCardDetailKeys = /** @type {const} */ ([
  'name',
  'description',
  'environment',
  'notes',
  'url',
  'repo',
]);

export function serviceLinkUrl(value) {
  if (
    typeof value !== 'string' ||
    value.length > 1600 ||
    !/^https?:\/\//i.test(value) ||
    /\s/.test(value)
  )
    return '';
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) &&
      !url.username &&
      !url.password
      ? url.href
      : '';
  } catch {
    return '';
  }
}

export function serviceFieldLink(field) {
  if (field.type === 'link') {
    const url = serviceLinkUrl(field.url);
    return url ? { url, label: field.value || 'Открыть' } : null;
  }
  if (field.type && field.type !== 'text') return null;
  const value = field.value.trim();
  const markdown = /^\[([^\]\r\n]+)\]\((\S+)\)$/.exec(value);
  const url = serviceLinkUrl(markdown?.[2] || value);
  return url ? { url, label: markdown?.[1] || value } : null;
}

export function allServiceMetrics(configuration) {
  return [
    ...(configuration?.metrics || []),
    ...(configuration?.sections || []).flatMap(
      (section) => section.metrics || [],
    ),
  ];
}

export function serviceMetricKey(metric) {
  if (metric.source === 'runtime') return 'runtime:' + metric.path;
  return metric.url ? `${metric.url}#${metric.path}` : metric.path;
}

const metricNumbers = {
  en: new Intl.NumberFormat('en', { maximumSignificantDigits: 8 }),
  ru: new Intl.NumberFormat('ru', { maximumSignificantDigits: 8 }),
};

/** @param {'en' | 'ru'} [locale] */
export function serviceMetricText(value, unit, locale = 'ru') {
  return [metricNumbers[locale].format(value), unit].filter(Boolean).join(' ');
}

export function serviceMetricTone(metric, value) {
  if (!Number.isFinite(value)) return 'unknown';
  const reached = (threshold) =>
    threshold !== undefined &&
    (metric.alertWhen === 'below' ? value <= threshold : value >= threshold);
  if (reached(metric.criticalAt)) return 'danger';
  return reached(metric.warningAt) ? 'warning' : 'good';
}

export function serviceCustomizationInput(instructions, message) {
  return header + instructions + boundary + message;
}

export function unwrapServiceCustomizationInput(message) {
  if (!message.startsWith(header)) return null;
  const end = message.indexOf(boundary, header.length);
  return end < 0 ? null : message.slice(end + boundary.length);
}

export function serviceCustomizationBlock(text) {
  const open =
    /(?:^|\r?\n)[ \t]*```mayplane-service-config[ \t]*(?:\r?\n|$)/i.exec(text);
  if (!open) return null;
  const after = text.slice(open.index + open[0].length);
  const close = /\r?\n[ \t]*```[ \t]*(?=\r?\n|$)/.exec(after);
  return {
    text: [
      text.slice(0, open.index).trimEnd(),
      close ? after.slice(close.index + close[0].length).trimStart() : '',
    ]
      .filter(Boolean)
      .join('\n\n'),
    json:
      close && close.index <= maxServiceProposalSize
        ? after.slice(0, close.index)
        : null,
  };
}
