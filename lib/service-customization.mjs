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

function isProposalPayload(text, accepts) {
  if (text.length > maxServiceProposalSize) return false;
  try {
    return accepts(JSON.parse(text));
  } catch {
    return false;
  }
}

export function serviceProposalBlock(text, language, accepts) {
  const plain = text.trim();
  if (isProposalPayload(plain, accepts)) return { text: '', json: plain };
  const open = /(?:^|\r?\n)[ \t]*(`{3,}|~{3,})[ \t]*([\w-]+)[ \t]*(?:\r?\n|$)/gi;
  for (const match of text.matchAll(open)) {
    const tag = match[2].toLowerCase();
    if (tag !== language && tag !== 'json') continue;
    const after = text.slice(match.index + match[0].length);
    const fence = match[1];
    const close = new RegExp(
      '\\r?\\n[ \\t]*' + fence[0] + '{' + fence.length + ',}[ \\t]*(?=\\r?\\n|$)',
    ).exec(after);
    const json = (close ? after.slice(0, close.index) : after).trim();
    const valid = isProposalPayload(json, accepts);
    if (tag === 'json' && !valid) continue;
    const before = text.slice(0, match.index).trimEnd();
    const rest = close ? after.slice(close.index + close[0].length).trimStart() : '';
    return {
      text: [before, rest].filter(Boolean).join('\n\n'),
      json: valid || (close && json.length <= maxServiceProposalSize) ? json : null,
    };
  }
  return null;
}

const configKeys = ['card', 'inputFields', 'fields', 'metrics', 'metricsUrl', 'sections', 'design'];
export function serviceCustomizationBlock(text) {
  return serviceProposalBlock(text, 'mayplane-service-config', (value) =>
    value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).some((key) => configKeys.includes(key)) &&
    Object.keys(value).every((key) => configKeys.includes(key)));
}

export function hasServiceCustomizationChanges(draft) {
  return !!draft && !draft.warning &&
    !!(draft.card || draft.configuration || draft.inputFields?.length);
}
