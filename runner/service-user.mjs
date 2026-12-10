import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { panelHostSshUser } from '../lib/machine-connection.mjs';
import { assert, q } from './security.mjs';
import { connect, run } from './ssh.mjs';

const execute = promisify(execFile);
const switchScript = '/opt/mayplane/panel/current/scripts/set-service-user.sh';
const bootIdPath = '/proc/sys/kernel/random/boot_id';

export function managedServiceUser() {
  if (process.platform !== 'linux' || process.env.MAYPLANE_SYSTEMD_MANAGED !== '1') return null;
  return process.getuid() === 0 ? 'root' : 'mayplane';
}

export async function scheduleServiceUser(user, rootConnection) {
  const current = managedServiceUser();
  assert(current, 'Переключение доступно для установки MayPlane через systemd', 409);
  assert(user === 'root' || user === 'mayplane', 'Выберите root или mayplane');
  if (user === current) return;
  const args = [
    '--unit=mayplane-service-user-change', '--on-active=2s',
    '--timer-property=AccuracySec=1s', '--collect', '/usr/bin/bash', switchScript, user,
  ];
  if (current === 'root') {
    await execute('/usr/bin/systemd-run', args, { timeout: 10000 });
    return;
  }
  assert(rootConnection && panelHostSshUser(rootConnection) === 'root', 'Подключите root по SSH к хосту панели');
  const bootId = (await readFile(bootIdPath, 'utf8')).trim();
  const client = await connect(rootConnection);
  try {
    await run(client, `
test "$(id -u)" = '0'
test "$(cat ${bootIdPath})" = ${q(bootId)}
test "$(systemctl show -p MainPID --value mayplane.service)" = ${q(process.pid)}
exec /usr/bin/systemd-run ${args.map(q).join(' ')}
`, { timeout: 10000 });
  } finally {
    client.end();
  }
}
