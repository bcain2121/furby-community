import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { automationCapacity, freeBytes, storageCapacity, usage } from './capacity.js';
import { NATIVE_CONTEXT_LIMITS } from '../app/native-checkpoints.js';
import { z } from 'zod';
import { acquireProcessLock } from './process-lock.js';
import { assertNoRecoveryHold } from './recovery-hold.js';
import { logicalDatabaseSha256 } from './recovery-state.js';
import { verifyAppSnapshot } from './app-snapshot.js';
import { readPrivate, sha256, syncDirectory } from './app-snapshot-files.js';

const itemSchema = z
  .object({
    runId: z.uuid(),
    attempt: z.string(),
    snapshot: z.string(),
    digest: z.string().regex(/^[a-f0-9]{64}$/),
    bytes: z.number().int().nonnegative(),
    allocatedBytes: z.number().int().nonnegative(),
    device: z.string(),
    inode: z.string(),
  })
  .strict();
export const retentionReviewSchema = z
  .object({
    format: z.literal('furby-native-retention/v1'),
    root: z.string(),
    installationId: z.uuid(),
    databaseSha256: z.string().regex(/^[a-f0-9]{64}$/),
    createdAt: z.iso.datetime(),
    items: z.array(itemSchema).max(10_000),
    inventory: z
      .object({
        files: z.number().int().nonnegative(),
        mutableFiles: z.number().int().nonnegative(),
        immutableFiles: z.number().int().nonnegative(),
        legacyFiles: z.number().int().nonnegative(),
        logicalBytes: z.number().int().nonnegative(),
        allocatedBytes: z.number().int().nonnegative(),
        parentReferences: z.number().int().nonnegative(),
      })
      .strict(),
    protected: z.record(z.string(), z.number().int().nonnegative()),
    logicalBytes: z.number().int().nonnegative(),
    allocatedBytes: z.number().int().nonnegative(),
  })
  .strict();
