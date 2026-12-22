import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { z } from 'zod';
import { acquireProcessLock } from './process-lock.js';
import {
  directory,
  privateWrite,
  readPrivate,
  sha256,
  same,
  syncDirectory,
} from './app-snapshot-files.js';
import { databaseFacts, hasTable } from './app-snapshot-database.js';
import { logicalDatabaseSha256 } from './recovery-state.js';
import { assertBackendGeneration } from './backend-state-compatibility.js';
import { assertNoRecoveryHold, recoveryHoldPath } from './recovery-hold.js';
import {
  transferDestinationSchema,
  transferSourceHoldSchema as sourceHoldSchema,
  transferCancelReceiptSchema as cancelledSchema,
  type TransferSourceHold as SourceHold,
} from './planned-transfer-contracts.js';
export { transferDestinationSchema } from './planned-transfer-contracts.js';

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
export class TransferSourceFailure extends Error {
  constructor(readonly stage: string) {
    super('Planned transfer source operation failed at ' + stage);
  }
}
function owned(file: string, kind: 'directory' | 'file') {
  const stat = fs.lstatSync(file);
  if (
    stat.isSymbolicLink() ||
    !(kind === 'directory' ? stat.isDirectory() : stat.isFile()) ||
    stat.mode & 0o077 ||
    (typeof process.getuid === 'function' && stat.uid !== process.getuid()) ||
    (kind === 'file' && stat.nlink !== 1)
  )
    throw Error('Private source custody is unavailable');
}
function present(file: string) {
  try {
    fs.lstatSync(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
function hold(root: string) {
  const file = recoveryHoldPath(root);
  if (!present(file)) return null;
  const raw = readPrivate(file, 65536);
  return { value: sourceHoldSchema.parse(JSON.parse(raw.toString('utf8'))), sha256: sha256(raw) };
}
function receiptFile(root: string, id: string, create = false) {
  for (const folder of [
    path.join(root, '.data', 'planned-transfers'),
    path.join(root, '.data', 'planned-transfers', id),
  ]) {
    if (!present(folder)) {
      if (!create) return null;
      fs.mkdirSync(folder, { mode: 0o700 });
      syncDirectory(path.dirname(folder));
    }
    owned(folder, 'directory');
  }
  return path.join(root, '.data', 'planned-transfers', id, 'cancelled.json');
}
function cancelled(root: string, id: string) {
  const file = receiptFile(root, id);
  return file && present(file)
    ? cancelledSchema.parse(JSON.parse(readPrivate(file, 65536).toString('utf8')))
    : null;
}
function sourceRoot(value: string) {
  const root = directory(value);
  owned(root, 'directory');
  owned(path.join(root, '.data'), 'directory');
  owned(path.join(root, '.data', 'furby-assistant.db'), 'file');
  return root;
}
function locked<T>(value: string, action: (root: string, db: Database.Database) => T) {
  const root = sourceRoot(value);
  const release = acquireProcessLock(root);
  let db: Database.Database | undefined;
  try {
    db = new Database(path.join(root, '.data', 'furby-assistant.db'), {
      fileMustExist: true,
      timeout: 500,
    });
    db.pragma('trusted_schema=OFF');
    db.exec('BEGIN IMMEDIATE');
    return action(root, db);
  } finally {
    if (db) {
      if (db.inTransaction) db.exec('ROLLBACK');
      db.close();
    }
    release();
  }
}

/** Capture may await file workers while retaining both ownership and the SQLite write guard. */
export async function withPreparedTransferSource<T>(
  input: { root: string; requestKey: string; holdSha256: string; signal?: AbortSignal },
  action: (context: {
    root: string;
    database: Database.Database;
    preparation: SourceHold;
  }) => Promise<T>,
) {
  let release: (() => void) | undefined, db: Database.Database | undefined;
  try {
    const id = z.uuid().parse(input.requestKey),
      expected = digest.parse(input.holdSha256);
    if (input.signal?.aborted) throw Error('Cancelled');
    const root = sourceRoot(input.root);
    release = acquireProcessLock(root);
    db = new Database(path.join(root, '.data', 'furby-assistant.db'), {
      fileMustExist: true,
      timeout: 500,
    });
    db.pragma('trusted_schema=OFF');
    db.exec('BEGIN IMMEDIATE');
    const data = facts(root, db),
      prepared = hold(root);
    if (
      !prepared ||
      prepared.value.phase !== 'prepared' ||
      prepared.value.id !== id ||
      prepared.sha256 !== expected ||
      cancelled(root, id)
    )
      throw Error('Choose the exact unpublished preparation');
    checkBinding(root, prepared.value, data.installationId);
    noActiveWork(db);
    if (state(root, db) !== prepared.value.databaseSha256) throw Error('Prepared source changed');
    const value = await action({ root, database: db, preparation: prepared.value });
    if (
      input.signal?.aborted ||
      hold(root)?.sha256 !== expected ||
      state(root, db) !== prepared.value.databaseSha256
    )
      throw Error('Prepared source changed during capture');
    return value;
  } catch {
    throw new TransferSourceFailure('prepared-capture');
  } finally {
    if (db) {
      if (db.inTransaction) db.exec('ROLLBACK');
      db.close();
    }
    release?.();
  }
}

/** Publication alone may advance prepared -> exported; it must never release source ownership. */
export async function withTransferSourcePublication<T>(
  input: { root: string; requestKey: string; holdSha256: string; signal?: AbortSignal },
  action: (context: {
    root: string;
    database: Database.Database;
    preparation: SourceHold;
  }) => Promise<T>,
) {
  let release: (() => void) | undefined, db: Database.Database | undefined;
  try {
    const id = z.uuid().parse(input.requestKey),
      expected = digest.parse(input.holdSha256);
    if (input.signal?.aborted) throw Error('Cancelled');
    const root = sourceRoot(input.root);
    release = acquireProcessLock(root);
    db = new Database(path.join(root, '.data', 'furby-assistant.db'), {
      fileMustExist: true,
      timeout: 500,
    });
    db.pragma('trusted_schema=OFF');
    db.exec('BEGIN IMMEDIATE');
    const data = facts(root, db),
      current = hold(root);
    if (
      !current ||
      current.value.id !== id ||
      cancelled(root, id) ||
      (current.value.phase === 'prepared' ? current.sha256 : current.value.preparedHoldSha256) !==
        expected
    )
      throw Error('Source publication binding changed');
    checkBinding(root, current.value, data.installationId);
    noActiveWork(db);
    if (state(root, db) !== current.value.databaseSha256) throw Error('Prepared source changed');
    const result = await action({ root, database: db, preparation: current.value }),
      after = hold(root);
    if (
      input.signal?.aborted ||
      !after ||
      after.value.id !== id ||
      !same(after.value.destination, current.value.destination) ||
      (after.value.phase === 'prepared' ? after.sha256 : after.value.preparedHoldSha256) !==
        expected ||
      state(root, db) !== current.value.databaseSha256
    )
      throw Error('Source publication did not retain its fence');
    checkBinding(root, after.value, data.installationId);
    return result;
  } catch {
    throw new TransferSourceFailure('publication');
  } finally {
    if (db) {
      if (db.inTransaction) db.exec('ROLLBACK');
      db.close();
    }
    release?.();
  }
}
function facts(root: string, db: Database.Database) {
  const data = databaseFacts(db);
  assertBackendGeneration(root, data.installationId);
  return data;
}
function state(root: string, db: Database.Database) {
  return logicalDatabaseSha256(db, { sourceRoot: root, sourcePhysicalRoot: fs.realpathSync(root) });
}
function checkBinding(root: string, value: SourceHold, installationId: string) {
  if (value.installationId !== installationId || value.physicalRoot !== fs.realpathSync(root))
    throw Error('Source hold binding changed');
}
function noActiveWork(db: Database.Database) {
  for (const [table, where] of [
    ['app_runs', "status IN ('running','cancel_requested')"],
    ['app_voice_jobs', "status='transcribing'"],
    ['app_extension_operations', "status='running'"],
    ['app_composio_actions', "status IN ('ready-read','ready-granted','running')"],
  ])
    if (
      hasTable(db, table) &&
      (db.prepare('SELECT count(*) AS n FROM ' + table + ' WHERE ' + where).get() as { n: number })
        .n
    )
      throw Error('Let active source work settle first');
}

/** First offline transfer step only. No bundle/ticket, runtime, target or provider is created. */
export function prepareTransferSource(input: {
  root: string;
  requestKey: string;
  destination: z.input<typeof transferDestinationSchema>;
  clock?: () => number;
}) {
  let stage = 'prepare-validation';
  try {
    const id = z.uuid().parse(input.requestKey),
      destination = transferDestinationSchema.parse(input.destination);
    return locked(input.root, (root, db) => {
      const data = facts(root, db);
      stage = 'source-hold';
      if (cancelled(root, id)) throw Error('A cancelled transfer ID cannot be reused');
      if (present(recoveryHoldPath(root))) {
        const prior = hold(root)!;
        checkBinding(root, prior.value, data.installationId);
        if (
          prior.value.phase !== 'prepared' ||
          prior.value.id !== id ||
          !same(prior.value.destination, destination) ||
          prior.value.databaseSha256 !== state(root, db)
        )
          throw Error('Source preparation changed');
        return {
          id,
          installationId: data.installationId,
          holdSha256: prior.sha256,
          prepared: true as const,
          replayed: true,
          started: false as const,
        };
      }
      // The remote deployment may use the same path spelling. This step never
      // opens a destination; restore/activation must validate its host binding.
      assertNoRecoveryHold(root);
      noActiveWork(db);
      const value = sourceHoldSchema.parse({
        format: 'furby-planned-transfer-source/v1',
        phase: 'prepared',
        id,
        installationId: data.installationId,
        ownerId: data.ownerId,
        sourceRoot: root,
        physicalRoot: fs.realpathSync(root),
        destination,
        databaseSha256: state(root, db),
        createdAt: new Date((input.clock ?? Date.now)()).toISOString(),
      });
      const raw = JSON.stringify(value, null, 2) + '\n';
      privateWrite(recoveryHoldPath(root), raw);
      return {
        id,
        installationId: data.installationId,
        holdSha256: sha256(raw),
        prepared: true as const,
        replayed: false,
        started: false as const,
      };
    });
  } catch {
    throw new TransferSourceFailure(stage);
  }
}

/** Only an unpublished preparation can be cancelled here. Export/activation use a later handoff protocol. */
export function cancelTransferSource(input: {
  root: string;
  requestKey: string;
  holdSha256: string;
  clock?: () => number;
}) {
  let stage = 'cancel-validation';
  try {
    const id = z.uuid().parse(input.requestKey),
      expected = digest.parse(input.holdSha256);
    // An accepted cancellation can be inspected after normal source work has
    // resumed. Never reclaim its process lock or touch a later hold for replay.
    const checked = sourceRoot(input.root),
      saved = cancelled(checked, id);
    stage = 'source-cancel';
    if (saved) {
      if (saved.holdSha256 !== expected || saved.physicalRoot !== fs.realpathSync(checked))
        throw Error('Cancellation binding changed');
      const sameHold =
        present(recoveryHoldPath(checked)) &&
        sha256(readPrivate(recoveryHoldPath(checked), 65536)) === expected;
      if (!sameHold) {
        const read = new Database(path.join(checked, '.data', 'furby-assistant.db'), {
          readonly: true,
          fileMustExist: true,
        });
        try {
          if (facts(checked, read).installationId !== saved.installationId)
            throw Error('Cancellation installation changed');
        } finally {
          read.close();
        }
        return { id, cancelled: true as const, replayed: true, started: false as const };
      }
    }
    return locked(input.root, (root, db) => {
      const data = facts(root, db);
      stage = 'source-cancel';
      const prior = cancelled(root, id);
      if (prior) {
        if (
          prior.holdSha256 !== expected ||
          prior.installationId !== data.installationId ||
          prior.physicalRoot !== fs.realpathSync(root)
        )
          throw Error('Cancellation binding changed');
        if (
          present(recoveryHoldPath(root)) &&
          sha256(readPrivate(recoveryHoldPath(root), 65536)) === expected
        ) {
          fs.unlinkSync(recoveryHoldPath(root));
          syncDirectory(path.join(root, '.data'));
        }
        return { id, cancelled: true as const, replayed: true, started: false as const };
      }
      const current = hold(root);
      if (
        !current ||
        current.value.phase !== 'prepared' ||
        current.value.id !== id ||
        current.sha256 !== expected
      )
        throw Error('Choose the exact source preparation');
      checkBinding(root, current.value, data.installationId);
      // A future exporter must move the hold out of prepared before issuing a ticket.
      if (
        present(path.join(root, '.data', 'planned-transfers', id, 'activation-ticket.json')) ||
        current.value.databaseSha256 !== state(root, db)
      )
        throw Error('Source preparation needs reconciliation');
      const receipt = cancelledSchema.parse({
        format: 'furby-planned-transfer-cancelled/v1',
        id,
        installationId: data.installationId,
        physicalRoot: fs.realpathSync(root),
        holdSha256: expected,
        cancelledAt: new Date((input.clock ?? Date.now)()).toISOString(),
      });
      privateWrite(receiptFile(root, id, true)!, JSON.stringify(receipt) + '\n');
      fs.unlinkSync(recoveryHoldPath(root));
      syncDirectory(path.join(root, '.data'));
      return { id, cancelled: true as const, replayed: false, started: false as const };
    });
  } catch {
    throw new TransferSourceFailure(stage);
  }
}
