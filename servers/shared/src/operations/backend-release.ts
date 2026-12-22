import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { snapshotEntrySchema, type SnapshotEntry } from './app-snapshot-contracts.js';
import {
  BACKEND_CODE_PATHS,
  BACKEND_RELEASE_LIMITS,
  backendRuntimeSchema,
  backendReleaseSchema,
  type BackendRelease,
} from './backend-release-contracts.js';
import {
  gitRelease,
  extractRelease,
  dependencyLockMatches,
  releaseMembers,
  checkedNode,
  backendSourceTree,
} from './backend-release-files.js';
import { compileBackend, BackendCompileFailure } from './backend-compile.js';
import {
  directory,
  separate,
  freshDirectory,
  privateWrite,
  readPrivate,
  fileSha256,
  snapshotFiles,
  cleanEntries,
  same,
  sha256,
  syncDirectory,
} from './app-snapshot-files.js';

export class BackendReleaseFailure extends Error {
  constructor(readonly stage: string) {
    super('Backend package operation failed at ' + stage);
  }
}
const summary = (manifest: BackendRelease) => ({
  releaseId: manifest.id,
  sourceCommit: manifest.sourceCommit,
  files: manifest.entries.length,
  bytes: manifest.bytes,
  platform: manifest.platform,
  arch: manifest.arch,
  nodeAbi: manifest.nodeAbi,
  stateGeneration: manifest.runtime.stateGeneration,
});
function disposable() {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'furby-backend-package-'));
  fs.chmodSync(temporary, 0o700);
  return temporary;
}
async function inventory(root: string, temporary: string, signal?: AbortSignal) {
  return await snapshotFiles(
    {
      operation: 'inventory',
      source: root,
      exclude: ['backend-release.json', 'backend-release.sha256'],
    },
    path.join(temporary, crypto.randomUUID() + '.json'),
    signal,
  );
}
const fileView = (entries: SnapshotEntry[]) =>
  entries.map((entry) =>
    entry.kind === 'directory'
      ? { path: entry.path, kind: entry.kind, mode: entry.mode }
      : entry.kind === 'symlink'
        ? { path: entry.path, kind: entry.kind, target: entry.target }
        : entry.kind === 'hardlink'
          ? {
              path: entry.path,
              kind: entry.kind,
              mode: entry.mode,
              mtimeNs: entry.mtimeNs,
              linkTo: entry.linkTo,
            }
          : {
              path: entry.path,
              kind: entry.kind,
              mode: entry.mode,
              mtimeNs: entry.mtimeNs,
              links: entry.links,
              bytes: entry.bytes,
              sha256: entry.sha256,
            },
  );
