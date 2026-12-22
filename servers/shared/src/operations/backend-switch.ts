import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import { z } from 'zod';
import {
  BACKEND_SWITCH_LIMITS,
  backendSwitchReviewSchema,
  backendSwitchHoldSchema,
  backendSwitchReceiptSchema,
  backendSelectionSchema,
  type BackendSwitchReview,
} from './backend-switch-contracts.js';
import { verifyBackendRelease, BackendReleaseFailure } from './backend-release.js';
import { backendStateFacts } from './backend-state-compatibility.js';
import { readBackendSelection, backendSelectionPath } from './backend-selection.js';
import { assertNoRecoveryHold, recoveryHoldPath } from './recovery-hold.js';
import { recoveryOrigin } from './recovery-runtime.js';
import { acquireProcessLock } from './process-lock.js';
import {
  directory,
  separate,
  readPrivate,
  privateWrite,
  sha256,
  same,
  syncDirectory,
} from './app-snapshot-files.js';
import { logicalDatabaseSha256, fileStateSha256, stateSha256 } from './recovery-state.js';

const database = (root: string) => path.join(root, '.data/furby-assistant.db'),
  reviews = (root: string) => path.join(root, '.data/backend-switch-reviews'),
  receipts = (root: string) => path.join(root, '.data/backend-switch-receipts');
const reviewFile = (root: string, id: string) =>
    path.join(reviews(root), z.uuid().parse(id) + '.json'),
  receiptFile = (root: string, id: string) =>
    path.join(receipts(root), z.uuid().parse(id) + '.json');