export type NativeRetentionReview = z.infer<typeof retentionReviewSchema>;
type Attempt = {
  run_id: string;
  state: string;
  attempt_path: string;
  snapshot_path: string;
  digest: string | null;
  run_status: string;
  claim_status: string | null;
};
const terminal = new Set(['completed', 'failed', 'cancelled', 'interrupted']);
const roots = (root: string) => ({ sourceRoot: root, sourcePhysicalRoot: root });
function installationRoot(value: string) {
  const root = path.resolve(value);
  for (const file of [root, path.join(root, '.data')]) {
    const stat = fs.lstatSync(file);
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      (typeof process.getuid === 'function' && stat.uid !== process.getuid())
    )
      throw Error('Installation custody is unavailable');
  }
  if (fs.realpathSync(root) !== root) throw Error('Use the physical installation path');
  return root;
}
function database(root: string, readonly: boolean) {
  const filename = path.join(root, '.data/furby-assistant.db'),
    stat = fs.lstatSync(filename);
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.nlink !== 1 ||
    stat.mode & 0o077 ||
    (typeof process.getuid === 'function' && stat.uid !== process.getuid())
  )
    throw Error('Database custody is unavailable');
  const db = new Database(filename, { readonly, fileMustExist: true, timeout: 500 });
  db.pragma('trusted_schema=OFF');
  return db;
}
function relative(root: string, filename: string) {
  const value = path.relative(root, filename).split(path.sep).join('/');
  if (
    !/^\.data\/sessions\/app\/[^/]+\/[^/]+\/(attempts|snapshots)\/[^/]+\.jsonl$/.test(value) ||
    path.resolve(root, value) !== filename
  )
    throw Error('Native file is outside the supported session tree');
  return value;
}
function nativeFile(root: string, value: string) {
  const filename = path.resolve(root, value);
  if (relative(root, filename) !== value) throw Error('Native path changed');
  let cursor = root;
  for (const part of value.split('/')) {
    cursor = path.join(cursor, part);
    if (fs.lstatSync(cursor).isSymbolicLink()) throw Error('Native paths cannot follow links');
  }
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (
      !stat.isFile() ||
      stat.nlink !== 1n ||
      stat.size > 64n * 1024n * 1024n ||
      stat.mode & 0o077n ||
      (typeof process.getuid === 'function' && stat.uid !== BigInt(process.getuid()))
    )
      throw Error('Native file custody is unavailable');
    const data = fs.readFileSync(fd);
    return {
      data,
      digest: sha256(data),
      bytes: Number(stat.size),
      allocatedBytes: Number(stat.blocks * 512n),
      device: String(stat.dev),
      inode: String(stat.ino),
    };
  } finally {
    fs.closeSync(fd);
  }
}
/** Native branch headers may refer to an older file independently of SQLite pointers. */
function parentReferences(root: string) {
  const referenced = new Set<string>(),
    pending = [path.join(root, '.data/sessions')];
  let count = 0;
  const inventory = {
    files: 0,
    mutableFiles: 0,
    immutableFiles: 0,
    legacyFiles: 0,
    logicalBytes: 0,
    allocatedBytes: 0,
    parentReferences: 0,
  };
  while (pending.length) {
    const directory = pending.pop()!;
    if (!fs.existsSync(directory)) continue;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (++count > 100_000) throw Error('Session reference inventory exceeds its limit');
      const file = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) throw Error('Inspect linked session paths before retention');
      if (entry.isDirectory()) pending.push(file);
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        try {
          const stat = fs.fstatSync(fd);
          inventory.files++;
          inventory.logicalBytes += stat.size;
          inventory.allocatedBytes += stat.blocks * 512;
          if (path.basename(directory) === 'attempts') inventory.mutableFiles++;
          else if (path.basename(directory) === 'snapshots') inventory.immutableFiles++;
          else inventory.legacyFiles++;
          const buffer = Buffer.alloc(65_536),
            length = fs.readSync(fd, buffer, 0, buffer.length, 0),
            end = buffer.subarray(0, length).indexOf(10);
          if (!length) continue;
          if (end < 0 && length === buffer.length)
            throw Error('Session header exceeds the reference inventory limit');
          const header = JSON.parse(buffer.subarray(0, end < 0 ? length : end).toString('utf8'));
          if (header.type !== 'session') throw Error('Session header is unavailable');
          if (header.parentSession !== undefined) {
            if (typeof header.parentSession !== 'string')
              throw Error('Session parent reference is unavailable');
            referenced.add(path.resolve(path.dirname(file), header.parentSession));
          }
        } finally {
          fs.closeSync(fd);
        }
      }
    }
  }
  inventory.parentReferences = referenced.size;
  return { referenced, inventory };
}
function attempts(db: Database.Database) {
  return db
    .prepare(
      `SELECT n.run_id,n.state,n.attempt_path,n.snapshot_path,n.digest,r.status AS run_status,c.status AS claim_status
  FROM app_native_attempts n JOIN app_runs r ON r.id=n.run_id LEFT JOIN app_work_claims c ON c.run_id=n.run_id ORDER BY n.run_id`,
    )
    .all() as Attempt[];
}
function referencedPaths(db: Database.Database) {
  return new Set([
    ...(db.prepare("SELECT path FROM app_context_heads WHERE path!=''").all() as { path: string }[]).map(
      (row) => row.path,
    ),
    ...(
      db
        .prepare('SELECT session_path AS path FROM app_threads WHERE session_path IS NOT NULL')
        .all() as { path: string }[]
    ).map((row) => row.path),
  ]);
}
function inspect(root: string, db: Database.Database): NativeRetentionReview {
  const { referenced: parents, inventory } = parentReferences(root),
    references = referencedPaths(db),
    rows = attempts(db),
    counts = new Map<string, number>();
  for (const row of rows)
    for (const file of [row.attempt_path, row.snapshot_path])
      if (file) counts.set(file, (counts.get(file) ?? 0) + 1);
  const items: NativeRetentionReview['items'] = [],
    protectedCounts: Record<string, number> = {};
  const keep = (reason: string) => {
    protectedCounts[reason] = (protectedCounts[reason] ?? 0) + 1;
  };
  for (const row of rows) {
    if (
      row.state !== 'published' ||
      !terminal.has(row.run_status) ||
      row.claim_status !== 'released'
    ) {
      keep('live-or-unpublished');
      continue;
    }
    if (!row.attempt_path && !row.snapshot_path) {
      keep('deleted-minion');
      continue;
    }
    if (row.attempt_path === row.snapshot_path) {
      keep('already-retained-on-snapshot');
      continue;
    }
    if (
      references.has(row.attempt_path) ||
      parents.has(row.attempt_path) ||
      counts.get(row.attempt_path) !== 1
    ) {
      keep('referenced-attempt');
      continue;
    }
    try {
      const attempt = relative(root, row.attempt_path),
        snapshot = relative(root, row.snapshot_path);
      if (
        !attempt.includes('/attempts/') ||
        !snapshot.includes('/snapshots/') ||
        path.dirname(path.dirname(attempt)) !== path.dirname(path.dirname(snapshot))
      ) {
        keep('unsupported-path');
        continue;
      }
      const original = nativeFile(root, attempt),
        saved = nativeFile(root, snapshot);
      if (
        original.digest !== row.digest ||
        saved.digest !== row.digest ||
        !original.data.equals(saved.data)
      ) {
        keep('different-or-unverified-content');
        continue;
      }
      items.push({
        runId: row.run_id,
        attempt,
        snapshot,
        digest: saved.digest,
        bytes: original.bytes,
        allocatedBytes: original.allocatedBytes,
        device: original.device,
        inode: original.inode,
      });
    } catch {
      keep('unavailable-or-unsupported-custody');
    }
  }
  const installation = db.prepare('SELECT id FROM app_installation').get() as { id: string };
  return retentionReviewSchema.parse({
    format: 'furby-native-retention/v1',
    root,
    installationId: installation.id,
    databaseSha256: logicalDatabaseSha256(db, roots(root)),
    createdAt: new Date().toISOString(),
    items,
    inventory,
    protected: protectedCounts,
    logicalBytes: items.reduce((sum, item) => sum + item.bytes, 0),
    allocatedBytes: items.reduce((sum, item) => sum + item.allocatedBytes, 0),
  });
}
/** Read-only report. Applying later rechecks all state under stopped-runtime ownership. */
export function reportNativeRetention(value: string) {
  const root = installationRoot(value),
    db = database(root, true);
  try {
    return db.transaction(() => inspect(root, db))();
  } finally {
    db.close();
  }
}

