import fs from 'node:fs';
import path from 'node:path';

export const PROCESS_LOG_LIMITS = Object.freeze({ bytes: 4 * 1024 * 1024, archives: 3 });
const names = new Set([
  'runtime-events.jsonl',
  'backend-process.stdout.log',
  'backend-process.stderr.log',
]);
function regular(file) {
  try {
    const stat = fs.lstatSync(file);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.nlink !== 1 ||
      (typeof process.getuid === 'function' && stat.uid !== process.getuid())
    )
      throw Error('Unsafe generated log');
    return stat;
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

/** One synchronous writer, bounded generated logs only. No directory scan or history pruning. */
export function appendProcessLog(directory, name, value) {
  if (!names.has(name)) throw Error('Unknown generated log');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (fs.realpathSync(directory) !== path.resolve(directory))
    throw Error('Generated log directory contains a link');
  fs.chmodSync(directory, 0o700);
  const file = path.join(directory, name),
    bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
  let offset = 0;
  while (offset < bytes.length) {
    let size = regular(file)?.size ?? 0;
    if (size >= PROCESS_LOG_LIMITS.bytes) {
      for (let n = 1; n <= PROCESS_LOG_LIMITS.archives; n++) regular(file + '.' + n);
      const oldest = file + '.' + PROCESS_LOG_LIMITS.archives;
      if (fs.existsSync(oldest)) fs.unlinkSync(oldest);
      for (let n = PROCESS_LOG_LIMITS.archives - 1; n >= 1; n--)
        if (fs.existsSync(file + '.' + n)) fs.renameSync(file + '.' + n, file + '.' + (n + 1));
      fs.renameSync(file, file + '.1');
      size = 0;
    }
    const length = Math.min(bytes.length - offset, PROCESS_LOG_LIMITS.bytes - size);
    const fd = fs.openSync(
      file,
      fs.constants.O_WRONLY |
        fs.constants.O_APPEND |
        fs.constants.O_CREAT |
        fs.constants.O_NOFOLLOW,
      0o600,
    );
    try {
      const stat = fs.fstatSync(fd);
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        (typeof process.getuid === 'function' && stat.uid !== process.getuid())
      )
        throw Error('Unsafe generated log descriptor');
      fs.fchmodSync(fd, 0o600);
      let written = 0;
      while (written < length) {
        const count = fs.writeSync(fd, bytes, offset + written, length - written);
        if (count <= 0) throw Error('Generated log write failed');
        written += count;
      }
    } finally {
      fs.closeSync(fd);
    }
    offset += length;
  }
}
