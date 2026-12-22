import fs from 'node:fs';
import path from 'node:path';

export type DeletionFiles = {
  files: Array<{ path: string; dev: number; ino: number; bytes: number; mtimeMs: number }>;
  directories: Array<{ path: string; dev: number; ino: number }>;
};
type Owned = {
  artifactVersionIds: string[];
  appearanceIds: string[];
  voiceIds: string[];
  nativePaths: string[];
};
type Identity = { dev: number; ino: number };
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const MAX_FILES = 20_000,
  MAX_DIRECTORIES = 20_000;
const fail = () => Error('Minion deletion files changed or their ownership could not be verified');
const order = (a: { path: string }, b: { path: string }) =>
  a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
function relative(value: string) {
  if (
    typeof value !== 'string' ||
    !value ||
    value.includes('\0') ||
    path.isAbsolute(value) ||
    value.split('/').some((part) => !part || part === '.' || part === '..') ||
    path.posix.normalize(value) !== value
  )
    throw fail();
  return value;
}
function ids(values: string[]) {
  if (
    !Array.isArray(values) ||
    values.length > MAX_FILES ||
    values.some((value) => typeof value !== 'string' || !UUID.test(value))
  )
    throw fail();
  return [...new Set(values)];
}
function identity(stat: fs.Stats): Identity {
  if (
    !Number.isSafeInteger(stat.dev) ||
    stat.dev < 0 ||
    !Number.isSafeInteger(stat.ino) ||
    stat.ino <= 0
  )
    throw fail();
  return { dev: stat.dev, ino: stat.ino };
}
function matches(stat: fs.Stats, expected: Identity) {
  return stat.dev === expected.dev && stat.ino === expected.ino;
}
function setup(root: string, targets: string[]) {
  if (!path.isAbsolute(root) || path.resolve(root) !== root || fs.realpathSync(root) !== root)
    throw fail();
  const stat = fs.lstatSync(root);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw fail();
  const selected = ids(targets);
  if (!selected.length || selected.length !== targets.length || selected.length > 31) throw fail();
  const roots = selected.flatMap((id) => ['workspaces/' + id, '.data/sessions/app/' + id]);
  return { root, stat, roots };
}
type Context = ReturnType<typeof setup>;
/** Every existing parent is inspected, including when a later leaf is absent. No contents are read. */
function inspect(
  context: Context,
  name: string,
  expectedParents?: Map<string, Identity>,
): fs.Stats | undefined {
  relative(name);
  const rootNow = fs.lstatSync(context.root);
  if (
    !rootNow.isDirectory() ||
    rootNow.isSymbolicLink() ||
    !matches(rootNow, context.stat) ||
    fs.realpathSync(context.root) !== context.root
  )
    throw fail();
  let current = context.root;
  const parts = name.split('/');
  for (let n = 0; n < parts.length; n++) {
    current = path.join(current, parts[n]);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    if (
      stat.isSymbolicLink() ||
      stat.dev !== context.stat.dev ||
      fs.realpathSync(current) !== current
    )
      throw fail();
    identity(stat);
    const entry = parts.slice(0, n + 1).join('/');
    const expected = expectedParents?.get(entry);
    if (expected && !matches(stat, expected)) throw fail();
    if (n < parts.length - 1 && !stat.isDirectory()) throw fail();
    if (n === parts.length - 1) return stat;
  }
  throw fail();
}
function treePath(context: Context, name: string, directory: boolean) {
  return context.roots.some((root) => (directory && name === root) || name.startsWith(root + '/'));
}
function sharedPath(name: string) {
  const parts = name.split('/');
  if (parts.length !== 3 || parts[0] !== '.data') return undefined;
  const file = parts[2];
  if (parts[1] === 'artifacts') {
    const match = /^(.*)\.(blob|png)$/u.exec(file);
    if (match && UUID.test(match[1])) return { kind: 'artifact' as const, id: match[1] };
  }
  if (parts[1] === 'appearance-images') {
    const match = /^(.*)-(original|avatar)\.png$/u.exec(file);
    if (match && UUID.test(match[1])) return { kind: 'appearance' as const, id: match[1] };
  }
  if (parts[1] === 'voice' && file.endsWith('.wav') && UUID.test(file.slice(0, -4)))
    return { kind: 'voice' as const, id: file.slice(0, -4) };
  return undefined;
}
function sharedCandidates(owned: Pick<Owned, 'artifactVersionIds' | 'appearanceIds' | 'voiceIds'>) {
  return new Set([
    ...ids(owned.artifactVersionIds).flatMap((id) => [
      '.data/artifacts/' + id + '.blob',
      '.data/artifacts/' + id + '.png',
    ]),
    ...ids(owned.appearanceIds).flatMap((id) => [
      '.data/appearance-images/' + id + '-original.png',
      '.data/appearance-images/' + id + '-avatar.png',
    ]),
    ...ids(owned.voiceIds).map((id) => '.data/voice/' + id + '.wav'),
  ]);
}
function eachEntry(directory: string, read: (name: string) => void) {
  const handle = fs.opendirSync(directory);
  try {
    let entry;
    while ((entry = handle.readSync()) !== null) read(entry.name);
  } finally {
    handle.closeSync();
  }
}
function emptyDirectory(directory: string) {
  const handle = fs.opendirSync(directory);
  try {
    return handle.readSync() === null;
  } finally {
    handle.closeSync();
  }
}
function collect(context: Context, shared: Set<string>): DeletionFiles {
  const manifest: DeletionFiles = { files: [], directories: [] };
  const identities = new Set<string>();
  let bytes = 0;
  const add = (name: string, stat: fs.Stats, directory: boolean) => {
    const value = identity(stat),
      key = value.dev + ':' + value.ino;
    if (identities.has(key)) throw fail();
    identities.add(key);
    if (directory) {
      if (!stat.isDirectory() || manifest.directories.length >= MAX_DIRECTORIES) throw fail();
      manifest.directories.push({ path: name, ...value });
    } else {
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        !Number.isSafeInteger(stat.size) ||
        stat.size < 0 ||
        !Number.isFinite(stat.mtimeMs) ||
        manifest.files.length >= MAX_FILES ||
        !Number.isSafeInteger(bytes + stat.size)
      )
        throw fail();
      bytes += stat.size;
      manifest.files.push({ path: name, ...value, bytes: stat.size, mtimeMs: stat.mtimeMs });
    }
  };
  const pending = [...context.roots];
  while (pending.length) {
    const name = pending.pop()!,
      stat = inspect(context, name);
    if (!stat) continue;
    if (!stat.isDirectory()) throw fail();
    add(name, stat, true);
    eachEntry(path.join(context.root, name), (child) => {
      const entry = name + '/' + child,
        childStat = inspect(context, entry);
      if (!childStat) throw fail();
      if (childStat.isDirectory()) {
        if (pending.length + manifest.directories.length >= MAX_DIRECTORIES) throw fail();
        pending.push(entry);
      } else add(entry, childStat, false);
    });
    const after = inspect(context, name);
    if (
      !after ||
      !matches(after, stat) ||
      after.mtimeMs !== stat.mtimeMs ||
      after.ctimeMs !== stat.ctimeMs
    )
      throw fail();
  }
  for (const name of [...shared].sort()) {
    const stat = inspect(context, name);
    if (stat) add(name, stat, false);
  }
  manifest.files.sort(order);
  manifest.directories.sort(order);
  return manifest;
}
export function collectDeletionFiles(root: string, targets: string[], owned: Owned): DeletionFiles {
  const context = setup(root, targets),
    shared = sharedCandidates(owned);
  if (!Array.isArray(owned.nativePaths)) throw fail();
  for (const native of owned.nativePaths) {
    if (typeof native !== 'string' || native.includes('\0') || path.normalize(native) !== native)
      throw fail();
    const name = path.isAbsolute(native)
      ? path.relative(root, native).split(path.sep).join('/')
      : native;
    relative(name);
    if (
      !context.roots
        .filter((item) => item.startsWith('.data/'))
        .some((item) => name.startsWith(item + '/'))
    )
      throw fail();
    const stat = inspect(context, name);
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw fail();
  }
  return collect(context, shared);
}
function validate(context: Context, manifest: DeletionFiles) {
  if (
    !manifest ||
    !Array.isArray(manifest.files) ||
    !Array.isArray(manifest.directories) ||
    manifest.files.length > MAX_FILES ||
    manifest.directories.length > MAX_DIRECTORIES
  )
    throw fail();
  const names = new Set<string>(),
    shared = {
      artifactVersionIds: [] as string[],
      appearanceIds: [] as string[],
      voiceIds: [] as string[],
    };
  let bytes = 0;
  for (const [directory, entries] of [
    [false, manifest.files],
    [true, manifest.directories],
  ] as const) {
    for (const entry of entries) {
      const name = relative(entry.path);
      if (
        names.has(name) ||
        !Number.isSafeInteger(entry.dev) ||
        entry.dev !== context.stat.dev ||
        !Number.isSafeInteger(entry.ino) ||
        entry.ino <= 0
      )
        throw fail();
      names.add(name);
      if (directory) {
        if (!treePath(context, name, true)) throw fail();
      } else {
        const file = entry as DeletionFiles['files'][number];
        if (
          !Number.isSafeInteger(file.bytes) ||
          file.bytes < 0 ||
          !Number.isFinite(file.mtimeMs) ||
          !Number.isSafeInteger(bytes + file.bytes)
        )
          throw fail();
        bytes += file.bytes;
        if (!treePath(context, name, false)) {
          const kind = sharedPath(name);
          if (!kind) throw fail();
          if (kind.kind === 'artifact') shared.artifactVersionIds.push(kind.id);
          else if (kind.kind === 'appearance') shared.appearanceIds.push(kind.id);
          else shared.voiceIds.push(kind.id);
        }
      }
    }
  }
  const directoryNames = new Set(manifest.directories.map((entry) => entry.path));
  // Missing ancestors in a supplied manifest cannot authorize a tree whose identity was never reviewed.
  for (const entry of [...manifest.files, ...manifest.directories]) {
    let parent = path.posix.dirname(entry.path);
    while (treePath(context, parent, true)) {
      if (!directoryNames.has(parent)) throw fail();
      parent = path.posix.dirname(parent);
    }
  }
  return sharedCandidates(shared);
}
export function verifyDeletionFiles(
  root: string,
  targets: string[],
  manifest: DeletionFiles,
  options: { allowMissing?: boolean } = {},
): void {
  const context = setup(root, targets),
    shared = validate(context, manifest),
    current = collect(context, shared);
  for (const kind of ['files', 'directories'] as const) {
    const expected = new Map(manifest[kind].map((entry) => [entry.path, entry]));
    if (!options.allowMissing && current[kind].length !== expected.size) throw fail();
    for (const entry of current[kind]) {
      const prior = expected.get(entry.path);
      if (
        !prior ||
        prior.dev !== entry.dev ||
        prior.ino !== entry.ino ||
        (kind === 'files' &&
          ((prior as DeletionFiles['files'][number]).bytes !==
            (entry as DeletionFiles['files'][number]).bytes ||
            (prior as DeletionFiles['files'][number]).mtimeMs !==
              (entry as DeletionFiles['files'][number]).mtimeMs))
      )
        throw fail();
    }
  }
}
export function removeDeletionFiles(
  root: string,
  targets: string[],
  manifest: DeletionFiles,
  afterFile?: (path: string) => void,
): void {
  manifest = {
    files: manifest.files.map((file) => ({ ...file })),
    directories: manifest.directories.map((directory) => ({ ...directory })),
  };
  verifyDeletionFiles(root, targets, manifest, { allowMissing: true });
  const context = setup(root, targets);
  const parents = new Map<string, Identity>(
    manifest.directories.map((entry) => [entry.path, entry]),
  );
  // Shared namespace parents are kept, checked and never included in rmdir.
  for (const entry of manifest.files) {
    let parent = path.posix.dirname(entry.path);
    while (parent !== '.') {
      const stat = inspect(context, parent, parents);
      if (stat && !parents.has(parent)) parents.set(parent, identity(stat));
      parent = path.posix.dirname(parent);
    }
  }
  const expectedNames = new Set(
    [...manifest.files, ...manifest.directories].map((entry) => entry.path),
  );
  for (const file of manifest.files) {
    const stat = inspect(context, file.path, parents);
    if (!stat) continue;
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      !matches(stat, file) ||
      stat.size !== file.bytes ||
      stat.mtimeMs !== file.mtimeMs
    )
      throw fail();
    const parent = path.posix.dirname(file.path);
    if (treePath(context, parent, true))
      eachEntry(path.join(root, parent), (name) => {
        if (!expectedNames.has(parent + '/' + name)) throw fail();
      });
    try {
      fs.unlinkSync(path.join(root, file.path));
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code === 'ENOENT' &&
        !inspect(context, file.path, parents)
      )
        continue;
      throw error;
    }
    afterFile?.(file.path);
  }
  const directories = [...manifest.directories].sort(
    (a, b) => b.path.split('/').length - a.path.split('/').length || order(b, a),
  );
  for (const directory of directories) {
    const stat = inspect(context, directory.path, parents);
    if (!stat) continue;
    if (
      !stat.isDirectory() ||
      !matches(stat, directory) ||
      !emptyDirectory(path.join(root, directory.path))
    )
      throw fail();
    try {
      fs.rmdirSync(path.join(root, directory.path));
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code !== 'ENOENT' ||
        inspect(context, directory.path, parents)
      )
        throw error;
    }
  }
  verifyDeletionFiles(root, targets, manifest, { allowMissing: true });
}
