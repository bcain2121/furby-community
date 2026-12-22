import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import { z } from 'zod';
import { verifyAppSnapshot, inspectHeldRecovery, SnapshotFailure } from './app-snapshot.js';
import { recoveryHoldSchema, type SnapshotManifest } from './app-snapshot-contracts.js';
import {
  directory,
  separate,
  privateWrite,
  readPrivate,
  sha256,
  same,
  syncDirectory,
} from './app-snapshot-files.js';
import { hasTable } from './app-snapshot-database.js';
import { acquireProcessLock } from './process-lock.js';
import { recoveryHoldPath, assertNoRecoveryHold } from './recovery-hold.js';
import {
  RECOVERY_LIMITS,
  RECOVERY_POLICY,
  recoveryReviewSchema,
  retiredRootSchema,
  type RecoveryReview,
} from './recovery-contracts.js';
import {
  logicalDatabaseSha256,
  fileStateSha256,
  portableEntries,
  stateSha256,
} from './recovery-state.js';
import { recoveryPolicyPlan, applyRecoveryPolicy } from './recovery-policy.js';
import { recoveryOriginPath, recoveryOrigin, assertRecoveryReceipt } from './recovery-runtime.js';
import { backendSwitchHoldSchema } from './backend-switch-contracts.js';

const databasePath = (root: string) => path.join(root, '.data/furby-assistant.db');
const reviewDirectory = (root: string) => path.join(root, '.data/recovery-reviews');
const reviewPath = (root: string, id: string) =>
  path.join(reviewDirectory(root), z.uuid().parse(id) + '.json');
