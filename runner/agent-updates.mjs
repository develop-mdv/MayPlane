import { assert } from './security.mjs';
import { providers } from './machine-process.mjs';

const releaseVersion = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?$/;

export async function agentUpdateInfo(provider, output, fetcher = fetch) {
  const installedVersion = String(output).match(/\b\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\b/)?.[0];
  const installed = installedVersion?.match(releaseVersion);
  assert(installed, 'Не удалось определить установленную версию агента', 502);
  const pkg = provider === 'opencode' && Number(installed[1]) < 2
    ? 'opencode-ai' : providers[provider].package;
  let latestVersion;
  try {
    const response = await fetcher(
      'https://registry.npmjs.org/-/package/' + encodeURIComponent(pkg) + '/dist-tags',
      { signal: AbortSignal.timeout(10000), redirect: 'error' },
    );
    if (response.ok) latestVersion = (await response.json()).latest;
  } catch {
    // Report registry errors without returning upstream response text.
  }
  const latest = typeof latestVersion === 'string' && latestVersion.match(releaseVersion);
  assert(latest, 'Не удалось получить последнюю версию из реестра релизов. Повторите проверку позже.', 502);
  const difference = Number(latest[1]) - Number(installed[1]) ||
    Number(latest[2]) - Number(installed[2]) ||
    Number(latest[3]) - Number(installed[3]);
  return {
    installedVersion,
    latestVersion,
    updateAvailable: difference > 0 || (difference === 0 && !!installed[4] && !latest[4]),
  };
}