async function probe(root: string, temporary: string, signal?: AbortSignal) {
  const compiled = backendRuntimeSchema
    .parse(JSON.parse(fs.readFileSync(path.join(root, 'backend-runtime.json'), 'utf8')))
    .entryPoint.endsWith('.js');
  const script = `import fs from 'node:fs';import path from 'node:path';import Database from 'better-sqlite3';import sharp from 'sharp';import {SessionManager} from '@earendil-works/pi-coding-agent';const db=new Database(':memory:');if(db.prepare('SELECT 1 AS n').get().n!==1||!sharp.versions.vips||typeof SessionManager.open!=='function')throw Error();db.close();for(const name of ['better-sqlite3','sharp','@earendil-works/pi-coding-agent',...${compiled ? '[]' : "['tsx/esm']"}])if(!import.meta.resolve(name).startsWith(new URL('./node_modules/',import.meta.url).href))throw Error();console.log('ready');`;
  await new Promise<void>((resolve, reject) =>
    execFile(
      process.execPath,
      [...(compiled ? [] : ['--import', 'tsx/esm']), '--input-type=module', '-e', script],
      {
        cwd: root,
        env: {
          PATH: '/usr/bin:/bin',
          HOME: temporary,
          FURBY_ROOT_DIR: temporary,
          PI_AGENT_DIR: path.join(temporary, '.pi'),
          PI_AUTH_PATH: path.join(temporary, '.pi/auth.json'),
        },
        encoding: 'utf8',
        timeout: BACKEND_RELEASE_LIMITS.commandMs,
        maxBuffer: 4096,
        signal,
      },
      (error, stdout, stderr) =>
        error || stderr.trim() || stdout.trim() !== 'ready'
          ? reject(Error('Bundled native dependencies did not pass their load probe'))
          : resolve(),
    ),
  );
}
/** Capture committed runtime code and matching installed dependencies; never copy checkout state or auth. */
export async function createBackendRelease(input: {
  repo: string;
  ref: string;
  output: string;
  dependencies?: string;
  dependencyLock?: string;
  compile?: boolean;
  signal?: AbortSignal;
  onStage?: (stage: 'code' | 'dependencies' | 'sealed') => void | Promise<void>;
}) {
  let stage = 'package-preflight';
  const temporary = disposable();
  try {
    checkedNode();
    const requested = directory(input.repo);
    if (input.signal?.aborted) throw Error('Cancelled');
    const revision = (
      await gitRelease(
        requested,
        ['rev-parse', '--verify', '--end-of-options', input.ref + '^{commit}'],
        input.signal,
      )
    ).trim();
    if (!/^[a-f0-9]{40}$/u.test(revision)) throw Error('Git revision is not a commit');
    const source = await backendSourceTree(requested, revision, input.signal),
      repo = directory(source.repo),
      dependencies = directory(input.dependencies ?? path.join(source.projectRoot, 'node_modules'));
    let runtime = backendRuntimeSchema.parse(
      JSON.parse(
        await gitRelease(
          repo,
          ['show', revision + ':' + source.prefix + 'backend-runtime.json'],
          input.signal,
        ),
      ),
    );
    const lock = await gitRelease(
      repo,
      ['show', revision + ':' + source.prefix + 'package-lock.json'],
      input.signal,
    );
    const installedLock = fs.readFileSync(
      input.dependencyLock ?? path.join(source.projectRoot, 'package-lock.json'),
    );
    if (sha256(installedLock) !== sha256(lock))
      throw Error('Select dependencies from this committed lock');
    dependencyLockMatches(
      installedLock,
      fs.readFileSync(path.join(dependencies, '.package-lock.json')),
    );
    // Git exports only committed allowlisted paths, so ignored packages may live under repo/.data.
    // The dependency tree must remain separate from its destination to avoid recursive copying.
    separate(dependencies, input.output);
    const output = freshDirectory(input.output);
    privateWrite(path.join(output, 'incomplete'), 'Package manifest has not committed.');
    stage = 'package-code';
    const archive = path.join(temporary, 'code.tar');
    await gitRelease(
      repo,
      [
        'archive',
        '--format=tar',
        '--output=' + archive,
        source.tree,
        '--',
        ...(
          await gitRelease(
            repo,
            ['ls-tree', '--name-only', source.tree, '--', ...BACKEND_CODE_PATHS],
            input.signal,
          )
        )
          .trim()
          .split('\n')
          .filter(Boolean),
      ],
      input.signal,
    );
    fs.unlinkSync(path.join(output, 'incomplete'));
    await extractRelease(archive, output, input.signal);
    await input.onStage?.('code');
    stage = 'package-dependencies';
    const payload = path.join(temporary, 'dependency-payload');
    fs.mkdirSync(payload, { mode: 0o700 });
    const before = await snapshotFiles(
      { operation: 'inventory', source: dependencies, target: payload },
      path.join(temporary, 'dependencies-before.json'),
      input.signal,
    );
    const after = await snapshotFiles(
      { operation: 'inventory', source: dependencies },
      path.join(temporary, 'dependencies-after.json'),
      input.signal,
    );
    if (!same(before, after)) throw Error('Installed dependencies changed during capture');
    const entries = cleanEntries(before.entries).map((e) => snapshotEntrySchema.parse(e));
    const prefixed: SnapshotEntry[] = [
      { path: 'node_modules', kind: 'directory', mode: 0o700, mtimeNs: '0' },
      ...entries.map(
        (e) =>
          ({
            ...e,
            path: 'node_modules/' + e.path,
            ...(e.kind === 'hardlink' ? { linkTo: 'node_modules/' + e.linkTo } : {}),
          }) as SnapshotEntry,
      ),
    ];
    // Include the already checked code paths only to validate dependency members/links as one tree.
    const code = cleanEntries((await inventory(output, temporary, input.signal)).entries);
    releaseMembers([...code, ...prefixed]);
    const frozen = path.join(temporary, 'dependencies-manifest.json');
    privateWrite(frozen, JSON.stringify({ entries }));
    fs.mkdirSync(path.join(output, 'node_modules'), { mode: 0o700 });
    await snapshotFiles(
      {
        operation: 'restore',
        source: payload,
        target: path.join(output, 'node_modules'),
        manifest: frozen,
      },
      path.join(temporary, 'dependencies-restored.json'),
      input.signal,
    );
    await input.onStage?.('dependencies');
    if (input.compile !== false && fs.existsSync(path.join(output, 'tsconfig.backend.json'))) {
      stage = 'package-compilation';
      await compileBackend(output, temporary, input.signal);
      runtime = { ...runtime, entryPoint: 'src/app/server.js' };
      privateWrite(
        path.join(output, 'backend-runtime.json.next'),
        JSON.stringify(runtime, null, 2) + '\n',
      );
      fs.renameSync(
        path.join(output, 'backend-runtime.json.next'),
        path.join(output, 'backend-runtime.json'),
      );
      const packageFile = path.join(output, 'package.json'),
        pkg = JSON.parse(fs.readFileSync(packageFile, 'utf8'));
      pkg.main = 'src/index.js';
      for (const [name, command] of Object.entries(pkg.scripts ?? {}))
        if (typeof command === 'string' && command.includes('src/'))
          pkg.scripts[name] = command
            .replace('--import tsx/esm ', '')
            .replace(/(src\/[a-z0-9/_-]+)\.ts\b/giu, '$1.js');
      privateWrite(packageFile + '.next', JSON.stringify(pkg, null, 2) + '\n');
      fs.renameSync(packageFile + '.next', packageFile);
    }
    stage = 'package-validation';
    await probe(output, temporary, input.signal);
    const actual = cleanEntries((await inventory(output, temporary, input.signal)).entries);
    releaseMembers(actual);
    const manifest = backendReleaseSchema.parse({
      format: 'furby-backend-package/v1',
      id: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
      sourceCommit: revision,
      packageLockSha256: sha256(lock),
      runtime,
      platform: process.platform,
      arch: process.arch,
      node: process.versions.node,
      nodeAbi: process.versions.modules,
      entries: actual,
      bytes: actual.reduce((n, e) => n + (e.kind === 'file' ? e.bytes : 0), 0),
    });
    if (fileSha256(path.join(output, 'package-lock.json')) !== manifest.packageLockSha256)
      throw Error('Archived dependency lock changed');
    const raw = JSON.stringify(manifest, null, 2) + '\n';
    if (Buffer.byteLength(raw) > BACKEND_RELEASE_LIMITS.manifestBytes)
      throw Error('Package manifest exceeds its limit');
    privateWrite(path.join(output, 'backend-release.sha256'), sha256(raw) + '\n');
    privateWrite(path.join(output, 'backend-release.json'), raw);
    syncDirectory(output);
    await input.onStage?.('sealed');
    return { ...summary(manifest), manifestSha256: sha256(raw) };
  } catch (error) {
    throw new BackendReleaseFailure(
      error instanceof BackendCompileFailure
        ? stage + '-' + error.reason + (error.codes.length ? '-' + error.codes.join('-') : '')
        : stage,
    );
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

export async function verifyBackendRelease(value: string, signal?: AbortSignal) {
  let stage = 'package-manifest';
  const temporary = disposable();
  try {
    const root = directory(value),
      stat = fs.lstatSync(root);
    if (
      stat.mode & 0o077 ||
      (typeof process.getuid === 'function' && stat.uid !== process.getuid())
    )
      throw Error('Backend package custody is unavailable');
    const raw = readPrivate(
        path.join(root, 'backend-release.json'),
        BACKEND_RELEASE_LIMITS.manifestBytes,
      ),
      digest = sha256(raw);
    if (
      readPrivate(path.join(root, 'backend-release.sha256'), 100).toString('utf8').trim() !== digest
    )
      throw Error('Backend manifest checksum changed');
    const manifest = backendReleaseSchema.parse(JSON.parse(raw.toString('utf8')));
    checkedNode(manifest);
    releaseMembers(manifest.entries);
    if (
      manifest.entries.reduce((n, e) => n + (e.kind === 'file' ? e.bytes : 0), 0) !== manifest.bytes
    )
      throw Error('Backend byte count changed');
    stage = 'package-files';
    const actual = cleanEntries((await inventory(root, temporary, signal)).entries);
    releaseMembers(actual);
    if (!same(fileView(actual), fileView(manifest.entries)))
      throw Error('Backend code/dependencies changed');
    if (
      fileSha256(path.join(root, 'package-lock.json')) !== manifest.packageLockSha256 ||
      !same(
        backendRuntimeSchema.parse(
          JSON.parse(fs.readFileSync(path.join(root, 'backend-runtime.json'), 'utf8')),
        ),
        manifest.runtime,
      )
    )
      throw Error('Backend runtime declaration changed');
    dependencyLockMatches(
      fs.readFileSync(path.join(root, 'package-lock.json')),
      fs.readFileSync(path.join(root, 'node_modules/.package-lock.json')),
    );
    if (
      !manifest.entries.some(
        (entry) => entry.path === manifest.runtime.entryPoint && entry.kind === 'file',
      )
    )
      throw Error('Declared backend entry point is absent');
    stage = 'package-probe';
    await probe(root, temporary, signal);
    return {
      manifest,
      manifestSha256: digest,
      summary: { ...summary(manifest), manifestSha256: digest },
    };
  } catch {
    throw new BackendReleaseFailure(stage);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}
