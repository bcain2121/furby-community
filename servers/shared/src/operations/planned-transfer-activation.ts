import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  directory,
  privateWrite,
  readPrivate,
  fileSha256,
  sha256,
  same,
  syncDirectory,
} from './app-snapshot-files.js';
import {
  transferTicketSchema,
  transferTargetHoldSchema,
  transferManifestSchema,
  transferOriginSchema,
  type TransferOrigin,
} from './planned-transfer-contracts.js';
import { checkTransferDatabase, checkTransferFiles } from './planned-transfer-target.js';
import { verifyTransferDeployment } from './planned-transfer-deployment.js';
import {
  installTransferRuntimeSchema,
  signTransferOrigin,
  validateTransferOrigin,
  transferOriginPath,
  transferRuntimeOrigin,
  assertTransferReceipt,
} from './planned-transfer-runtime.js';
import { requireBackendGeneration } from './backend-state-compatibility.js';
import { logicalDatabaseSha256 } from './recovery-state.js';
import { hasTable } from './app-snapshot-database.js';
import { acquireProcessLock } from './process-lock.js';
import { recoveryHoldPath } from './recovery-hold.js';

type Receipt = {
  id: string;
  transfer_id: string;
  ticket_sha256: string;
  origin_json: string;
  state_sha256: string;
  status: string;
};
export class TransferActivationFailure extends Error {
  constructor(readonly stage: string) {
    super('Planned transfer activation failed at ' + stage);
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
function receipt(db: Database.Database, id: string) {
  return hasTable(db, 'app_transfer_activations')
    ? (db.prepare('SELECT * FROM app_transfer_activations WHERE id=?').get(id) as
        Receipt | undefined)
    : undefined;
}
function publishOrigin(root: string, origin: TransferOrigin) {
  const file = transferOriginPath(root),
    next = file + '.next',
    raw = JSON.stringify(origin) + '\n';
  if (
    exists(file) &&
    !same(transferOriginSchema.parse(JSON.parse(readPrivate(file, 65536).toString('utf8'))), origin)
  )
    throw Error('Another runtime binding exists');
  if (exists(next)) {
    if (readPrivate(next, 65536).toString('utf8') !== raw)
      throw Error('Interrupted runtime binding differs');
  } else if (!exists(file)) privateWrite(next, raw);
  if (exists(next)) {
    fs.renameSync(next, file);
    syncDirectory(path.dirname(file));
  }
}

/** Exact private ticket approval. Activates data, but starts no listener, model or transport. */
export async function activateTransferDestination(input: {
  root: string;
  ticketFile: string;
  ticketSha256: string;
  signal?: AbortSignal;
  clock?: () => number;
  onStage?: (
    stage: 'validated' | 'receipt-written' | 'committed' | 'bound' | 'activated',
  ) => void | Promise<void>;
}) {
  let stage = 'preflight',
    db: Database.Database | undefined,
    release: (() => void) | undefined;
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'furby-transfer-activation-'));
  fs.chmodSync(scratch, 0o700);
  try {
    const root = directory(input.root),
      rawTicket = readPrivate(input.ticketFile, 65536);
    if (sha256(rawTicket) !== input.ticketSha256) throw Error('Ticket checksum differs');
    const ticket = transferTicketSchema.parse(JSON.parse(rawTicket.toString('utf8')));
    const result = (origin: TransferOrigin, replayed: boolean) => ({
      activationId: origin.activationId,
      transferId: origin.transferId,
      installationId: origin.installationId,
      activated: true as const,
      replayed,
      started: false as const,
    });
    const matches = (origin: TransferOrigin) => {
      if (
        origin.activationId !== ticket.targetRestoreId ||
        origin.transferId !== ticket.id ||
        origin.bundleId !== ticket.bundleId ||
        origin.installationId !== ticket.installationId ||
        origin.ticketSha256 !== input.ticketSha256 ||
        !same(origin.destination, ticket.destination)
      )
        throw Error('Accepted activation belongs to another ticket');
    };
    // Lost-response recovery must also work after ordinary newer work has begun.
    if (!exists(recoveryHoldPath(root))) {
      const accepted = transferRuntimeOrigin(root);
      if (!accepted) throw Error('No accepted transfer binding');
      matches(accepted);
      return result(accepted, true);
    }
    if (input.signal?.aborted) throw Error('Cancelled');
    const data = path.join(root, '.data');
    for (const value of [root, data]) {
      const s = fs.lstatSync(value);
      if (
        s.isSymbolicLink() ||
        !s.isDirectory() ||
        s.mode & 0o077 ||
        (typeof process.getuid === 'function' && s.uid !== process.getuid())
      )
        throw Error('Destination custody changed');
    }
    release = acquireProcessLock(root);
    const holdRaw = readPrivate(recoveryHoldPath(root), 65536),
      hold = transferTargetHoldSchema.parse(JSON.parse(holdRaw.toString('utf8')));
    if (
      hold.phase !== 'held' ||
      sha256(holdRaw) !== ticket.targetHoldSha256 ||
      hold.id !== ticket.targetRestoreId ||
      hold.bundleId !== ticket.bundleId ||
      hold.installationId !== ticket.installationId ||
      hold.manifestSha256 !== ticket.manifestSha256 ||
      !same(hold.destination, ticket.destination) ||
      fs.realpathSync(root) !== ticket.destination.physicalRoot
    )
      throw Error('Ticket does not nominate this held restore');
    verifyTransferDeployment({ root, identityFile: hold.identityFile, ...ticket.destination });
    const manifestRaw = readPrivate(
      path.join(data, 'planned-transfers', hold.id, 'destination-manifest.json'),
    );
    if (sha256(manifestRaw) !== ticket.manifestSha256) throw Error('Frozen manifest changed');
    const manifest = transferManifestSchema.parse(JSON.parse(manifestRaw.toString('utf8')));
    if (
      manifest.preparation.id !== ticket.id ||
      manifest.preparation.holdSha256 !== ticket.preparedHoldSha256 ||
      manifest.preparation.databaseSha256 !== ticket.databaseSha256 ||
      !same(manifest.destination, ticket.destination)
    )
      throw Error('Source preparation differs');
    const file = path.join(data, 'furby-assistant.db'),
      s = fs.lstatSync(file);
    if (
      s.isSymbolicLink() ||
      !s.isFile() ||
      s.nlink !== 1 ||
      s.mode & 0o077 ||
      (typeof process.getuid === 'function' && s.uid !== process.getuid())
    )
      throw Error('Destination database custody changed');
    db = new Database(file, { fileMustExist: true, timeout: 500 });
    db.pragma('trusted_schema=OFF');
    db.exec('BEGIN IMMEDIATE');
    const roots = { sourceRoot: root, sourcePhysicalRoot: fs.realpathSync(root) },
      prior = receipt(db, hold.id);
    // Recovery-v1 has a different authority policy. Its rebinding is a separate
    // required integration, never an implicit bypass of its saved app-only rule.
    if (
      exists(path.join(data, 'recovery-origin.json')) ||
      (hasTable(db, 'app_recovery_activations') &&
        db.prepare('SELECT 1 FROM app_recovery_activations LIMIT 1').get())
    )
      throw Error('Recovered installation requires a compatible migration binding');
    stage = 'state';
    if (!prior) {
      if (fileSha256(file) !== hold.databaseSha256) throw Error('Held database changed');
      checkTransferDatabase(db, manifest, root);
      await checkTransferFiles(root, manifest, scratch, input.signal, true);
      await input.onStage?.('validated');
      if (input.signal?.aborted) throw Error('Cancelled');
      requireBackendGeneration(root, ticket.installationId, 7);
      installTransferRuntimeSchema(db);
      const origin = signTransferOrigin({
        format: 'furby-planned-transfer-origin/v1',
        activationId: hold.id,
        transferId: ticket.id,
        bundleId: ticket.bundleId,
        installationId: ticket.installationId,
        ticketSha256: input.ticketSha256,
        destination: ticket.destination,
        identityFile: hold.identityFile,
        appliedAt: new Date((input.clock ?? Date.now)()).toISOString(),
      });
      db.prepare("INSERT INTO app_transfer_activations VALUES(?,?,?,?,?,'active')").run(
        hold.id,
        ticket.id,
        input.ticketSha256,
        JSON.stringify(origin),
        '',
      );
      db.prepare(
        'INSERT INTO app_transfer_current VALUES(1,?) ON CONFLICT(id) DO UPDATE SET activation_id=excluded.activation_id',
      ).run(hold.id);
      db.prepare('UPDATE app_transfer_activations SET state_sha256=? WHERE id=?').run(
        logicalDatabaseSha256(db, roots),
        hold.id,
      );
      await input.onStage?.('receipt-written');
      if (input.signal?.aborted) throw Error('Cancelled before commit');
      stage = 'commit';
      db.exec('COMMIT');
      db.exec('BEGIN IMMEDIATE');
      await input.onStage?.('committed');
      fs.unlinkSync(path.join(scratch, 'destination-files.json'));
    }
    const accepted = receipt(db, hold.id);
    if (
      !accepted ||
      accepted.status !== 'active' ||
      accepted.ticket_sha256 !== input.ticketSha256 ||
      accepted.transfer_id !== ticket.id ||
      logicalDatabaseSha256(db, roots) !== accepted.state_sha256
    )
      throw Error('Committed transfer state changed');
    const origin = validateTransferOrigin(root, JSON.parse(accepted.origin_json));
    matches(origin);
    if (input.signal?.aborted) throw Error('Cancelled before binding');
    await checkTransferFiles(root, manifest, scratch, input.signal, true);
    stage = 'binding';
    publishOrigin(root, origin);
    await input.onStage?.('bound');
    assertTransferReceipt(db, origin);
    if (input.signal?.aborted || !readPrivate(recoveryHoldPath(root), 65536).equals(holdRaw))
      throw Error('Hold changed before startup release');
    fs.unlinkSync(recoveryHoldPath(root));
    syncDirectory(data);
    await input.onStage?.('activated');
    return result(origin, !!prior);
  } catch {
    throw new TransferActivationFailure(stage);
  } finally {
    if (db) {
      if (db.inTransaction) db.exec('ROLLBACK');
      db.close();
    }
    release?.();
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
