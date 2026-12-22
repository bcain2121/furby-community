import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { backendGenerationSchema, type BackendRelease } from './backend-release-contracts.js';
import { readPrivate, privateWrite, syncDirectory } from './app-snapshot-files.js';
import { assertNoRecoveryHold } from './recovery-hold.js';
import { assertRecoveryTransport } from './recovery-runtime.js';
import { databaseFacts } from './app-snapshot-database.js';

export const backendGenerationPath = (root: string) =>
  path.join(root, '.data/backend-generation.json');
export const CURRENT_BACKEND_GENERATION = 10;
export function readBackendGeneration(root: string) {
  const file = backendGenerationPath(root);
  try {
    fs.lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw Error('Runtime generation could not be inspected');
  }
  return backendGenerationSchema.parse(JSON.parse(readPrivate(file, 65536).toString('utf8')));
}
/** This declaration is a compatibility gate, not permission to lower a future reader floor. */
export function assertBackendGeneration(root: string, installationId?: string) {
  const generation = readBackendGeneration(root);
  if (
    generation &&
    (generation.minimumReaderGeneration > CURRENT_BACKEND_GENERATION ||
      (installationId && generation.installationId !== installationId))
  )
    throw Error('This installation requires a different supported backend generation');
  return generation;
}
/** Advance before committing data an older reader cannot understand. A later SQL rollback may
 * conservatively leave this floor advanced; it must never be lowered to make old code start. */
export function requireBackendGeneration(
  root: string,
  installationId: string,
  minimumReaderGeneration: 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10,
) {
  const prior = assertBackendGeneration(root, installationId);
  if (prior && prior.minimumReaderGeneration >= minimumReaderGeneration) return prior;
  const value = backendGenerationSchema.parse({
      format: 'furby-app-runtime-generation/v1',
      installationId,
      minimumReaderGeneration,
    }),
    file = backendGenerationPath(root),
    next = file + '.next';
  let staged = false;
  try {
    fs.lstatSync(next);
    staged = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (staged) {
    const saved = backendGenerationSchema.parse(
      JSON.parse(readPrivate(next, 65536).toString('utf8')),
    );
    if (
      saved.installationId !== installationId ||
      saved.minimumReaderGeneration !== minimumReaderGeneration
    )
      throw Error('Inspect interrupted backend reader-floor update');
  } else privateWrite(next, JSON.stringify(value) + '\n');
  fs.renameSync(next, file);
  syncDirectory(path.dirname(file));
  return value;
}
/** Offline facts do not grant startup or clear a hold. */
export function backendStateFacts(
  root: string,
  manifest: BackendRelease,
  ownedDatabase?: Database.Database,
) {
  const data = path.join(root, '.data'),
    file = path.join(data, 'furby-assistant.db');
  for (const [target, kind] of [
    [root, 'directory'],
    [data, 'directory'],
    [file, 'file'],
    [path.join(root, '.env'), 'file'],
  ]) {
    const stat = fs.lstatSync(target);
    if (
      stat.isSymbolicLink() ||
      !(kind === 'directory' ? stat.isDirectory() : stat.isFile()) ||
      (kind === 'file' && (stat.nlink !== 1 || stat.mode & 0o077)) ||
      (typeof process.getuid === 'function' && stat.uid !== process.getuid())
    )
      throw Error('Installation custody is unavailable');
  }
  const db =
    ownedDatabase ?? new Database(file, { readonly: true, fileMustExist: true, timeout: 500 });
  try {
    const facts = databaseFacts(db),
      version = (
        db.prepare('SELECT MAX(version) AS n FROM schema_migrations').get() as { n: number }
      ).n;
    if (!manifest.runtime.coreSchema.includes(version as 10 | 11))
      throw Error('This core schema needs a separately supported migration');
    const generation = assertBackendGeneration(root, facts.installationId);
    if (generation && generation.minimumReaderGeneration > manifest.runtime.stateGeneration)
      throw Error('Backend cannot read this installation generation');
    return {
      installationId: facts.installationId,
      coreSchema: version,
      stateGeneration: generation?.minimumReaderGeneration ?? 1,
    };
  } finally {
    if (!ownedDatabase) db.close();
  }
}
export function inspectBackendState(root: string, manifest: BackendRelease) {
  assertNoRecoveryHold(root);
  assertRecoveryTransport(root, true);
  return backendStateFacts(root, manifest);
}
