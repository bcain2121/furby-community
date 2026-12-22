import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import {
  snapshotManifestSchema,
  recoveryHoldSchema,
  validateSnapshotMembers,
  SNAPSHOT_EXCLUDES,
  type SnapshotManifest,
  type SnapshotEntry,
} from './app-snapshot-contracts.js';
import {
  snapshotFiles,
  cleanEntries,
  directory,
  freshDirectory,
  separate,
  privateWrite,
  readPrivate,
  fileSha256,
  sha256,
  same,
  syncDirectory,
} from './app-snapshot-files.js';
import {
  databaseFacts,
  verifyDatabaseFiles,
  relocateNativePointers,
  hasTable,
} from './app-snapshot-database.js';
import { acquireProcessLock } from './process-lock.js';
import { assertNoRecoveryHold, recoveryHoldPath } from './recovery-hold.js';

const DATABASE = '.data/furby-assistant.db';
export class SnapshotFailure extends Error {
  constructor(readonly stage: string) {
    super('Furby snapshot operation failed at ' + stage);
  }
}
const summary = (manifest: SnapshotManifest) => ({
  id: manifest.id,
  installationId: manifest.installationId,
  files: manifest.entries.filter((e) => e.kind !== 'directory').length,
  bytes: manifest.bytes,
  tables: Object.keys(manifest.database.rows).length,
  rows: Object.values(manifest.database.rows).reduce((a, b) => a + b, 0),
});
function ownedRoot(root: string) {
  const stat = fs.lstatSync(root);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (typeof process.getuid === 'function' && stat.uid !== process.getuid())
  )
    throw Error('Installation root custody is unavailable');
  const data = fs.lstatSync(path.join(root, '.data'));
  if (!data.isDirectory() || data.isSymbolicLink())
    throw Error('Installation data directory is unavailable');
}
function databaseCustody(root: string) {
  const stat = fs.lstatSync(path.join(root, DATABASE));
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.nlink !== 1 ||
    stat.mode & 0o077 ||
    (typeof process.getuid === 'function' && stat.uid !== process.getuid())
  )
    throw Error('Database custody is unavailable');
}
function openRead(file: string) {
  return new Database(file, { readonly: true, fileMustExist: true, timeout: 500 });
}
export async function verifySnapshotPayload(
  manifest: Pick<SnapshotManifest, 'entries'>,
  payload: string,
  output: string,
  signal?: AbortSignal,
) {
  const physical = cleanEntries(
    (await snapshotFiles({ operation: 'inventory', source: payload }, output, signal)).entries,
  );
  const expected = manifest.entries.filter((e) => e.kind === 'file' || e.kind === 'directory');
  if (physical.length !== expected.length) throw Error('Snapshot payload members changed');
  const actual = new Map(physical.map((e) => [e.path, e]));
  for (const entry of expected) {
    const found = actual.get(entry.path);
    if (
      found?.kind !== entry.kind ||
      (entry.kind === 'file' &&
        (found.kind !== 'file' ||
          entry.bytes !== found.bytes ||
          entry.sha256 !== found.sha256 ||
          found.links !== 1))
    )
      throw Error('Snapshot file digest changed');
  }
}

