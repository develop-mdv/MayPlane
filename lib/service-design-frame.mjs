export const serviceDesignScript = String.raw`
const root = document.getElementById('design');
const styles = document.getElementById('design-styles');
let layout;

function setLink(element, value) {
  element.removeAttributeNS('http://www.w3.org/1999/xlink', 'href');
  element.removeAttribute('ping');
  element.removeAttribute('download');
  element.removeAttribute('target');
  element.removeAttribute('href');
  if (value?.startsWith('#')) {
    element.setAttribute('href', value);
  } else if (value && /^https?:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      if (url.username || url.password) return;
      element.setAttribute('href', url.href);
      element.setAttribute('target', '_blank');
      element.setAttribute('rel', 'noopener noreferrer');
    } catch { /* Leave an invalid link inert. */ }
  }
}

function render(html) {
  // Parse inertly before attaching the fragment. The frame CSP also blocks
  // scripts and network requests from the layout and its styles.
  const template = document.createElement('template');
  template.innerHTML = html;
  const content = template.content;
  for (const element of content.querySelectorAll(
    'script, iframe, frame, frameset, object, embed, link, meta, base, template, portal, fencedframe, form, animate, set',
  )) element.remove();
  for (const element of content.querySelectorAll('[autofocus]')) element.removeAttribute('autofocus');
  for (const link of content.querySelectorAll('a, area')) {
    setLink(link, link.getAttribute('href') || link.getAttributeNS('http://www.w3.org/1999/xlink', 'href'));
  }
  root.replaceChildren(content);
}

function bind(element, entry) {
  const { text, href, value, tone } = entry || {};
  if (element.matches('a, area') && (href !== undefined || element.hasAttribute('data-mayplane-field'))) {
    setLink(element, href);
  }
  if (element.matches('meter, progress')) {
    if (value === undefined) element.removeAttribute('value');
    else element.setAttribute('value', value);
  } else {
    const label = text ?? (element.hasAttribute('data-mayplane-metric') ? 'Нет данных' : '');
    if (element.textContent !== label) element.textContent = label;
  }
  if (value === undefined) delete element.dataset.value;
  else element.dataset.value = value;
  if (typeof value === 'number') element.style.setProperty('--value', value);
  else element.style.removeProperty('--value');
  if (tone) element.dataset.tone = tone;
  else delete element.dataset.tone;
}

window.addEventListener('message', (event) => {
  if (parent === window || event.source !== parent || event.data?.type !== 'mayplane-service-design') return;
  const { html, css, bindings } = event.data;
  const [service, fields, metrics] = JSON.parse(bindings).map((entries) => new Map(entries));
  if (layout !== html) {
    render(html);
    layout = html;
  }
  if (styles.textContent !== css) styles.textContent = css;
  for (const element of root.querySelectorAll('[data-mayplane-service], [data-mayplane-field], [data-mayplane-metric]')) {
    const { mayplaneService, mayplaneField, mayplaneSection, mayplaneMetric } = element.dataset;
    let entry;
    if (mayplaneService !== undefined) entry = service.get(mayplaneService);
    else if (mayplaneField !== undefined) entry = fields.get(JSON.stringify([mayplaneSection || '', mayplaneField]));
    else entry = metrics.get(mayplaneMetric) || { tone: 'unknown' };
    bind(element, entry);
  }
});

if (parent !== window) {
  new ResizeObserver(() => {
    const height = Math.ceil(Math.max(root.offsetHeight, root.scrollHeight));
    parent.postMessage({ type: 'mayplane-service-design-height', height }, '*');
  }).observe(root);
}
`;