/**
 * Only terminal published rows alias their verified immutable snapshot. A new execution always
 * creates a fresh mutable attempt. Commit pointers before unlinking, so an interrupted cleanup
 * leaves at worst an extra unreferenced copy. The original exact review is also the resume journal.
 */
export async function applyNativeRetention(input: {
  root: string;
  review: string;
  reviewSha256: string;
  backup: string;
  onStage?: (stage: 'pointers-prepared' | 'pointers-committed' | 'file-removed') => void;
}) {
  const root = installationRoot(input.root),
    raw = readPrivate(input.review, 8 * 1024 * 1024);
  if (sha256(raw) !== input.reviewSha256) throw Error('Retention review checksum changed');
  const review = retentionReviewSchema.parse(JSON.parse(raw.toString('utf8')));
  if (review.root !== root) throw Error('Retention review belongs to another installation path');
  assertNoRecoveryHold(root);
  const backup = await verifyAppSnapshot(input.backup);
  if (backup.manifest.installationId !== review.installationId)
    throw Error('Recovery backup belongs to another installation');
  const saved = database(path.join(path.resolve(input.backup), 'payload'), true);
  try {
    if (
      logicalDatabaseSha256(saved, {
        sourceRoot: backup.manifest.sourceRoot,
        sourcePhysicalRoot: backup.manifest.sourcePhysicalRoot,
      }) !== review.databaseSha256
    )
      throw Error('Recovery backup does not match the reviewed state');
  } finally {
    saved.close();
  }
  const release = acquireProcessLock(root);
  let db: Database.Database | undefined;
  try {
    db = database(root, false);
    db.exec('BEGIN IMMEDIATE');
    const current = attempts(db),
      { referenced: parents } = parentReferences(root),
      references = referencedPaths(db),
      seen = new Set<string>();
    for (const item of review.items) {
      if (seen.has(item.runId) || seen.has(item.attempt))
        throw Error('Retention review contains duplicate entries');
      seen.add(item.runId);
      seen.add(item.attempt);
      const row = current.find((row) => row.run_id === item.runId),
        original = path.join(root, item.attempt),
        snapshot = path.join(root, item.snapshot);
      if (
        relative(root, original) !== item.attempt ||
        relative(root, snapshot) !== item.snapshot ||
        !item.attempt.includes('/attempts/') ||
        !item.snapshot.includes('/snapshots/') ||
        path.dirname(path.dirname(original)) !== path.dirname(path.dirname(snapshot))
      )
        throw Error('Retention path is invalid');
      if (
        !row ||
        row.state !== 'published' ||
        !terminal.has(row.run_status) ||
        row.claim_status !== 'released' ||
        row.snapshot_path !== snapshot ||
        row.digest !== item.digest ||
        ![original, snapshot].includes(row.attempt_path)
      )
        throw Error('Reviewed native state changed');
      if (
        references.has(original) ||
        parents.has(original) ||
        current.some(
          (other) =>
            other.run_id !== row.run_id &&
            (other.attempt_path === original || other.snapshot_path === original),
        )
      )
        throw Error('Reviewed attempt is still referenced');
      if (nativeFile(root, item.snapshot).digest !== item.digest)
        throw Error('Published snapshot changed');
      if (fs.existsSync(original)) {
        const found = nativeFile(root, item.attempt);
        if (
          found.digest !== item.digest ||
          found.bytes !== item.bytes ||
          found.device !== item.device ||
          found.inode !== item.inode
        )
          throw Error('Reviewed attempt changed');
      } else if (row.attempt_path !== snapshot)
        throw Error('Reviewed attempt disappeared before pointer publication');
    }
    // Resume permits only our pointer aliases; all other database content must still match.
    db.exec('SAVEPOINT retention_preimage');
    for (const item of review.items)
      db.prepare('UPDATE app_native_attempts SET attempt_path=? WHERE run_id=?').run(
        path.join(root, item.attempt),
        item.runId,
      );
    const before = logicalDatabaseSha256(db, roots(root));
    db.exec('ROLLBACK TO retention_preimage; RELEASE retention_preimage');
    if (before !== review.databaseSha256)
      throw Error('Installation changed since retention review');
    for (const item of review.items)
      db.prepare('UPDATE app_native_attempts SET attempt_path=snapshot_path WHERE run_id=?').run(
        item.runId,
      );
    input.onStage?.('pointers-prepared');
    db.exec('COMMIT');
    input.onStage?.('pointers-committed');
    let removedFiles = 0,
      logicalBytes = 0,
      allocatedBytes = 0;
    for (const item of review.items) {
      const original = path.join(root, item.attempt);
      if (!fs.existsSync(original)) continue;
      const found = nativeFile(root, item.attempt);
      if (
        found.digest !== item.digest ||
        found.device !== item.device ||
        found.inode !== item.inode
      )
        throw Error('Attempt changed after pointer publication; inspect the retained copy');
      fs.unlinkSync(original);
      syncDirectory(path.dirname(original));
      removedFiles++;
      logicalBytes += found.bytes;
      allocatedBytes += found.allocatedBytes;
      input.onStage?.('file-removed');
    }
    return {
      installationId: review.installationId,
      removedFiles,
      logicalBytes,
      allocatedBytes,
      physicalSpace:
        'Allocated file blocks; copy-on-write sharing and free-space changes are filesystem-dependent.',
    };
  } finally {
    if (db) {
      if (db.inTransaction) db.exec('ROLLBACK');
      db.close();
    }
    release();
  }
}

