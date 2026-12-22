import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

function readLock(file: string) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024)
      throw Error('Invalid ownership file');
    return JSON.parse(fs.readFileSync(fd, 'utf8')) as { pid: number; token: string };
  } finally {
    fs.closeSync(fd);
  }
}
/** Serialize stale-PID recovery as well as creation. An abandoned guard needs operator inspection. */
export function acquireProcessLock(
  root: string,
  namespace: 'poller' | 'telegram-channel' = 'poller',
) {
  if (!['poller', 'telegram-channel'].includes(namespace))
    throw Error('Unsupported process ownership namespace');
  for (const directory of [root, path.join(root, '.data')]) {
    if (!fs.existsSync(directory)) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink())
      throw Error('Process ownership directories cannot use symlinks');
  }
  const file = path.join(root, '.data', namespace + '.lock'),
    guard = path.join(root, '.data', namespace + '-guard.lock'),
    token = crypto.randomUUID();
  let guardFd: number;
  try {
    guardFd = fs.openSync(
      guard,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
      0o600,
    );
  } catch {
    throw Error(
      'Poller ownership is being inspected or its recovery guard was interrupted; inspect the guard before retrying',
    );
  }
  const identity = fs.fstatSync(guardFd);
  try {
    fs.writeFileSync(guardFd, JSON.stringify({ pid: process.pid, token }));
    fs.fsyncSync(guardFd);
    for (let attempt = 0; attempt < 2; attempt++)
      try {
        fs.writeFileSync(file, JSON.stringify({ pid: process.pid, token }), {
          flag: 'wx',
          mode: 0o600,
        });
        return () => {
          try {
            if (readLock(file).token === token) fs.unlinkSync(file);
          } catch {
            /* Never remove a replacement or unreadable ownership file. */
          }
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        let owner: { pid: number; token: string };
        try {
          owner = readLock(file);
        } catch {
          throw Error('Poller lock is unreadable; inspect it before starting another poller');
        }
        if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0 || typeof owner.token !== 'string')
          throw Error('Invalid poller lock; manual inspection required');
        try {
          process.kill(owner.pid, 0);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
            fs.unlinkSync(file);
            continue;
          }
          throw error;
        }
        throw Error(`A poller already owns this app directory (PID ${owner.pid}).`);
      }
    throw Error('Could not claim poller lock');
  } finally {
    fs.closeSync(guardFd);
    try {
      const current = fs.lstatSync(guard);
      if (current.ino === identity.ino && current.dev === identity.dev && !current.isSymbolicLink())
        fs.unlinkSync(guard);
    } catch {
      /* A replacement guard belongs to its operator. */
    }
  }
}
