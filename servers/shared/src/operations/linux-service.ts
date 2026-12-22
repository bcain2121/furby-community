import path from 'node:path';
import type { BackendSelection } from './backend-switch-contracts.js';

function quote(value: string, command = false) {
  if (/[\0\r\n]/u.test(value)) throw Error('Invalid service argument');
  return (
    '"' +
    value
      .replaceAll('\\', '\\\\')
      .replaceAll('"', '\\"')
      .replaceAll('%', '%%')
      .replaceAll('$', () => (command ? '$$' : '$')) +
    '"'
  );
}

/** A user unit for this exact installation; never adopts the legacy Telegram unit. */
export function linuxServiceSpec(
  selection: BackendSelection,
  node: string,
  home: string,
  profile?: { file: string; sharedTelegram?: boolean },
) {
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu.test(selection.installationId))
    throw Error('Invalid service installation');
  for (const value of [
    selection.physicalRoot,
    selection.launch.installRoot,
    selection.candidate.physicalRoot,
    node,
    home,
  ]) {
    if (!path.posix.isAbsolute(value) || /[\0\r\n]/u.test(value))
      throw Error('Service paths must be absolute');
  }
  const label = 'furby-app-' + selection.installationId + '.service';
  const launcher = path.posix.join(selection.candidate.physicalRoot, 'scripts/backend-app.mjs');
  if (profile && (!path.posix.isAbsolute(profile.file) || /[\0\r\n]/u.test(profile.file)))
    throw Error('Profile path must be absolute');
  const launch = profile
    ? [
        'run-installed',
        selection.physicalRoot,
        profile.file,
        ...(profile.sharedTelegram ? ['shared-telegram'] : []),
      ]
    : ['run-selected', selection.physicalRoot];
  const marker = '# FurbyDataRoot=' + JSON.stringify(selection.physicalRoot) + '\n';
  const search = [
    path.posix.dirname(node),
    path.posix.join(home, '.npm-global/bin'),
    path.posix.join(home, '.local/bin'),
    '/home/linuxbrew/.linuxbrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
  ].join(':');
  const text =
    marker +
    `[Unit]
Description=Furby Companion app server

[Service]
Type=simple
WorkingDirectory=${selection.launch.installRoot.replaceAll('%', '%%')}/.
ExecStart=${[node, launcher, ...launch].map((a) => quote(a, true)).join(' ')}
Environment=${quote('HOME=' + home)} ${quote('PATH=' + search)} ${quote('FURBY_PROCESS_LOGS=1')}
UMask=0077
Restart=on-failure
RestartSec=3
KillMode=mixed
TimeoutStopSec=45

[Install]
WantedBy=default.target
`;
  return { label, marker, text, launcher };
}

export function requireOwnedLinuxUnit(contents: string, marker: string) {
  if (!contents.startsWith(marker)) throw Error('This service file belongs to another data root');
}
