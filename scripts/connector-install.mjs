/* packageData is prepended by the panel. */
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { gunzipSync } from 'node:zlib';

const directory = join(homedir(), '.mayplane-connector');
const code = process.env.MAYPLANE_PAIR_CODE;
delete process.env.MAYPLANE_PAIR_CODE;
const url = process.argv[2];

function run(file, args, options) {
  return spawnSync(file, args, {
    stdio: 'inherit',
    windowsHide: true,
    ...options,
  });
}

try {
  if (!/^[\w-]{32}$/.test(code || '') || !url)
    throw new Error('Скопируйте свежую команду подключения из панели.');

  const release = join(directory, 'releases', packageData.version);
  const connector = join(release, 'runner', 'connector.mjs');
  if (!existsSync(connector)) {
    mkdirSync(dirname(release), { recursive: true, mode: 0o700 });
    const staging = mkdtempSync(join(dirname(release), '.install-'));
    try {
      const files = JSON.parse(
        gunzipSync(Buffer.from(packageData.files, 'base64')),
      );
      for (const [file, contents] of Object.entries(files)) {
        const path = resolve(staging, file);
        const within = relative(staging, path);
        if (
          !within ||
          within === '..' ||
          within.startsWith('..' + sep) ||
          isAbsolute(within)
        )
          throw new Error('Некорректный файл в пакете.');
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        writeFileSync(path, contents, { flag: 'wx', mode: 0o600 });
      }
      const npmCli = [
        join(
          dirname(process.execPath),
          'node_modules',
          'npm',
          'bin',
          'npm-cli.js',
        ),
        join(
          dirname(process.execPath),
          '..',
          'lib',
          'node_modules',
          'npm',
          'bin',
          'npm-cli.js',
        ),
      ].find(existsSync);
      const npmArgs = [
        'ci',
        '--ignore-scripts',
        '--omit=dev',
        '--no-audit',
        '--no-fund',
      ];
      const install = npmCli
        ? run(process.execPath, [npmCli, ...npmArgs], { cwd: staging })
        : run('npm', npmArgs, { cwd: staging });
      if (install.status !== 0)
        throw new Error('Не удалось установить зависимости коннектора.');
      try {
        renameSync(staging, release);
      } catch (error) {
        if (!existsSync(connector)) throw error;
      }
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }

  const args = [connector, '--data-dir', directory];
  const connection = [...args, '--setup', '--url', url];
  if (packageData.ca) {
    const certificate = join(dirname(process.argv[1]), 'panel-ca.pem');
    writeFileSync(certificate, packageData.ca, { mode: 0o600 });
    connection.push('--ca-file', certificate);
  }
  const paired = run(process.execPath, connection, {
    stdio: ['pipe', 'inherit', 'inherit'],
    input: code,
    timeout: 25000,
  });
  if (paired.status !== 0)
    throw new Error(
      'Проверьте доступность панели и создайте новый код подключения.',
    );
  const service = run(process.execPath, [...args, '--install-service']);
  if (service.status === 0) {
    console.log(
      'Готово. Вернитесь в панель, чтобы открыть карточку компьютера.',
    );
  } else {
    console.log(
      'Автозапуск недоступен. Оставьте это окно открытым, чтобы компьютер был на связи.',
    );
    const foreground = run(process.execPath, args);
    process.exitCode = foreground.status ?? 1;
  }
} catch (error) {
  console.error(`MayPlane: ${error.message}`);
  process.exitCode = 1;
}
