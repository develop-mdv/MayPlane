export function connectorEndpoint(value) {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash)
    throw new Error(
      'Адрес панели не должен содержать пароль, параметры или фрагмент',
    );
  if (url.protocol === 'https:') url.protocol = 'wss:';
  else if (url.protocol === 'http:') url.protocol = 'ws:';
  if (
    url.protocol !== 'wss:' &&
    !(
      url.protocol === 'ws:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    )
  )
    throw new Error('Для удалённой панели нужен HTTPS/WSS');
  if (!['/', '/api/connector'].includes(url.pathname))
    throw new Error('Укажите корневой адрес панели или /api/connector');
  url.pathname = '/api/connector';
  return url.href;
}

// Use the explicit API origin when the UI and runner are hosted separately.
// Browser origin preserves the public domain/IP and port behind a reverse proxy.
export function automaticConnectorEndpoint({ publicUrl, apiUrl, pageOrigin }) {
  return connectorEndpoint(publicUrl || apiUrl || pageOrigin);
}

/** @param {{transport?: string}} [machine] */
export function isSshMachine(machine) {
  return !!machine && (!machine.transport || machine.transport === 'ssh');
}

/** @param {{host: string, transport?: string, username: string}} machine */
export function panelHostSshUser({ host, transport, username }) {
  if (
    (!transport || transport === 'ssh') &&
    (host === '127.0.0.1' || host === '::1') &&
    (username === 'root' || username === 'mayplane')
  ) return username;
  return null;
}

export function sameSshConnectionSlot(left, right) {
  if (left.host !== right.host || left.port !== right.port) return false;
  const leftUser = panelHostSshUser(left);
  const rightUser = panelHostSshUser(right);
  return !leftUser || !rightUser || leftUser === rightUser;
}

/** @param {{host: string, alternateHost?: string}} [server] */
export function sshAddressFields(server) {
  const { host = '', alternateHost = '' } = server || {};
  return host.includes(':')
    ? { ipv4: alternateHost, ipv6: host }
    : { ipv4: host, ipv6: alternateHost };
}

export function sshAddressInput({ ipv4, ipv6 }, previousHost = '') {
  ipv4 = ipv4.trim();
  ipv6 = ipv6.trim();
  return ipv6 && (!ipv4 || previousHost.includes(':'))
    ? { host: ipv6, alternateHost: ipv4 }
    : { host: ipv4, alternateHost: ipv6 };
}

export function connectorInstallCommand({ platform, endpoint, pin = '', code }) {
  const url = new URL(connectorEndpoint(endpoint));
  const windows = platform === 'windows';
  if (!/^[\w-]{32}$/.test(code) || (pin && !/^[A-Za-z0-9+/]{43}=$/.test(pin)))
    throw new Error('Некорректные данные установки коннектора');
  const install = new URL(windows ? '/api/connector/install.ps1' : '/api/connector/install.sh', url);
  install.protocol = url.protocol === 'wss:' ? 'https:' : 'http:';
  const quote = (value) => "'" + value.replaceAll("'", windows ? "''" : "'\\''") + "'";
  const pinArgs = pin ? ` --noproxy '*' --insecure --pinnedpubkey 'sha256//${pin}'` : '';
  const flags = `--disable --fail --silent --show-error --connect-timeout 10 --max-time 60 --proto '=${install.protocol.slice(0, -1)}'${pinArgs}`;
  if (windows) {
    return `$mayplaneInstall = Join-Path ([IO.Path]::GetTempPath()) ('mayplane-' + [guid]::NewGuid().ToString('N') + '.ps1'); ` +
      `try { curl.exe ${flags} ${quote(install.href)} -o $mayplaneInstall; ` +
      `if ($LASTEXITCODE -ne 0) { throw 'Не удалось скачать коннектор MayPlane' }; ` +
      `$env:MAYPLANE_PAIR_CODE = '${code}'; ` +
      `& ([ScriptBlock]::Create([IO.File]::ReadAllText($mayplaneInstall))) -Panel ${quote(url.href)} ` +
      `} finally { Remove-Item Env:MAYPLANE_PAIR_CODE -ErrorAction SilentlyContinue; ` +
      `Remove-Item -LiteralPath $mayplaneInstall -ErrorAction SilentlyContinue }`;
  }
  return `( mayplane_install=$(mktemp) && trap 'rm -f -- "$mayplane_install"' EXIT && ` +
    `curl ${flags} ${quote(install.href)} -o "$mayplane_install" && ` +
    `MAYPLANE_PAIR_CODE='${code}' bash "$mayplane_install" ${quote(url.href)} )`;
}
