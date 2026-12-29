// The MCP Apps resource contains only local code. Untrusted values from
// service cards and machine names are inserted using textContent.
function mount() {
  const main = document.querySelector('main');
  const send = (method, params, id) =>
    parent.postMessage({ jsonrpc: '2.0', method, params, id }, '*');
  let next = 1;
  let ru = navigator.language.startsWith('ru');
  const label = (en, local) => (ru ? local : en);

  function element(container, tag, text) {
    const node = document.createElement(tag);
    if (text != null) node.textContent = text;
    container.append(node);
    return node;
  }
  function card(item) {
    const node = element(main, 'article'),
      heading = element(node, 'header');
    element(heading, 'strong', item.name);
    const status = element(heading, 'span', item.status || 'unknown');
    status.className =
      'status' +
      (['online', 'running', 'healthy'].includes(item.status) ? ' ok' : '');
    const caption = [
      item.platform,
      item.transport,
      item.environment,
      item.health,
    ].filter(Boolean);
    if (caption.length) element(node, 'small', caption.join(' · '));
    function metric(name, value, unit = '', bar = false) {
      if (value == null) return;
      const row = element(node, 'div');
      row.className = 'metric';
      element(row, 'span', name);
      element(row, 'b', value + unit);
      if (bar) {
        const p = element(row, 'progress');
        p.setAttribute('aria-label', name);
        p.max = 100;
        p.value = value;
      }
    }
    if (item.kind === 'server') {
      for (const [name, key] of [
        ['CPU', 'cpu'],
        ['RAM', 'memory'],
        [label('Disk', 'Диск'), 'disk'],
      ]) {
        const value = item.metrics?.[key];
        if (Number.isFinite(value)) metric(name, Math.round(value), '%', true);
      }
    } else {
      metric('HTTP', item.httpStatus);
      metric(label('Restarts', 'Перезапуски'), item.restarts);
      if (Number.isFinite(item.memoryBytes))
        metric('RAM', Math.round(item.memoryBytes / 1048576), ' MiB');
      for (const m of item.metrics || []) metric(m.label, m.value, m.unit);
      for (const c of item.components || []) metric(c.name, c.status);
    }
    const at = item.checkedAt || item.metrics?.at;
    if (at && Number.isFinite(Date.parse(at)))
      element(node, 'small', new Date(at).toLocaleString(ru ? 'ru' : 'en'));
    const footer = element(node, 'footer');
    for (const link of [
      { label: 'MayPlane', url: item.panelUrl },
      { label: label('Open app', 'Открыть'), url: item.url },
      ...(item.links || []),
    ]) {
      if (!link.url || !URL.canParse(link.url)) continue;
      const url = new URL(link.url);
      if (
        !['https:', 'http:'].includes(url.protocol) ||
        url.username ||
        url.password
      )
        continue;
      element(footer, 'button', link.label).onclick = () =>
        send('ui/open-link', { url: url.href }, ++next);
    }
  }
  addEventListener('message', (e) => {
    if (e.source !== parent || e.data?.jsonrpc !== '2.0') return;
    if (e.data.id === 1 && e.data.result) {
      const locale = e.data.result.hostContext?.locale;
      if (typeof locale === 'string') ru = locale.startsWith('ru');
      document.documentElement.lang = ru ? 'ru' : 'en';
      send('ui/notifications/initialized', {});
    }
    if (e.data.method === 'ui/notifications/tool-result') {
      const data = e.data.params?.structuredContent;
      main.replaceChildren();
      const items = data?.items || (data ? [data] : []);
      if (!items.length)
        element(main, 'small', label('No matches', 'Ничего не найдено'));
      for (const item of items) card(item);
    }
  });
  send(
    'ui/initialize',
    {
      appInfo: { name: 'MayPlane', version: '1.0.0' },
      appCapabilities: {},
      protocolVersion: '2026-01-26',
    },
    1,
  );
  new ResizeObserver(() =>
    send('ui/notifications/size-changed', {
      height: document.body.scrollHeight,
    }),
  ).observe(main);
}

export const cardDocument = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
:root{color-scheme:light dark;font:14px/1.45 Arial,sans-serif}
body{margin:0;color:light-dark(#192221,#efefef)}main{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,290px),1fr));gap:10px}
article{border:1px solid #89958b55;border-radius:16px;padding:15px;overflow-wrap:anywhere;min-width:0}
header,footer,.metric{display:flex;align-items:center;gap:8px;flex-wrap:wrap;justify-content:space-between}
header{margin-bottom:10px}strong{font-size:17px}small{opacity:.72}b{font-variant-numeric:tabular-nums}
.status{background:#89958b24;border-radius:16px;font-size:12px;padding:4px 10px}.ok{background:#17b89022;color:light-dark(#07654d,#63deb3)}
.metric{padding:5px 0;border-top:1px solid #89958b33}progress{width:100%;height:5px;accent-color:#11a67d}
footer{justify-content:flex-start;margin-top:12px}button{border-radius:8px;border:1px solid #89958b66;color:inherit;background:transparent;padding:9px 12px;cursor:pointer;display:flex;align-items:center;gap:7px}
button::after{content:'';display:inline-block;width:10px;height:10px;background:linear-gradient(-45deg,transparent 42%,currentColor 43% 55%,transparent 56%);border-top:1.6px solid;border-right:1.6px solid;box-sizing:border-box}
button:hover{background:#89958b24}
</style></head><body><main></main><script>(${mount.toString()})();</script></body></html>`;