const roots = (root: string) => ({ sourceRoot: root, sourcePhysicalRoot: fs.realpathSync(root) });
function exists(file: string) {
  try {
    fs.lstatSync(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
function privateFolder(root: string, limit: number) {
  if (!exists(root)) fs.mkdirSync(root, { mode: 0o700 });
  const stat = fs.lstatSync(root);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    stat.mode & 0o077 ||
    (typeof process.getuid === 'function' && stat.uid !== process.getuid()) ||
    fs.readdirSync(root).length >= limit
  )
    throw Error('Backend review history needs inspection');
}
async function locked<T>(root: string, action: (db: Database.Database) => Promise<T>) {
  const release = acquireProcessLock(root);
  let db: Database.Database | undefined;
  try {
    const data = fs.lstatSync(path.dirname(database(root))),
      stat = fs.lstatSync(database(root));
    if (
      !data.isDirectory() ||
      data.isSymbolicLink() ||
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.nlink !== 1 ||
      stat.mode & 0o077 ||
      (typeof process.getuid === 'function' && stat.uid !== process.getuid())
    )
      throw Error('Backend data custody is unavailable');
    db = new Database(database(root), { fileMustExist: true, timeout: 500 });
    db.pragma('trusted_schema=OFF');
    db.exec('BEGIN IMMEDIATE');
    return await action(db);
  } finally {
    if (db) {
      if (db.inTransaction) db.exec('ROLLBACK');
      db.close();
    }
    release();
  }
}
async function state(root: string, db: Database.Database, signal?: AbortSignal) {
  return stateSha256(logicalDatabaseSha256(db, roots(root)), await fileStateSha256(root, signal));
}
function reviewSummary(review: BackendSwitchReview, digest: string) {
  return {
    reviewId: review.id,
    reviewSha256: digest,
    installationId: review.installationId,
    dataRoot: review.physicalRoot,
    installationRoot: review.launch.installRoot,
    previous: review.previous
      ? {
          releaseId: review.previous.candidate.releaseId,
          sourceCommit: review.previous.candidate.sourceCommit,
          revision: review.previous.revision,
          port: review.previous.launch.port,
          sourceIntake: review.previous.launch.sourceIntake,
        }
      : null,
    candidate: {
      releaseId: review.candidate.releaseId,
      sourceCommit: review.candidate.sourceCommit,
      port: review.launch.port,
      sourceIntake: review.launch.sourceIntake,
    },
    rebindRecovery: review.rebindRecovery,
    pendingWork: review.pendingWork,
    activeSchedules: review.activeSchedules,
    activeWatches: review.activeWatches,
    expiresAt: review.expiresAt,
    effect:
      'Select code only; no database restore, permission reset, model, service request or server startup',
  };
}
function readReview(root: string, id: string, digest: string, allowCancelled = false) {
  if (
    !/^[a-f0-9]{64}$/u.test(digest) ||
    (!allowCancelled && exists(reviewFile(root, id) + '.cancelled'))
  )
    throw Error('Invalid or cancelled backend review');
  const raw = readPrivate(reviewFile(root, id), 65536);
  if (sha256(raw) !== digest) throw Error('Backend review changed');
  const review = backendSwitchReviewSchema.parse(JSON.parse(raw.toString('utf8')));
  if (review.id !== id || review.physicalRoot !== fs.realpathSync(root))
    throw Error('Backend review belongs to another installation root');
  return review;
}
function previousForReview(root: string, installationId: string) {
  const previous = readBackendSelection(root);
  if (!previous) return { previous: null, previousSha256: null, rebindRecovery: false };
  if (previous.selection.installationId !== installationId)
    throw Error('Backend selection belongs to another installation');
  const foreign = previous.selection.physicalRoot !== fs.realpathSync(root);
  if (foreign && recoveryOrigin(root)?.installationId !== installationId)
    throw Error('A copied selection needs verified recovery before review');
  return { previous: previous.selection, previousSha256: previous.sha256, rebindRecovery: foreign };
}
function checkReviewIdentity(root: string, db: Database.Database, review: BackendSwitchReview) {
  const id = db.prepare('SELECT id FROM app_installation').get() as { id: string } | undefined;
  if (id?.id !== review.installationId || review.physicalRoot !== fs.realpathSync(root))
    throw Error('Backend review identity changed');
}
function readReceipt(root: string, review: BackendSwitchReview, digest: string) {
  const file = receiptFile(root, review.id);
  if (!exists(file)) return null;
  const receipt = backendSwitchReceiptSchema.parse(
    JSON.parse(readPrivate(file, 65536).toString('utf8')),
  );
  if (
    receipt.reviewId !== review.id ||
    receipt.reviewSha256 !== digest ||
    receipt.selection.installationId !== review.installationId ||
    receipt.selection.physicalRoot !== review.physicalRoot
  )
    throw Error('Backend acceptance receipt changed');
  return receipt;
}
function acceptance(
  root: string,
  receipt: z.infer<typeof backendSwitchReceiptSchema>,
  replayed: boolean,
) {
  const current = readBackendSelection(root)?.selection;
  return {
    reviewId: receipt.reviewId,
    accepted: true,
    acceptedRevision: receipt.selection.revision,
    releaseId: receipt.selection.candidate.releaseId,
    sourceCommit: receipt.selection.candidate.sourceCommit,
    selected: current?.reviewId === receipt.reviewId,
    currentRevision: current?.revision ?? null,
    currentReleaseId: current?.candidate.releaseId ?? null,
    replayed,
    started: false,
  };
}

export async function prepareBackendSwitch(input: {
  root: string;
  candidate: string;
  installRoot: string;
  port: number;
  sourceIntake: boolean;
  signal?: AbortSignal;
  clock?: () => number;
}) {
  let stage = 'backend-review';
  try {
    const root = directory(input.root),
      code = directory(input.candidate),
      installRoot = fs.realpathSync(directory(input.installRoot));
    separate(code, root);
    const relative = path.relative(installRoot, fs.realpathSync(root));
    if (
      installRoot === path.parse(installRoot).root ||
      relative === '..' ||
      relative.startsWith('..' + path.sep) ||
      path.isAbsolute(relative)
    )
      throw Error('Select a bounded installation folder');
    assertNoRecoveryHold(root);
    const verified = await verifyBackendRelease(code, input.signal);
    return await locked(root, async (db) => {
      assertNoRecoveryHold(root);
      const facts = backendStateFacts(root, verified.manifest, db),
        previous = previousForReview(root, facts.installationId);
      const clock = input.clock ?? Date.now,
        at = clock();
      const count = (table: string, where: string, optional = false) => {
        // Supported older app installations predate these additive automation tables.
        // Absence means no active automation; review must not migrate the stopped root.
        if (
          optional &&
          !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)
        )
          return 0;
        return (
          db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${where}`).get() as { n: number }
        ).n;
      };
      const review = backendSwitchReviewSchema.parse({
        format: 'furby-backend-switch-review/v1',
        id: crypto.randomUUID(),
        installationId: facts.installationId,
        physicalRoot: fs.realpathSync(root),
        candidate: {
          root: code,
          physicalRoot: fs.realpathSync(code),
          releaseId: verified.manifest.id,
          sourceCommit: verified.manifest.sourceCommit,
          manifestSha256: verified.manifestSha256,
        },
        launch: { installRoot, port: input.port, sourceIntake: input.sourceIntake },
        ...previous,
        stateSha256: await state(root, db, input.signal),
        pendingWork: count('app_runs', "status IN ('queued','running','cancel_requested')"),
        activeSchedules: count('app_schedules', "status='active'", true),
        activeWatches: count('app_watches', "status='active'", true),
        createdAt: new Date(at).toISOString(),
        expiresAt: at + BACKEND_SWITCH_LIMITS.reviewMs,
      });
      if (input.signal?.aborted) throw Error('Cancelled');
      privateFolder(reviews(root), BACKEND_SWITCH_LIMITS.reviews);
      const raw = JSON.stringify(review, null, 2) + '\n';
      privateWrite(reviewFile(root, review.id), raw);
      return reviewSummary(review, sha256(raw));
    });
  } catch {
    throw new BackendReleaseFailure(stage);
  }
}

export async function applyBackendSwitch(input: {
  root: string;
  reviewId: string;
  reviewSha256: string;
  signal?: AbortSignal;
  clock?: () => number;
  onStage?: (stage: 'held' | 'selected' | 'receipted') => void | Promise<void>;
}) {
  let stage = 'backend-selection';
  try {
    const root = directory(input.root),
      review = readReview(root, input.reviewId, input.reviewSha256),
      digest = input.reviewSha256;
    // A receipt lookup after later user work must never revert data or a later selection.
    const accepted = readReceipt(root, review, digest);
    if (accepted && !exists(recoveryHoldPath(root))) {
      const db = new Database(database(root), { readonly: true, fileMustExist: true });
      try {
        checkReviewIdentity(root, db, review);
        return acceptance(root, accepted, true);
      } finally {
        db.close();
      }
    }
    return await locked(root, async (db) => {
      checkReviewIdentity(root, db, review);
      let hold: z.infer<typeof backendSwitchHoldSchema> | null = null;
      if (exists(recoveryHoldPath(root))) {
        hold = backendSwitchHoldSchema.parse(
          JSON.parse(readPrivate(recoveryHoldPath(root), 65536).toString('utf8')),
        );
        if (
          hold.reviewId !== review.id ||
          hold.reviewSha256 !== digest ||
          hold.installationId !== review.installationId ||
          hold.physicalRoot !== review.physicalRoot
        )
          throw Error('A different startup hold is active');
      }
      const current = readBackendSelection(root),
        committed = !!hold && current?.sha256 === hold.selectionSha256;
      if (!committed && ((input.clock ?? Date.now)() >= review.expiresAt || input.signal?.aborted))
        throw Error('Backend review expired or cancelled');
      const verified = await verifyBackendRelease(review.candidate.root, input.signal);
      if (
        verified.manifestSha256 !== review.candidate.manifestSha256 ||
        verified.manifest.id !== review.candidate.releaseId ||
        fs.realpathSync(review.candidate.root) !== review.candidate.physicalRoot
      )
        throw Error('Reviewed code package changed');
      backendStateFacts(root, verified.manifest, db);
      if ((await state(root, db, input.signal)) !== review.stateSha256)
        throw Error('The reviewed data/configuration changed');
      if (!committed && (current?.sha256 ?? null) !== review.previousSha256)
        throw Error('The current code selection changed');
      const at = hold?.acceptedAt ?? new Date((input.clock ?? Date.now)()).toISOString(),
        selection = backendSelectionSchema.parse({
          format: 'furby-backend-selection/v1',
          installationId: review.installationId,
          physicalRoot: review.physicalRoot,
          revision: (review.previous?.revision ?? 0) + 1,
          reviewId: review.id,
          acceptedAt: at,
          candidate: review.candidate,
          launch: review.launch,
        }),
        raw = JSON.stringify(selection, null, 2) + '\n',
        selectionSha256 = sha256(raw);
      if (hold && hold.selectionSha256 !== selectionSha256)
        throw Error('Interrupted code selection differs');
      if (!hold) {
        privateFolder(receipts(root), BACKEND_SWITCH_LIMITS.receipts);
        hold = backendSwitchHoldSchema.parse({
          format: 'furby-backend-switch/v1',
          reviewId: review.id,
          reviewSha256: digest,
          installationId: review.installationId,
          physicalRoot: review.physicalRoot,
          previousSha256: review.previousSha256,
          selectionSha256,
          stateSha256: review.stateSha256,
          acceptedAt: at,
        });
        privateWrite(recoveryHoldPath(root), JSON.stringify(hold) + '\n');
        await input.onStage?.('held');
      }
      if (!committed) {
        if (input.signal?.aborted || (input.clock ?? Date.now)() >= review.expiresAt)
          throw Error('Cancelled before code selection');
        const next = path.join(root, '.data/backend-selection.next.json');
        if (exists(next)) {
          if (sha256(readPrivate(next, 65536)) !== selectionSha256)
            throw Error('Interrupted selection staging changed');
        } else privateWrite(next, raw);
        fs.renameSync(next, backendSelectionPath(root));
        syncDirectory(path.join(root, '.data'));
        await input.onStage?.('selected');
      }
      const receipt = backendSwitchReceiptSchema.parse({
        format: 'furby-backend-switch-receipt/v1',
        reviewId: review.id,
        reviewSha256: digest,
        selection,
        selectionSha256,
        stateSha256: review.stateSha256,
        previous: review.previous,
      });
      const prior = readReceipt(root, review, digest);
      if (prior && !same(prior, receipt)) throw Error('Selection receipt differs');
      if (!prior)
        privateWrite(receiptFile(root, review.id), JSON.stringify(receipt, null, 2) + '\n');
      await input.onStage?.('receipted');
      if (
        input.signal?.aborted ||
        readBackendSelection(root)?.sha256 !== selectionSha256 ||
        (await state(root, db, input.signal)) !== review.stateSha256
      )
        throw Error('Code selection changed before startup release');
      const still = backendSwitchHoldSchema.parse(
        JSON.parse(readPrivate(recoveryHoldPath(root), 65536).toString('utf8')),
      );
      if (still.reviewId !== review.id || still.reviewSha256 !== digest)
        throw Error('Startup hold changed');
      fs.unlinkSync(recoveryHoldPath(root));
      syncDirectory(path.join(root, '.data'));
      return acceptance(root, receipt, committed || !!prior);
    });
  } catch {
    throw new BackendReleaseFailure(stage);
  }
}

export async function cancelBackendSwitch(input: {
  root: string;
  reviewId: string;
  reviewSha256: string;
}) {
  try {
    const root = directory(input.root),
      review = readReview(root, input.reviewId, input.reviewSha256, true);
    return await locked(root, async (db) => {
      checkReviewIdentity(root, db, review);
      if (readReceipt(root, review, input.reviewSha256))
        throw Error('Accepted code selection cannot be cancelled');
      let held = false,
        stagedSha: string | undefined;
      if (exists(recoveryHoldPath(root))) {
        const hold = backendSwitchHoldSchema.parse(
          JSON.parse(readPrivate(recoveryHoldPath(root), 65536).toString('utf8')),
        );
        if (hold.reviewId !== review.id || hold.reviewSha256 !== input.reviewSha256)
          throw Error('A different hold is active');
        held = true;
        stagedSha = hold.selectionSha256;
      }
      if ((readBackendSelection(root)?.sha256 ?? null) !== review.previousSha256)
        throw Error('Code selection already committed or changed');
      const next = path.join(root, '.data/backend-selection.next.json');
      if (exists(next) && sha256(readPrivate(next, 65536)) !== stagedSha)
        throw Error('Selection staging belongs to a different operation');
      const cancelled = reviewFile(root, review.id) + '.cancelled';
      if (!exists(cancelled))
        privateWrite(
          cancelled,
          JSON.stringify({ reviewId: review.id, reviewSha256: input.reviewSha256 }) + '\n',
        );
      if (exists(next)) fs.unlinkSync(next);
      if (held) {
        fs.unlinkSync(recoveryHoldPath(root));
        syncDirectory(path.join(root, '.data'));
      }
      return { reviewId: review.id, cancelled: true, started: false };
    });
  } catch {
    throw new BackendReleaseFailure('backend-cancellation');
  }
}

export function backendSelectionStatus(value: string) {
  try {
    const root = directory(value),
      saved = readBackendSelection(root)?.selection;
    let pendingReviewId: string | null = null,
      held = false;
    if (exists(recoveryHoldPath(root))) {
      held = true;
      const raw = JSON.parse(readPrivate(recoveryHoldPath(root), 65536).toString('utf8'));
      if (raw.format === 'furby-backend-switch/v1') {
        const hold = backendSwitchHoldSchema.parse(raw);
        if (hold.physicalRoot !== fs.realpathSync(root))
          throw Error('Backend hold binding changed');
        pendingReviewId = hold.reviewId;
      }
    }
    return {
      held,
      pendingReviewId,
      selection: saved
        ? {
            installationId: saved.installationId,
            revision: saved.revision,
            reviewId: saved.reviewId,
            releaseId: saved.candidate.releaseId,
            sourceCommit: saved.candidate.sourceCommit,
            port: saved.launch.port,
            sourceIntake: saved.launch.sourceIntake,
            requiresRecoveryRebind: saved.physicalRoot !== fs.realpathSync(root),
          }
        : null,
    };
  } catch {
    throw new BackendReleaseFailure('backend-status');
  }
}