/** Quiesced installation capture. All staged bundles stay private, including on failure. */
export async function createAppSnapshot(input: {
  root: string;
  output: string;
  code?: SnapshotManifest['code'];
  signal?: AbortSignal;
  onStage?: (stage: 'captured' | 'verified') => void | Promise<void>;
}) {
  let stage = 'preflight',
    release: (() => void) | undefined,
    guard: Database.Database | undefined,
    source: Database.Database | undefined;
  try {
    if (input.signal?.aborted) throw Error('Cancelled');
    const root = directory(input.root);
    ownedRoot(root);
    databaseCustody(root);
    assertNoRecoveryHold(root);
    separate(root, input.output);
    const preliminary = openRead(path.join(root, DATABASE));
    try {
      databaseFacts(preliminary);
    } finally {
      preliminary.close();
    }
    stage = 'quiescence';
    release = acquireProcessLock(root);
    guard = new Database(path.join(root, DATABASE), { fileMustExist: true, timeout: 500 });
    guard.pragma('trusted_schema=OFF');
    guard.exec('BEGIN IMMEDIATE');
    source = openRead(path.join(root, DATABASE));
    const facts = databaseFacts(source);
    stage = 'capture';
    const output = freshDirectory(input.output),
      payload = path.join(output, 'payload');
    fs.mkdirSync(payload, { mode: 0o700 });
    fs.mkdirSync(path.join(payload, '.data'), { mode: 0o700 });
    privateWrite(path.join(output, 'incomplete'), 'Capture has not committed a manifest.');
    const copied = path.join(payload, DATABASE);
    const progress = await source.backup(copied, {
      progress() {
        if (input.signal?.aborted) throw Error('Cancelled');
        return 100;
      },
    });
    if (
      input.signal?.aborted ||
      !fs.existsSync(copied) ||
      progress.remainingPages !== 0 ||
      progress.totalPages < 1
    )
      throw Error('Database snapshot was not produced');
    fs.chmodSync(copied, 0o600);
    // A standalone bundle must not need mutable WAL/SHM sidecars on read-only verification.
    const normalized = new Database(copied, { fileMustExist: true });
    try {
      normalized.pragma('journal_mode=DELETE');
    } finally {
      normalized.close();
    }
    const initial = await snapshotFiles(
      { operation: 'inventory', source: root, target: payload, exclude: SNAPSHOT_EXCLUDES },
      path.join(output, 'before.private.json'),
      input.signal,
    );
    await input.onStage?.('captured');
    stage = 'stability';
    const after = await snapshotFiles(
      { operation: 'inventory', source: root, exclude: SNAPSHOT_EXCLUDES },
      path.join(output, 'after.private.json'),
      input.signal,
    );
    if (!same(initial, after)) throw Error('Installation files changed during capture');
    const dbStat = fs.lstatSync(copied, { bigint: true }),
      dbHash = fileSha256(copied),
      dbEntry: SnapshotEntry = {
        path: DATABASE,
        kind: 'file',
        mode: 0o600,
        mtimeNs: dbStat.mtimeNs.toString(),
        links: 1,
        bytes: Number(dbStat.size),
        sha256: dbHash,
      };
    const entries = [...cleanEntries(initial.entries), dbEntry].sort((a, b) =>
      a.path.localeCompare(b.path),
    );
    const manifest = snapshotManifestSchema.parse({
      format: 'furby-app-backup/v1',
      id: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
      sourceRoot: root,
      sourcePhysicalRoot: fs.realpathSync(root),
      installationId: facts.installationId,
      ownerId: facts.ownerId,
      code: input.code ?? { revision: null, dirty: null },
      database: {
        path: DATABASE,
        sha256: dbHash,
        schemaSha256: facts.schemaSha256,
        rows: facts.rows,
      },
      entries,
      bytes: initial.bytes + Number(dbStat.size),
      exclusions: SNAPSHOT_EXCLUDES,
      externalDependencies:
        'shared Pi auth/skills, Google CLI credentials and outside link/grant targets are not copied',
    });
    stage = 'references';
    const saved = openRead(copied);
    try {
      if (!same(databaseFacts(saved), facts)) throw Error('Database facts changed');
      verifyDatabaseFiles(saved, manifest, validateSnapshotMembers(manifest), payload);
    } finally {
      saved.close();
    }
    await verifySnapshotPayload(
      manifest,
      payload,
      path.join(output, 'checked.private.json'),
      input.signal,
    );
    fs.unlinkSync(path.join(output, 'checked.private.json'));
    fs.unlinkSync(path.join(output, 'before.private.json'));
    fs.unlinkSync(path.join(output, 'after.private.json'));
    fs.unlinkSync(path.join(output, 'incomplete'));
    const raw = JSON.stringify(manifest, null, 2) + '\n';
    privateWrite(path.join(output, 'manifest.sha256'), sha256(raw) + '\n');
    privateWrite(path.join(output, 'manifest.json'), raw);
    syncDirectory(output);
    await input.onStage?.('verified');
    return summary(manifest);
  } catch {
    throw new SnapshotFailure(stage);
  } finally {
    source?.close();
    if (guard) {
      if (guard.inTransaction) guard.exec('ROLLBACK');
      guard.close();
    }
    release?.();
  }
}