function roots(root: string) {
  return { sourceRoot: root, sourcePhysicalRoot: fs.realpathSync(root) };
}
function privateRoot(root: string, requireDatabase = true) {
  directory(root);
  const data = path.join(root, '.data'),
    stat = fs.lstatSync(data);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (typeof process.getuid === 'function' && stat.uid !== process.getuid())
  )
    throw Error('Recovery root custody is unavailable');
  if (requireDatabase) {
    const db = fs.lstatSync(databasePath(root));
    if (
      !db.isFile() ||
      db.isSymbolicLink() ||
      db.nlink !== 1 ||
      db.mode & 0o077 ||
      (typeof process.getuid === 'function' && db.uid !== process.getuid())
    )
      throw Error('Recovery database custody is unavailable');
  }
}
function exists(file: string) {
  try {
    fs.lstatSync(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
function missingRoot(value: string) {
  const root = path.resolve(value),
    physicalRoot = path.join(fs.realpathSync(path.dirname(root)), path.basename(root));
  if (exists(root)) throw Error('The nominated missing source exists');
  return { kind: 'missing' as const, root, physicalRoot };
}
function readReview(root: string, id: string, digest: string, allowCancelled = false) {
  if (
    !/^[a-f0-9]{64}$/u.test(digest) ||
    (!allowCancelled && exists(reviewPath(root, id) + '.cancelled'))
  )
    throw Error('Review is invalid or cancelled');
  const bytes = readPrivate(reviewPath(root, id), 1024 * 1024);
  if (sha256(bytes) !== digest) throw Error('Review checksum changed');
  const review = recoveryReviewSchema.parse(JSON.parse(bytes.toString('utf8')));
  if (
    review.id !== id ||
    review.targetPhysicalRoot !== fs.realpathSync(root) ||
    review.targetRoot !== path.resolve(root)
  )
    throw Error('Review belongs to a different recovery root');
  return review;
}
function retirePayload(review: RecoveryReview, digest: string) {
  return {
    format: 'furby-app-retired-root/v1' as const,
    installationId: review.installationId,
    recoveryId: review.recoveryId,
    reviewId: review.id,
    reviewSha256: digest,
    physicalRoot: review.source.physicalRoot,
    replacementPhysicalRoot: review.targetPhysicalRoot,
  };
}
function checkSourceHold(review: RecoveryReview, digest: string, required = false) {
  if (review.source.kind === 'missing') {
    if (missingRoot(review.source.root).physicalRoot !== review.source.physicalRoot)
      throw Error('Missing source binding changed');
    return;
  }
  if (fs.realpathSync(review.source.root) !== review.source.physicalRoot)
    throw Error('Current source binding changed');
  const file = recoveryHoldPath(review.source.root);
  if (!exists(file)) {
    if (required) throw Error('The retired current root lost its hold');
    return;
  }
  const saved = retiredRootSchema.parse(JSON.parse(readPrivate(file, 65536).toString('utf8')));
  if (!same(saved, retirePayload(review, digest)))
    throw Error('The current root has a different recovery hold');
}
/** Sorted process locks and independent SQLite writer guards protect both installations. */
async function locked<T>(
  targets: string[],
  action: (dbs: Map<string, Database.Database>) => Promise<T>,
) {
  const releases: (() => void)[] = [],
    dbs = new Map<string, Database.Database>();
  try {
    for (const root of [...targets].sort((a, b) =>
      fs.realpathSync(a).localeCompare(fs.realpathSync(b)),
    )) {
      privateRoot(root);
      releases.push(acquireProcessLock(root));
      const db = new Database(databasePath(root), { fileMustExist: true, timeout: 500 });
      dbs.set(root, db);
      db.pragma('trusted_schema=OFF');
      db.exec('BEGIN IMMEDIATE');
    }
    return await action(dbs);
  } finally {
    for (const db of dbs.values()) {
      try {
        if (db.inTransaction) db.exec('ROLLBACK');
      } finally {
        db.close();
      }
    }
    for (const release of releases.reverse()) release();
  }
}
export async function expectedState(manifest: SnapshotManifest, bundle: string) {
  const db = new Database(path.join(bundle, 'payload/.data/furby-assistant.db'), {
    readonly: true,
    fileMustExist: true,
  });
  try {
    db.pragma('trusted_schema=OFF');
    db.pragma('temp_store=MEMORY');
    return stateSha256(
      logicalDatabaseSha256(db, manifest),
      sha256(JSON.stringify(portableEntries(manifest.entries))),
    );
  } finally {
    db.close();
  }
}
async function currentState(
  db: Database.Database,
  root: string,
  nativeRoots: Pick<SnapshotManifest, 'sourceRoot' | 'sourcePhysicalRoot'>,
  signal?: AbortSignal,
) {
  return stateSha256(logicalDatabaseSha256(db, nativeRoots), await fileStateSha256(root, signal));
}
function summary(review: RecoveryReview, digest: string) {
  return {
    recoveryId: review.recoveryId,
    reviewId: review.id,
    reviewSha256: digest,
    installationId: review.installationId,
    policy: review.policy,
    source: review.source.kind,
    changes: review.changes,
    expiresAt: review.expiresAt,
    preserves:
      'Companion keys, memories, messages, identity, original native files and completed receipts',
    requires:
      'Re-pair phones; review Minion grants, schedules, source checks and notification delivery before resuming',
    held: true,
  };
}

/** Paths come only from explicit operator arguments. Manifest paths never authorize a source handoff. */
export async function prepareRecoveryReview(input: {
  root: string;
  bundle: string;
  currentRoot?: string;
  missingSource?: string;
  signal?: AbortSignal;
  clock?: () => number;
}) {
  let stage = 'recovery-review-preflight';
  try {
    if (!!input.currentRoot === !!input.missingSource)
      throw Error('Nominate exactly one current or missing source');
    const target = directory(input.root),
      bundle = directory(input.bundle);
    const initialHold = recoveryHoldSchema.parse(
      JSON.parse(readPrivate(recoveryHoldPath(target), 65536).toString('utf8')),
    );
    if (initialHold.phase !== 'held') throw Error('Restore has not reached its standby hold');
    separate(target, bundle);
    const source = input.currentRoot
      ? {
          kind: 'current' as const,
          root: directory(input.currentRoot),
          physicalRoot: fs.realpathSync(input.currentRoot),
        }
      : missingRoot(input.missingSource!);
    separate(target, source.root);
    if (source.kind === 'current') {
      assertNoRecoveryHold(source.root);
      separate(source.root, bundle);
    }
    const verified = await verifyAppSnapshot(bundle, input.signal),
      hold = recoveryHoldSchema.parse(
        JSON.parse(readPrivate(recoveryHoldPath(target), 65536).toString('utf8')),
      );
    if (
      hold.phase !== 'held' ||
      hold.sourceManifestSha256 !== verified.manifestSha256 ||
      hold.sourceSnapshotId !== verified.manifest.id ||
      hold.installationId !== verified.manifest.installationId
    )
      throw Error('Bundle does not belong to this held root');
    if (source.kind === 'missing' && source.physicalRoot !== verified.manifest.sourcePhysicalRoot)
      throw Error('A missing source declaration must nominate this snapshot original root');
    const expected = await expectedState(verified.manifest, bundle);
    stage = 'recovery-review-state';
    return await locked(
      source.kind === 'current' ? [target, source.root] : [target],
      async (dbs) => {
        inspectHeldRecovery(target, dbs.get(target)!);
        if (source.kind === 'current') assertNoRecoveryHold(source.root);
        else missingRoot(source.root);
        if (input.signal?.aborted) throw Error('Cancelled');
        const targetState = await currentState(
          dbs.get(target)!,
          target,
          roots(target),
          input.signal,
        );
        if (targetState !== expected)
          throw Error('The held root differs from the verified snapshot');
        const sourceState =
          source.kind === 'current'
            ? await currentState(
                dbs.get(source.root)!,
                source.root,
                verified.manifest,
                input.signal,
              )
            : null;
        if (sourceState !== null && sourceState !== expected)
          throw Error('Current source has newer or divergent state');
        const plan = recoveryPolicyPlan(dbs.get(target)!),
          clock = input.clock ?? Date.now,
          at = clock();
        const review = recoveryReviewSchema.parse({
          format: 'furby-app-recovery-review/v1',
          id: crypto.randomUUID(),
          recoveryId: hold.id,
          installationId: hold.installationId,
          targetRoot: target,
          targetPhysicalRoot: fs.realpathSync(target),
          bundleRoot: bundle,
          source,
          manifestSha256: verified.manifestSha256,
          targetStateSha256: targetState,
          sourceStateSha256: sourceState,
          policy: RECOVERY_POLICY,
          changes: plan.summary,
          createdAt: new Date(at).toISOString(),
          expiresAt: at + RECOVERY_LIMITS.reviewMs,
        });
        const folder = reviewDirectory(target);
        if (!exists(folder)) fs.mkdirSync(folder, { mode: 0o700 });
        const stat = fs.lstatSync(folder);
        if (
          !stat.isDirectory() ||
          stat.isSymbolicLink() ||
          stat.mode & 0o077 ||
          fs.readdirSync(folder).length >= RECOVERY_LIMITS.reviews
        )
          throw Error('Recovery review storage is unavailable');
        const bytes = JSON.stringify(review, null, 2) + '\n',
          digest = sha256(bytes);
        privateWrite(reviewPath(target, review.id), bytes);
        return summary(review, digest);
      },
    );
  } catch {
    throw new SnapshotFailure(stage);
  }
}

type Receipt = {
  id: string;
  review_id: string;
  review_sha256: string;
  policy: string;
  applied_at: string;
  state_sha256: string;
};
function receipt(db: Database.Database, id: string) {
  return hasTable(db, 'app_recovery_activations')
    ? (db.prepare('SELECT * FROM app_recovery_activations WHERE id=?').get(id) as
        Receipt | undefined)
    : undefined;
}
function sameReceipt(saved: Receipt, review: RecoveryReview, digest: string) {
  if (
    saved.review_id !== review.id ||
    saved.review_sha256 !== digest ||
    saved.policy !== review.policy
  )
    throw Error('This installation accepted a different recovery review');
}
function originPayload(review: RecoveryReview, digest: string, saved: Receipt) {
  return {
    format: 'furby-app-recovery-origin/v1',
    installationId: review.installationId,
    recoveryId: review.recoveryId,
    reviewId: review.id,
    reviewSha256: digest,
    physicalRoot: review.targetPhysicalRoot,
    policy: review.policy,
    transport: 'app-only',
    appliedAt: saved.applied_at,
  };
}
function publishOrigin(target: string, payload: ReturnType<typeof originPayload>) {
  const file = recoveryOriginPath(target),
    next = file + '.next';
  if (exists(next)) {
    if (!same(JSON.parse(readPrivate(next, 65536).toString('utf8')), payload))
      throw Error('Interrupted recovery binding differs');
  } else privateWrite(next, JSON.stringify(payload) + '\n');
  fs.renameSync(next, file);
  syncDirectory(path.dirname(file));
}

/** Approval is the exact private review ID/checksum. It never starts a listener, model or delivery. */
export async function activateRecovery(input: {
  root: string;
  reviewId: string;
  reviewSha256: string;
  signal?: AbortSignal;
  clock?: () => number;
  onStage?: (
    stage: 'source-held' | 'policy-written' | 'committed' | 'bound',
  ) => void | Promise<void>;
}) {
  let stage = 'recovery-activation-preflight';
  try {
    const target = directory(input.root),
      review = readReview(target, input.reviewId, input.reviewSha256),
      digest = input.reviewSha256;
    // A successful reply may be lost after startup. Replay returns its original receipt without editing newer state.
    if (!exists(recoveryHoldPath(target))) {
      privateRoot(target);
      const db = new Database(databasePath(target), { readonly: true, fileMustExist: true });
      try {
        const saved = receipt(db, review.recoveryId);
        if (!saved || !recoveryOrigin(target)) throw Error('No accepted recovery binding');
        sameReceipt(saved, review, digest);
        assertRecoveryReceipt(target, db, review.installationId);
        return {
          recoveryId: review.recoveryId,
          reviewId: review.id,
          activated: true,
          replayed: true,
          policy: review.policy,
        };
      } finally {
        db.close();
      }
    }
    stage = 'recovery-activation-state';
    return await locked(
      review.source.kind === 'current' ? [target, review.source.root] : [target],
      async (dbs) => {
        const db = dbs.get(target)!;
        checkSourceHold(review, digest);
        const saved = receipt(db, review.recoveryId);
        if (saved) sameReceipt(saved, review, digest);
        if (!saved) {
          if ((input.clock ?? Date.now)() >= review.expiresAt || input.signal?.aborted)
            throw Error('Recovery review expired or cancelled');
          stage = 'recovery-held-integrity';
          inspectHeldRecovery(target, db);
          const hold = recoveryHoldSchema.parse(
            JSON.parse(readPrivate(recoveryHoldPath(target), 65536).toString('utf8')),
          );
          if (
            hold.phase !== 'held' ||
            hold.id !== review.recoveryId ||
            hold.sourceManifestSha256 !== review.manifestSha256
          )
            throw Error('The recovery hold changed');
          const verified = await verifyAppSnapshot(review.bundleRoot, input.signal);
          if (verified.manifestSha256 !== review.manifestSha256)
            throw Error('The reviewed bundle changed');
          const targetState = await currentState(db, target, roots(target), input.signal);
          if (
            targetState !== review.targetStateSha256 ||
            !same(recoveryPolicyPlan(db).summary, review.changes)
          )
            throw Error('The reviewed recovery state changed');
          if (review.source.kind === 'current') {
            if (
              fs.realpathSync(review.source.root) !== review.source.physicalRoot ||
              (await currentState(
                dbs.get(review.source.root)!,
                review.source.root,
                verified.manifest,
                input.signal,
              )) !== review.sourceStateSha256
            )
              throw Error('The current root has newer or divergent state');
          }
          if (input.signal?.aborted || (input.clock ?? Date.now)() >= review.expiresAt)
            throw Error('The recovery review is no longer current');
          stage = 'recovery-source-handoff';
          if (review.source.kind === 'current' && !exists(recoveryHoldPath(review.source.root)))
            privateWrite(
              recoveryHoldPath(review.source.root),
              JSON.stringify(retirePayload(review, digest)) + '\n',
            );
          await input.onStage?.('source-held');
          if (input.signal?.aborted) throw Error('Cancelled before activation commit');
          stage = 'recovery-policy';
          const at = new Date((input.clock ?? Date.now)()).toISOString();
          applyRecoveryPolicy(db, review.recoveryId, review.id, digest, review.policy, at);
          await input.onStage?.('policy-written');
          if (input.signal?.aborted || (input.clock ?? Date.now)() >= review.expiresAt)
            throw Error('Recovery review expired or cancelled before commit');
          const state = logicalDatabaseSha256(db, roots(target));
          db.prepare('UPDATE app_recovery_activations SET state_sha256=? WHERE id=?').run(
            state,
            review.recoveryId,
          );
          db.exec('COMMIT');
          db.exec('BEGIN IMMEDIATE');
          await input.onStage?.('committed');
        }
        const accepted = receipt(db, review.recoveryId)!;
        sameReceipt(accepted, review, digest);
        checkSourceHold(review, digest, true);
        if (
          input.signal?.aborted ||
          logicalDatabaseSha256(db, roots(target)) !== accepted.state_sha256
        )
          throw Error('Committed recovery state changed');
        // File data must still match the reviewed snapshot; origin/hold/review metadata are excluded.
        const verified = await verifyAppSnapshot(review.bundleRoot, input.signal);
        if (
          verified.manifestSha256 !== review.manifestSha256 ||
          (await fileStateSha256(target, input.signal)) !==
            sha256(JSON.stringify(portableEntries(verified.manifest.entries)))
        )
          throw Error('Committed recovery files changed');
        if (
          review.source.kind === 'current' &&
          (await currentState(
            dbs.get(review.source.root)!,
            review.source.root,
            verified.manifest,
            input.signal,
          )) !== review.sourceStateSha256
        )
          throw Error('The retired source changed during handoff');
        stage = 'recovery-binding';
        publishOrigin(target, originPayload(review, digest, accepted));
        await input.onStage?.('bound');
        assertRecoveryReceipt(target, db, review.installationId);
        if (input.signal?.aborted) throw Error('Cancelled before clearing startup hold');
        fs.unlinkSync(recoveryHoldPath(target));
        syncDirectory(path.join(target, '.data'));
        return {
          recoveryId: review.recoveryId,
          reviewId: review.id,
          activated: true,
          replayed: !!saved,
          policy: review.policy,
        };
      },
    );
  } catch {
    throw new SnapshotFailure(stage);
  }
}

/** Cancelling an uncommitted handoff retires that exact review and releases only its own source hold. */
export async function cancelRecoveryReview(input: {
  root: string;
  reviewId: string;
  reviewSha256: string;
}) {
  let stage = 'recovery-cancellation';
  try {
    const target = directory(input.root),
      review = readReview(target, input.reviewId, input.reviewSha256, true);
    return await locked(
      review.source.kind === 'current' ? [target, review.source.root] : [target],
      async (dbs) => {
        if (!exists(recoveryHoldPath(target)) || receipt(dbs.get(target)!, review.recoveryId))
          throw Error('An accepted recovery cannot be cancelled');
        checkSourceHold(review, input.reviewSha256);
        const cancelled = reviewPath(target, review.id) + '.cancelled';
        if (!exists(cancelled))
          privateWrite(
            cancelled,
            JSON.stringify({ reviewId: review.id, reviewSha256: input.reviewSha256 }) + '\n',
          );
        if (review.source.kind === 'current' && exists(recoveryHoldPath(review.source.root))) {
          checkSourceHold(review, input.reviewSha256, true);
          fs.unlinkSync(recoveryHoldPath(review.source.root));
          syncDirectory(path.join(review.source.root, '.data'));
        }
        return { recoveryId: review.recoveryId, reviewId: review.id, cancelled: true, held: true };
      },
    );
  } catch {
    throw new SnapshotFailure(stage);
  }
}

export function inspectRecoveryState(value: string) {
  let db: Database.Database | undefined;
  try {
    const root = directory(value);
    privateRoot(root, false);
    const held = exists(recoveryHoldPath(root));
    if (held) {
      const bytes = readPrivate(recoveryHoldPath(root), 65536),
        raw = JSON.parse(bytes.toString('utf8'));
      if (raw.format === 'furby-backend-switch/v1') {
        const switching = backendSwitchHoldSchema.parse(raw);
        if (switching.physicalRoot !== fs.realpathSync(root)) throw Error('Switch root changed');
        return {
          installationId: switching.installationId,
          held: true,
          phase: 'backend-switch',
          reviewId: switching.reviewId,
        };
      }
      if (raw.format === 'furby-app-retired-root/v1') {
        const retired = retiredRootSchema.parse(raw);
        if (retired.physicalRoot !== fs.realpathSync(root))
          throw Error('Retired root binding changed');
        return {
          recoveryId: retired.recoveryId,
          installationId: retired.installationId,
          held: true,
          phase: 'retired-current-root',
        };
      }
      const hold = recoveryHoldSchema.parse(raw);
      if (hold.phase === 'copying')
        return {
          recoveryId: hold.id,
          installationId: hold.installationId,
          held: true,
          phase: 'copying',
        };
      privateRoot(root);
      if (exists(databasePath(root) + '-journal'))
        return {
          recoveryId: hold.id,
          installationId: hold.installationId,
          held: true,
          phase: 'sqlite-recovery-required',
        };
      db = new Database(databasePath(root), { readonly: true, fileMustExist: true });
      const saved = receipt(db, hold.id);
      if (saved) {
        const review = readReview(root, saved.review_id, saved.review_sha256);
        sameReceipt(saved, review, saved.review_sha256);
        if (logicalDatabaseSha256(db, roots(root)) !== saved.state_sha256)
          throw Error('Committed recovery changed');
        return {
          recoveryId: hold.id,
          installationId: hold.installationId,
          held: true,
          phase: 'activation-committed',
          reviewId: saved.review_id,
          policy: saved.policy,
        };
      }
      db.close();
      db = undefined;
      return { ...inspectHeldRecovery(root), phase: 'held' };
    }
    privateRoot(root);
    const origin = recoveryOrigin(root);
    if (!origin) throw Error('No recovery binding');
    db = new Database(databasePath(root), { readonly: true, fileMustExist: true });
    assertRecoveryReceipt(root, db, origin.installationId);
    return {
      recoveryId: origin.recoveryId,
      installationId: origin.installationId,
      held: false,
      phase: 'activated',
      policy: origin.policy,
      transport: origin.transport,
    };
  } catch {
    throw new SnapshotFailure('recovery-inspection');
  } finally {
    db?.close();
  }
}