/** Read-only sizing, NOT an authorization to move or remove any snapshot.
 * Superseded snapshots remain referenced by backup/restore and audit receipts. */
export function reportCapacity(value: string, now = Date.now()) {
  const root = installationRoot(value),
    db = database(root, true);
  try {
    db.pragma('query_only=ON');
    db.pragma('temp_store=MEMORY');
    return db.transaction(() => {
      const { referenced, inventory } = parentReferences(root),
        heads = referencedPaths(db);
      const totals = {
        current: { count: 0, bytes: 0 },
        parent: { count: 0, bytes: 0 },
        historical: { count: 0, bytes: 0 },
        unclassified: 0,
      };
      let largestCurrent = 0;
      const seen = new Set<string>();
      for (const row of attempts(db)) {
        if (!row.snapshot_path || row.state !== 'published') continue;
        if (seen.has(row.snapshot_path)) {
          totals.unclassified++;
          continue;
        }
        seen.add(row.snapshot_path);
        try {
          const file = row.snapshot_path;
          if (!relative(root, file).includes('/snapshots/') || fs.realpathSync(file) !== file)
            throw Error();
          const stat = fs.lstatSync(file);
          if (
            !stat.isFile() ||
            stat.nlink !== 1 ||
            stat.mode & 0o077 ||
            (process.getuid && stat.uid !== process.getuid())
          )
            throw Error();
          const current = heads.has(file);
          if (!current && (!terminal.has(row.run_status) || row.claim_status !== 'released'))
            throw Error();
          const group = current
            ? totals.current
            : referenced.has(file)
              ? totals.parent
              : totals.historical;
          group.count++;
          group.bytes += stat.size;
          if (current) largestCurrent = Math.max(largestCurrent, stat.size);
        } catch {
          totals.unclassified++;
        }
      }
      return {
        observedAt: new Date(now).toISOString(),
        storage: storageCapacity(freeBytes(root), now),
        inventory,
        snapshots: totals,
        largestCurrent: usage(largestCurrent, NATIVE_CONTEXT_LIMITS.bytes, null),
        automation: automationCapacity(db, now),
      };
    })();
  } finally {
    db.close();
  }
}
