import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';

const connectorFiles = [
  'runner/connector.mjs',
  'runner/connector-service.mjs',
  'runner/machine-process.mjs',
  'runner/security.mjs',
  'runner/workspace-files.mjs',
  'runner/chat-attachments.mjs',
  'runner/agent-launch.mjs',
  'runner/agent-profile.mjs',
  'runner/claude-install.mjs',
  'runner/host-ssh-mcp.mjs',
  'lib/machine-connection.mjs',
  'lib/machine-metrics.mjs',
  'lib/chat-attachments.mjs',
  'lib/claude-runtime.mjs',
  'lib/claude-auth.mjs',
  'lib/project-name.mjs',
  'lib/environment.mjs',
  'lib/agent-path.mjs',
];
const readSource = (path) =>
  readFileSync(new URL('../' + path, import.meta.url), 'utf8');

let bundle;
function connectorBundle() {
  if (bundle) return bundle;
  const { packages } = JSON.parse(readSource('package-lock.json'));
  const dependencies = Object.fromEntries(
    ['ws', '@lydell/node-pty'].map((name) => [
      name,
      packages[''].dependencies[name],
    ]),
  );
  const manifest = {
    name: 'mayplane-connector',
    version: '1.0.0',
    private: true,
    dependencies,
  };
  const selected = { '': manifest };
  const include = (name) => {
    const key = `node_modules/${name}`;
    if (selected[key]) return;
    const entry = packages[key];
    if (!entry?.integrity)
      throw new Error(
        `В package-lock.json нет зависимости коннектора: ${name}`,
      );
    selected[key] = entry;
    Object.keys({
      ...entry.dependencies,
      ...entry.optionalDependencies,
    }).forEach(include);
  };
  Object.keys(dependencies).forEach(include);
  const lock = {
    name: manifest.name,
    version: manifest.version,
    lockfileVersion: 3,
    packages: selected,
  };
  const files = Object.fromEntries(
    connectorFiles.map((path) => [path, readSource(path)]),
  );
  files['package.json'] = JSON.stringify(manifest);
  files['package-lock.json'] = JSON.stringify(lock);
  const bytes = gzipSync(JSON.stringify(files));
  bundle = {
    version: createHash('sha256').update(bytes).digest('hex').slice(0, 20),
    files: bytes.toString('base64'),
  };
  return bundle;
}

const installerPaths = {
  '/api/connector/install.ps1': 'scripts/connector-install.ps1',
  '/api/connector/install.sh': 'scripts/connector-install.sh',
};

export function serveConnectorInstaller(req, res, path, ca = '') {
  if (req.method !== 'GET' || !Object.hasOwn(installerPaths, path))
    return false;
  const installer =
    `const packageData = ${JSON.stringify({ ...connectorBundle(), ca })};\n` +
    readSource('scripts/connector-install.mjs');
  const script = readSource(installerPaths[path]).replace(
    '__MAYPLANE_INSTALLER__',
    Buffer.from(installer).toString('base64'),
  );
  // Windows PowerShell 5.1 requires a BOM for UTF-8 scripts with non-ASCII text.
  res.writeHead(200, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Disposition': `attachment; filename="mayplane-${path.split('/').pop()}"`,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(path.endsWith('.ps1') ? '\ufeff' + script : script);
  return true;
}
