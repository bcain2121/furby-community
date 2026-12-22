import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { selectedLaunch } from '../operations/backend-selection.js';
import { verifyBackendRelease } from '../operations/backend-release.js';
import { requirePackageHost } from '../platform/host.js';
import { linuxServiceSpec, requireOwnedLinuxUnit } from '../operations/linux-service.js';
import { backendLaunchEnvironment } from '../operations/backend-launch-profile.js';
import { installLinuxTerminal } from '../operations/linux-terminal.js';

async function main() {
  const [operation, requestedRoot, ...extra] = process.argv.slice(2);
  if (
    process.platform !== 'linux' ||
    !requestedRoot ||
    extra.length > 2 ||
    (extra[1] && extra[1] !== 'shared-telegram') ||
    !['install', 'install-terminal', 'start', 'stop', 'restart', 'status', 'uninstall'].includes(
      operation,
    )
  )
    throw Error('arguments');
  requirePackageHost();
  const root = fs.realpathSync(requestedRoot),
    selection = selectedLaunch(root),
    home = os.homedir();
  const profile = extra[0]
    ? { file: path.resolve(extra[0]), sharedTelegram: extra[1] === 'shared-telegram' }
    : undefined;
  if (profile && ['install', 'install-terminal', 'start', 'restart'].includes(operation))
    backendLaunchEnvironment({
      root,
      port: String(selection.launch.port),
      watch: String(selection.launch.sourceIntake),
      profileFile: profile.file,
      sharedTelegram: profile.sharedTelegram,
    });
  const spec = linuxServiceSpec(selection, process.execPath, home, profile);
  if (operation === 'install-terminal') {
    if (!profile) throw Error('arguments');
    console.log(JSON.stringify(installLinuxTerminal(selection, process.execPath, home, profile)));
    return;
  }
  const folder = path.join(home, '.config/systemd/user'),
    file = path.join(folder, spec.label);
  const env = Object.fromEntries(
    ['PATH', 'HOME', 'LANG', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS']
      .filter((k) => process.env[k])
      .map((k) => [k, process.env[k]]),
  );
  if (!env.XDG_RUNTIME_DIR && typeof process.getuid === 'function')
    env.XDG_RUNTIME_DIR = '/run/user/' + process.getuid();
  const command = (args: string[], allowFailure = false) => {
    const result = spawnSync('systemctl', ['--user', ...args], {
      env,
      encoding: 'utf8',
      timeout: 55000,
      maxBuffer: 65536,
    });
    if (result.error || (result.status !== 0 && !allowFailure))
      throw Error('service-command-failed');
    return result;
  };
  const exists = () => fs.existsSync(file);
  // Inspect directory custody before reading or writing the unit. Existing owner
  // config directories may be readable, but cannot be links or writable by others.
  const checkDirectories = (create = false) => {
    let current = home;
    for (const component of ['.config', 'systemd', 'user']) {
      current = path.join(current, component);
      if (!fs.existsSync(current)) {
        if (!create) return;
        fs.mkdirSync(current, { mode: 0o700 });
      }
      const stat = fs.lstatSync(current);
      if (
        !stat.isDirectory() ||
        stat.isSymbolicLink() ||
        stat.mode & 0o022 ||
        (typeof process.getuid === 'function' && stat.uid !== process.getuid())
      )
        throw Error('service-directory');
    }
  };
  checkDirectories();
  if (exists()) {
    const stat = fs.lstatSync(file);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.nlink !== 1 ||
      stat.mode & 0o077 ||
      (typeof process.getuid === 'function' && stat.uid !== process.getuid())
    )
      throw Error('service-custody');
    requireOwnedLinuxUnit(fs.readFileSync(file, 'utf8'), spec.marker);
  }
  const active = () => command(['is-active', '--quiet', spec.label], true).status === 0;
  if (operation === 'install') {
    if (active()) throw Error('stop-service-before-install');
    await verifyBackendRelease(selection.candidate.physicalRoot);
    checkDirectories(true);
    const next = file + '.next';
    fs.writeFileSync(next, spec.text, { flag: 'wx', mode: 0o600 });
    fs.renameSync(next, file);
    command(['daemon-reload']);
    command(['enable', spec.label]);
  } else if (operation === 'start' || operation === 'restart') {
    if (!exists() || fs.readFileSync(file, 'utf8') !== spec.text)
      throw Error('install-selected-service-first');
    await verifyBackendRelease(selection.candidate.physicalRoot);
    command([operation, spec.label]);
  } else if (operation === 'stop') {
    if (exists()) command(['stop', spec.label]);
  } else if (operation === 'uninstall' && exists()) {
    command(['stop', spec.label]);
    command(['disable', spec.label]);
    fs.unlinkSync(file);
    command(['daemon-reload']);
  }
  const linger = spawnSync(
    'loginctl',
    ['show-user', String(process.getuid!()), '-p', 'Linger', '--value'],
    { env, encoding: 'utf8', timeout: 5000, maxBuffer: 4096 },
  );
  console.log(
    JSON.stringify({
      service: spec.label,
      installed: exists(),
      active: exists() && active(),
      startsWithoutLogin: linger.status === 0 ? linger.stdout.trim() === 'yes' : null,
      guiIndependent: true,
      ownerData: 'retained',
      selectedRevision: selection.revision,
    }),
  );
}

main().catch((error) => {
  const reasons = new Set([
    'arguments',
    'service-command-failed',
    'service-directory',
    'service-custody',
    'stop-service-before-install',
    'install-selected-service-first',
  ]);
  console.error(
    JSON.stringify({
      error: 'linux-service-operation-refused',
      reason: reasons.has(error.message) ? error.message : 'selection-or-package-unavailable',
      message:
        'Use install|install-terminal|start|stop|restart|status|uninstall ROOT [PRIVATE_HOST_ENV [shared-telegram]] with an exact selected data root. Stop before changing its unit; no data is removed. Inspect user-systemd/linger access if unavailable.',
    }),
  );
  process.exitCode = 1;
});
