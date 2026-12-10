import { createHash } from 'node:crypto';
import { serviceDesignScript } from '@/lib/service-design-frame.mjs';

const scriptHash = createHash('sha256')
  .update(serviceDesignScript)
  .digest('base64');
const policy = [
  "default-src 'none'",
  `script-src 'sha256-${scriptHash}'`,
  "style-src 'unsafe-inline'",
  'img-src data:',
  'font-src data:',
  'media-src data:',
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'self'",
  'sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox',
].join('; ');

const document = `<!doctype html>
<html lang="ru">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Оформление сервиса</title>
<style>
  *, *::before, *::after { box-sizing: border-box; }
  html { color-scheme: dark; }
  body { margin: 0; color: #e0ebe3; font: 14px/1.5 system-ui, sans-serif; }
  a { color: #b8dfc2; }
  img { max-inline-size: 100%; }
  #design { display: flow-root; overflow-wrap: anywhere; }
</style>
<style id="design-styles"></style>
<main id="design"></main>
<script>${serviceDesignScript}</script>
</html>`;

export function GET() {
  return new Response(document, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': policy,
      'X-Frame-Options': 'SAMEORIGIN',
      'Referrer-Policy': 'no-referrer',
    },
  });
}
