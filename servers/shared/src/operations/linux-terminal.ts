import fs from 'node:fs';
import path from 'node:path';
import type { BackendSelection } from './backend-switch-contracts.js';
import { syncDirectory } from './app-snapshot-files.js';
import { linuxServiceSpec } from './linux-service.js';

const shell = (value: string) => {
  if (/[\0\r\n]/u.test(value)) throw Error('Invalid launcher path');
  return "'" + value.replaceAll("'", "'\"'\"'") + "'";
};
export function linuxTerminalScript(
  selection: BackendSelection,
  node: string,
  home: string,
  profile: { file: string; sharedTelegram?: boolean },
) {
  const spec = linuxServiceSpec(selection, node, home, profile),
    unit = shell(spec.label),
    foreground = [
      node,
      spec.launcher,
      'run-installed',
      selection.physicalRoot,
      profile.file,
      ...(profile.sharedTelegram ? ['shared-telegram'] : []),
    ]
      .map(shell)
      .join(' ');
  return `#!/bin/sh
# FurbyDataRoot=${JSON.stringify(selection.physicalRoot)}
set -eu
case "\${1:-start}" in
 start) systemctl --user start ${unit}; printf '%s\\n' 'Opening Furby server logs. Ctrl+C closes this view; the server stays running.'; exec journalctl --user-unit ${unit} --lines 20 --follow ;;
 stop) exec systemctl --user stop ${unit} ;;
 restart) systemctl --user restart ${unit}; exec journalctl --user-unit ${unit} --lines 20 --follow ;;
 status) exec systemctl --user status --no-pager ${unit} ;;
 logs) exec journalctl --user-unit ${unit} --lines 50 --follow ;;
 foreground) if systemctl --user is-active --quiet ${unit}; then printf '%s\\n' 'Furby is already running. Use furby-assistant-2 stop before foreground mode.' >&2; exit 1; fi; exec ${foreground} ;;
 help|--help|-h) printf '%s\\n' 'furby-assistant-2 [start|stop|restart|status|logs|foreground]' 'Default: start the background server and show its logs.' ;;
 *) printf '%s\\n' 'Unknown command. Use furby-assistant-2 help.' >&2; exit 2 ;;
esac
`;
}

/** Creates only the requested user command; it never starts/stops a service or changes data. */
export function installLinuxTerminal(
  selection: BackendSelection,
  node: string,
  home: string,
  profile: { file: string; sharedTelegram?: boolean },
) {
  const text = linuxTerminalScript(selection, node, home, profile);
  let current = home;
  for (const part of ['.local', 'bin']) {
    current = path.join(current, part);
    if (!fs.existsSync(current)) fs.mkdirSync(current, { mode: 0o700 });
    const s = fs.lstatSync(current);
    if (
      !s.isDirectory() ||
      s.isSymbolicLink() ||
      s.mode & 0o022 ||
      (typeof process.getuid === 'function' && s.uid !== process.getuid())
    )
      throw Error('User launcher directory is unavailable');
  }
  const file = path.join(current, 'furby-assistant-2');
  let prior: fs.Stats | undefined;
  try {
    prior = fs.lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (prior) {
    const s = prior;
    if (
      !s.isFile() ||
      s.isSymbolicLink() ||
      s.nlink !== 1 ||
      s.mode & 0o022 ||
      (typeof process.getuid === 'function' && s.uid !== process.getuid()) ||
      !fs
        .readFileSync(file, 'utf8')
        .startsWith('#!/bin/sh\n# FurbyDataRoot=' + JSON.stringify(selection.physicalRoot) + '\n')
    )
      throw Error('Another launcher owns this command');
    if (fs.readFileSync(file, 'utf8') === text && s.mode & 0o100)
      return { command: file, installed: true, started: false };
  }
  const next = file + '.next',
    fd = fs.openSync(
      next,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
      0o700,
    );
  try {
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(next, file);
  syncDirectory(current);
  return { command: file, installed: true, started: false };
}