/** Verification never initializes a runtime, loads configuration or follows stored links. */
export async function verifyAppSnapshot(value: string, signal?: AbortSignal) {
  let stage = 'manifest';
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'furby-snapshot-inspect-'));
  fs.chmodSync(temporary, 0o700);
  try {
    if (signal?.aborted) throw Error('Cancelled');
    const root = directory(value),
      custody = fs.lstatSync(root);
    if (
      custody.mode & 0o077 ||
      (typeof process.getuid === 'function' && custody.uid !== process.getuid())
    )
      throw Error('Snapshot directory custody is unavailable');
    const names = fs.readdirSync(root).sort();
    if (!same(names, ['manifest.json', 'manifest.sha256', 'payload']))
      throw Error('Snapshot is incomplete or contains unexpected members');
    const raw = readPrivate(path.join(root, 'manifest.json'));
    if (
      sha256(raw) !== readPrivate(path.join(root, 'manifest.sha256'), 100).toString('utf8').trim()
    )
      throw Error('Manifest checksum changed');
    const manifest = snapshotManifestSchema.parse(JSON.parse(raw.toString('utf8'))),
      map = validateSnapshotMembers(manifest);
    if (!path.isAbsolute(manifest.sourceRoot) || !path.isAbsolute(manifest.sourcePhysicalRoot))
      throw Error('Snapshot source roots are invalid');
    stage = 'payload';
    const payload = directory(path.join(root, 'payload'));
    await verifySnapshotPayload(manifest, payload, path.join(temporary, 'payload.json'), signal);
    stage = 'database';
    const db = openRead(path.join(payload, DATABASE));
    try {
      const facts = databaseFacts(db);
      if (
        facts.installationId !== manifest.installationId ||
        facts.ownerId !== manifest.ownerId ||
        facts.schemaSha256 !== manifest.database.schemaSha256 ||
        !same(facts.rows, manifest.database.rows)
      )
        throw Error('Snapshot database metadata changed');
      verifyDatabaseFiles(db, manifest, map, payload);
    } finally {
      db.close();
    }
    return { manifest, manifestSha256: sha256(raw), summary: summary(manifest) };
  } catch {
    throw new SnapshotFailure(stage);
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

/** Restore only to an absent root. A hold is durable before any source data is copied. */
export async function restoreAppSnapshot(input: {
  bundle: string;
  output: string;
  signal?: AbortSignal;
  onStage?: (stage: 'held') => void | Promise<void>;
}) {
  let stage = 'preflight';
  try {
    const bundle = directory(input.bundle);
    separate(bundle, input.output);
    const verified = await verifyAppSnapshot(bundle, input.signal);
    if (input.signal?.aborted) throw Error('Cancelled');
    stage = 'destination';
    const target = freshDirectory(input.output);
    fs.mkdirSync(path.join(target, '.data'), { mode: 0o700 });
    const id = crypto.randomUUID(),
      hold = {
        version: 1,
        id,
        phase: 'copying',
        sourceSnapshotId: verified.manifest.id,
        sourceManifestSha256: verified.manifestSha256,
        targetRoot: target,
        installationId: verified.manifest.installationId,
        createdAt: new Date().toISOString(),
      };
    privateWrite(recoveryHoldPath(target), JSON.stringify(hold) + '\n');
    stage = 'restore-files';
    const temporary = path.join(target, '.data', 'restore-result.private.json'),
      frozen = path.join(target, '.data', 'restore-manifest.private.json');
    privateWrite(frozen, JSON.stringify(verified.manifest));
    await input.onStage?.('held');
    await snapshotFiles(
      { operation: 'restore', source: path.join(bundle, 'payload'), target, manifest: frozen },
      temporary,
      input.signal,
    );
    fs.unlinkSync(temporary);
    fs.unlinkSync(frozen);
    stage = 'relocation';
    const db = new Database(path.join(target, DATABASE), { fileMustExist: true, timeout: 500 });
    let paths: ReturnType<typeof relocateNativePointers>;
    try {
      db.pragma('trusted_schema=OFF');
      db.pragma('journal_mode=DELETE');
      paths = db
        .transaction(() => relocateNativePointers(db, verified.manifest, target))
        .immediate();
      const facts = databaseFacts(db);
      if (
        !same(facts.rows, verified.manifest.database.rows) ||
        facts.schemaSha256 !== verified.manifest.database.schemaSha256
      )
        throw Error('Restore changed canonical records');
      verifyDatabaseFiles(
        db,
        { ...verified.manifest, sourceRoot: target, sourcePhysicalRoot: fs.realpathSync(target) },
        validateSnapshotMembers(verified.manifest),
        target,
      );
    } finally {
      db.close();
    }
    const complete = {
      ...hold,
      phase: 'held',
      restoredAt: new Date().toISOString(),
      relocatedPaths: paths,
      restoredDatabaseSha256: fileSha256(path.join(target, DATABASE)),
      automaticWork: 'not-started',
      activation: 'offline recovery review still required',
    };
    const next = recoveryHoldPath(target) + '.next';
    privateWrite(next, JSON.stringify(complete, null, 2) + '\n');
    fs.renameSync(next, recoveryHoldPath(target));
    syncDirectory(path.join(target, '.data'));
    return { ...verified.summary, recoveryId: id, held: true, target };
  } catch {
    throw new SnapshotFailure(stage);
  }
}

// A killed transaction can leave a non-hot journal before page spill. Only an actual owned
// SQLite writer may settle that state; the original DB digest and integrity must still match.
export function inspectHeldRecovery(value: string, quiesced?: Database.Database) {
  let db: Database.Database | undefined;
  try {
    const root = directory(value);
    ownedRoot(root);
    const guarded =
      quiesced?.inTransaction &&
      !quiesced.readonly &&
      fs.realpathSync(quiesced.name) === fs.realpathSync(path.join(root, DATABASE));
    const hold = recoveryHoldSchema.parse(
      JSON.parse(readPrivate(recoveryHoldPath(root), 65536).toString('utf8')),
    );
    if (
      hold.phase !== 'held' ||
      fs.realpathSync(hold.targetRoot) !== fs.realpathSync(root) ||
      fileSha256(path.join(root, DATABASE)) !== hold.restoredDatabaseSha256 ||
      (guarded ? ['-wal', '-shm'] : ['-wal', '-shm', '-journal']).some((suffix) =>
        fs.existsSync(path.join(root, DATABASE) + suffix),
      )
    )
      throw Error('Recovered state changed after restore');
    db = guarded ? quiesced : openRead(path.join(root, DATABASE));
    const facts = databaseFacts(db!);
    if (facts.installationId !== hold.installationId) throw Error('Recovery installation changed');
    const count = (table: string, where: string) =>
      hasTable(db!, table)
        ? (
            db!.prepare(`SELECT count(*) AS n FROM "${table}" WHERE ${where}`).get() as {
              n: number;
            }
          ).n
        : 0;
    return {
      recoveryId: hold.id,
      sourceSnapshotId: hold.sourceSnapshotId,
      installationId: hold.installationId,
      held: true,
      rows: Object.values(facts.rows).reduce((a, b) => a + b, 0),
      pendingRuns: count('app_runs', "status IN ('queued','running','cancel_requested')"),
      activeSchedules: count('app_schedules', "status='active'"),
      activeWatches: count('app_watches', "status='active'"),
      pairedDevices: count('app_devices', "status='active'"),
      pendingReturns: count('app_coordination', "status IN ('pending','queued')"),
      activation: 'exact offline recovery review required; runtime startup stays blocked',
    };
  } catch {
    throw new SnapshotFailure('recovery-inspection');
  } finally {
    if (db !== quiesced) db?.close();
  }
}
