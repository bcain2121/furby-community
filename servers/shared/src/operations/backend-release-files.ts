import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  BACKEND_RELEASE_LIMITS,
  BACKEND_CODE_PATHS,
  type BackendRelease,
} from './backend-release-contracts.js';
import type { SnapshotEntry } from './app-snapshot-contracts.js';
import { nativeFileWorker, requirePackageHost } from '../platform/host.js';

const environment = () =>
  Object.fromEntries(
    ['PATH', 'HOME', 'LANG']
      .filter((key) => process.env[key])
      .map((key) => [key, process.env[key]]),
  );
export async function gitRelease(repo: string, args: string[], signal?: AbortSignal) {
  return await new Promise<string>((resolve, reject) =>
    execFile(
      'git',
      ['--no-optional-locks', '-C', repo, ...args],
      {
        env: environment(),
        encoding: 'utf8',
        timeout: BACKEND_RELEASE_LIMITS.commandMs,
        maxBuffer: 16 * 1024 * 1024,
        signal,
      },
      (error, stdout) => (error ? reject(Error('Git release operation failed')) : resolve(stdout)),
    ),
  );
}
/** Select the shared backend subtree while retaining legacy-root release support. */
export async function backendSourceTree(repo: string, revision: string, signal?: AbortSignal) {
  const root = path.resolve(
    (await gitRelease(repo, ['rev-parse', '--show-toplevel'], signal)).trim(),
  );
  const nested =
    (
      await gitRelease(
        root,
        ['ls-tree', '--name-only', revision, '--', 'servers/shared/backend-runtime.json'],
        signal,
      )
    ).trim() === 'servers/shared/backend-runtime.json';
  const prefix = nested ? 'servers/shared/' : '';
  const projectRoot = fs.existsSync(path.join(root, 'servers/shared/package-lock.json'))
    ? path.join(root, 'servers/shared')
    : root;
  return {
    repo: root,
    projectRoot,
    prefix,
    tree: nested ? revision + ':servers/shared' : revision,
  };
}
export async function extractRelease(archive: string, target: string, signal?: AbortSignal) {
  await new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(Error('Cancelled'));
      return;
    }
    const worker = nativeFileWorker();
    const child = spawn(
      worker.executable,
      [
        '-I',
        '-S',
        fileURLToPath(new URL('../../scripts/backend-release-extract.py', import.meta.url)),
      ],
      { env: worker.environment, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    let output = '',
      failed = false;
    const abort = () => {
      failed = true;
      child.kill('SIGKILL');
    };
    signal?.addEventListener('abort', abort, { once: true });
    const timeout = setTimeout(abort, BACKEND_RELEASE_LIMITS.workerMs);
    timeout.unref();
    child.stdout.on('data', (chunk) => {
      output += chunk;
      if (output.length > 4096) abort();
    });
    child.stderr.on('data', () => {
      failed = true;
    });
    child.once('error', () => {
      failed = true;
    });
    child.stdin.on('error', () => {
      failed = true;
    });
    child.once('close', (code) => {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
      if (!failed && code === 0 && output.trim() === '{"ok":true}') resolve();
      else reject(Error('Runtime archive extraction failed'));
    });
    child.stdin.end(JSON.stringify({ archive, target }));
    if (signal?.aborted) abort();
  });
}
export function releaseMembers(entries: SnapshotEntry[]) {
  const names = new Map(entries.map((entry) => [entry.path, entry])),
    links = new Map<string, number>();
  for (const entry of entries)
    if (entry.kind === 'hardlink') links.set(entry.linkTo, (links.get(entry.linkTo) ?? 0) + 1);
  if (names.size !== entries.length) throw Error('Duplicate backend member');
  for (const entry of entries) {
    const top = entry.path.split('/')[0];
    if (top !== 'node_modules' && !BACKEND_CODE_PATHS.includes(top as any))
      throw Error('Unexpected backend member');
    let parent = path.posix.dirname(entry.path);
    while (parent !== '.') {
      if (names.get(parent)?.kind !== 'directory') throw Error('Invalid backend parent');
      parent = path.posix.dirname(parent);
    }
    if (
      entry.kind === 'hardlink' &&
      (names.get(entry.linkTo)?.kind !== 'file' ||
        entry.path.split('/')[0] !== 'node_modules' ||
        !entry.linkTo.startsWith('node_modules/'))
    )
      throw Error('Invalid backend hardlink');
    if (entry.kind === 'symlink') {
      if (!entry.path.startsWith('node_modules/') || path.posix.isAbsolute(entry.target))
        throw Error('Backend links must stay inside bundled dependencies');
      const target = path.posix.normalize(
        path.posix.join(path.posix.dirname(entry.path), entry.target),
      );
      if (!target.startsWith('node_modules/') || !names.has(target))
        throw Error('Backend link escapes its dependency tree');
    }
    if (entry.kind === 'file' && entry.links !== 1 + (links.get(entry.path) ?? 0))
      throw Error('Backend file has outside hardlinks');
  }
  for (const required of [
    'package.json',
    'package-lock.json',
    'backend-runtime.json',
    'node_modules/.package-lock.json',
  ])
    if (names.get(required)?.kind !== 'file') throw Error('Incomplete backend package');
  if (!['src/app/server.ts', 'src/app/server.js'].some((file) => names.get(file)?.kind === 'file'))
    throw Error('Incomplete backend entry point');
  return names;
}
export function dependencyLockMatches(lock: Buffer, installed: Buffer) {
  const source = JSON.parse(lock.toString('utf8')),
    copy = JSON.parse(installed.toString('utf8'));
  if (source.lockfileVersion !== 3 || copy.lockfileVersion !== 3)
    throw Error('Dependency lock format is unsupported');
  const expected = Object.entries(source.packages ?? {}).filter(([name]) =>
    name.startsWith('node_modules/'),
  );
  for (const name of Object.keys(copy.packages ?? {}))
    if (!source.packages[name])
      throw Error('Installed dependency inventory has an unlocked package');
  const supports = (values: string[] | undefined, value: string) =>
    !values ||
    (!values.includes('!' + value) &&
      (values.every((v) => v.startsWith('!')) || values.includes(value)));
  // A portable lock also contains generic optional descendants used exclusively
  // by foreign-target packages (for example Sharp's WASM wrapper). npm correctly
  // omits that whole branch. Shared or unproven optional entries remain required.
  const excluded = new Set(
    expected
      .filter(([_, entry]) => {
        const e = entry as any;
        return e.optional && (!supports(e.os, process.platform) || !supports(e.cpu, process.arch));
      })
      .map(([name]) => name),
  );
  const incoming = new Map<string, Set<string>>();
  for (const [parent, raw] of Object.entries(source.packages ?? {})) {
    const entry = raw as any,
      names = new Set(
        Object.keys({
          ...entry.dependencies,
          ...entry.optionalDependencies,
          ...entry.peerDependencies,
          ...(parent === '' ? entry.devDependencies : {}),
        }),
      );
    for (const name of names) {
      let folder = parent;
      for (;;) {
        const candidate = (folder ? folder + '/' : '') + 'node_modules/' + name;
        if (source.packages[candidate]) {
          const parents = incoming.get(candidate) ?? new Set<string>();
          parents.add(parent);
          incoming.set(candidate, parents);
          break;
        }
        if (!folder) break;
        const next = path.posix.dirname(folder);
        folder = next === '.' ? '' : next;
      }
    }
  }
  for (let changed = true; changed;) {
    changed = false;
    for (const [name, raw] of expected) {
      const entry = raw as any,
        parents = incoming.get(name);
      if (
        entry.optional &&
        !excluded.has(name) &&
        parents?.size &&
        [...parents].every((parent) => excluded.has(parent))
      ) {
        excluded.add(name);
        changed = true;
      }
    }
  }
  for (const [name, entry] of expected) {
    const actual = copy.packages[name],
      wanted = entry as {
        version?: string;
        resolved?: string;
        integrity?: string;
        link?: boolean;
        optional?: boolean;
        os?: string[];
        cpu?: string[];
      };
    if (!actual && excluded.has(name)) continue;
    if (
      !actual ||
      wanted.link ||
      actual.link ||
      wanted.version !== actual.version ||
      wanted.resolved !== actual.resolved ||
      wanted.integrity !== actual.integrity
    )
      throw Error('Installed dependencies do not match the committed lock');
  }
}
export function checkedNode(manifest?: Pick<BackendRelease, 'platform' | 'arch' | 'nodeAbi'>) {
  requirePackageHost(manifest);
}
