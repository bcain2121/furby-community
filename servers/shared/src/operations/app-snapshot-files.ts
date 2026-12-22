import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { SNAPSHOT_LIMITS, type SnapshotEntry } from './app-snapshot-contracts.js';
import { nativeFileWorker } from '../platform/host.js';

export const sha256 = (value: Buffer | string) =>
  crypto.createHash('sha256').update(value).digest('hex');
export const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
export function privateWrite(filename: string, value: string | Buffer) {
  const fd = fs.openSync(
    filename,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
    0o600,
  );
  try {
    fs.writeFileSync(fd, value);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  syncDirectory(path.dirname(filename));
}
export function syncDirectory(directory: string) {
  const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
export function readPrivate(filename: string, maximum = SNAPSHOT_LIMITS.manifestBytes) {
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size > maximum ||
      stat.mode & 0o077 ||
      (typeof process.getuid === 'function' && stat.uid !== process.getuid())
    )
      throw Error('Snapshot metadata is unavailable');
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
export function fileSha256(filename: string) {
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > SNAPSHOT_LIMITS.fileBytes)
      throw Error('Snapshot file is unavailable');
    const hash = crypto.createHash('sha256'),
      buffer = Buffer.alloc(1024 * 1024);
    for (let read; (read = fs.readSync(fd, buffer)) > 0;) hash.update(buffer.subarray(0, read));
    return hash.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}
export function freshDirectory(value: string) {
  const requested = path.resolve(value),
    parent = fs.realpathSync(path.dirname(requested)),
    target = path.join(parent, path.basename(requested));
  fs.mkdirSync(target, { mode: 0o700 });
  fs.chmodSync(target, 0o700);
  syncDirectory(parent);
  return requested;
}
export function directory(value: string) {
  const target = path.resolve(value);
  const stat = fs.lstatSync(target);
  if (stat.isSymbolicLink() || !stat.isDirectory())
    throw Error('Snapshot root must be a real directory');
  return target;
}
export function separate(a: string, b: string) {
  const one = fs.realpathSync(a),
    two = fs.realpathSync(path.dirname(path.resolve(b))) + path.sep + path.basename(b);
  for (const [root, value] of [
    [one, two],
    [two, one],
  ]) {
    const relative = path.relative(root, value);
    if (
      !relative ||
      (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))
    )
      throw Error('Snapshot source and destination must be separate trees');
  }
  for (let directory = path.dirname(two); ; directory = path.dirname(directory)) {
    if (fs.existsSync(path.join(directory, '.git'))) {
      const env = Object.fromEntries(
        ['PATH', 'HOME', 'LANG']
          .filter((key) => process.env[key])
          .map((key) => [key, process.env[key]]),
      );
      try {
        execFileSync(
          'git',
          [
            '--no-optional-locks',
            '-C',
            directory,
            'check-ignore',
            '--quiet',
            '--no-index',
            '--',
            path.join(two, 'furby-private-state'),
          ],
          { env, stdio: 'ignore', timeout: 5000 },
        );
      } catch {
        throw Error('Private state destinations must be outside Git or in an ignored directory');
      }
      break;
    }
    if (path.dirname(directory) === directory) break;
  }
}

type RawEntry = SnapshotEntry & { identity?: unknown };
export async function snapshotFiles(
  request: {
    operation: 'inventory' | 'restore';
    source: string;
    target?: string;
    exclude?: readonly string[];
    manifest?: string;
  },
  output: string,
  signal?: AbortSignal,
) {
  if (signal?.aborted) throw Error('Snapshot file operation was cancelled');
  const worker = nativeFileWorker();
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      worker.executable,
      ['-I', '-S', fileURLToPath(new URL('../../scripts/app-snapshot-files.py', import.meta.url))],
      { env: worker.environment, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    let text = '',
      failed = false;
    const abort = () => {
      failed = true;
      child.kill('SIGKILL');
    };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    const timeout = setTimeout(() => {
      failed = true;
      child.kill('SIGKILL');
    }, SNAPSHOT_LIMITS.workerMs);
    timeout.unref();
    child.stdout.on('data', (chunk: Buffer) => {
      if (text.length + chunk.length > 4096) {
        failed = true;
        child.kill('SIGKILL');
      } else text += chunk.toString();
    });
    child.stderr.on('data', () => {
      failed = true;
    });
    child.once('error', () => {
      failed = true;
    });
    child.once('close', (code) => {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
      if (!failed && code === 0 && text.trim() === '{"ok":true}') resolve();
      else reject(Error('Snapshot file operation failed; no file contents or paths were logged'));
    });
    child.stdin.on('error', () => {
      failed = true;
    });
    child.stdin.end(JSON.stringify({ ...request, output }));
  });
  return JSON.parse(readPrivate(output).toString('utf8')) as { entries: RawEntry[]; bytes: number };
}
export function cleanEntries(entries: RawEntry[]): SnapshotEntry[] {
  return entries.map(({ identity: _, ...entry }) => entry as SnapshotEntry);
}
