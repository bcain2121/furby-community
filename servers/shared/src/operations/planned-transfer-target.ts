import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import { z } from 'zod';
import { verifyTransferBundle } from './planned-transfer-bundle.js';
import {
  transferManifestSchema,
  transferTargetHoldSchema,
  transferDataEntries,
  validateTransferMembers,
  type TransferManifest,
} from './planned-transfer-contracts.js';
import { SNAPSHOT_LIMITS, SNAPSHOT_EXCLUDES } from './app-snapshot-contracts.js';
import {
  directory,
  freshDirectory,
  separate,
  privateWrite,
  readPrivate,
  fileSha256,
  sha256,
  same,
  snapshotFiles,
  cleanEntries,
  syncDirectory,
} from './app-snapshot-files.js';
import {
  databaseFacts,
  relocateNativePointers,
  verifyDatabaseFiles,
} from './app-snapshot-database.js';
import { logicalDatabaseSha256 } from './recovery-state.js';
import { recoveryHoldPath } from './recovery-hold.js';
import { assertBackendGeneration } from './backend-state-compatibility.js';
import { acquireProcessLock } from './process-lock.js';
import { requireDiskBudget } from '../platform/disk-budget.js';
import { verifyTransferDeployment } from './planned-transfer-deployment.js';

const DATABASE = '.data/furby-assistant.db';
export class TransferTargetFailure extends Error {
  constructor(readonly stage: string) {
    super('Planned transfer destination operation failed at ' + stage);
  }
}
function temporary() {
  const p = fs.mkdtempSync(path.join(os.tmpdir(), 'furby-transfer-destination-'));
  fs.chmodSync(p, 0o700);
  return p;
}
function privateDirectory(value: string) {
  const root = directory(value),
    s = fs.lstatSync(root);
  if (s.mode & 0o077 || (typeof process.getuid === 'function' && s.uid !== process.getuid()))
    throw Error('Destination custody is unavailable');
  return root;
}
function nominated(manifest: TransferManifest, output: string, deploymentId: string) {
  const id = z.uuid().parse(deploymentId),
    actual = path.join(
      fs.realpathSync(path.dirname(path.resolve(output))),
      path.basename(path.resolve(output)),
    ),
    d = manifest.destination;
  if (
    id !== d.deploymentId ||
    actual !== d.physicalRoot ||
    d.platform !== process.platform ||
    d.arch !== process.arch
  )
    throw Error('Destination deployment, root or host differs from nomination');
  return actual;
}
function manifestFile(root: string, id: string) {
  return path.join(root, '.data/planned-transfers', id, 'destination-manifest.json');
}
export async function checkTransferFiles(
  root: string,
  manifest: TransferManifest,
  scratch: string,
  signal?: AbortSignal,
  activation = false,
) {
  const controls = activation
    ? [
        '.data/backend-generation.json',
        '.data/transfer-origin.json',
        '.data/transfer-origin.json.next',
      ]
    : [];
  const found = cleanEntries(
    (
      await snapshotFiles(
        {
          operation: 'inventory',
          source: root,
          exclude: [
            ...SNAPSHOT_EXCLUDES,
            '.data/recovery-hold.json',
            '.data/planned-transfers',
            ...controls,
          ],
        },
        path.join(scratch, 'destination-files.json'),
        signal,
      )
    ).entries,
  );
  if (
    !same(
      transferDataEntries(found),
      transferDataEntries(manifest.entries.filter((e) => !controls.includes(e.path))),
    )
  )
    throw Error('Restored destination files changed');
}
export function checkTransferDatabase(
  db: Database.Database,
  manifest: TransferManifest,
  root: string,
) {
  const facts = databaseFacts(db),
    local = { ...manifest, sourceRoot: root, sourcePhysicalRoot: fs.realpathSync(root) };
  if (
    facts.installationId !== manifest.installationId ||
    facts.ownerId !== manifest.ownerId ||
    facts.schemaSha256 !== manifest.database.schemaSha256 ||
    !same(facts.rows, manifest.database.rows) ||
    logicalDatabaseSha256(db, local) !== manifest.preparation.databaseSha256
  )
    throw Error('Destination canonical state changed');
  assertBackendGeneration(root, manifest.installationId);
  verifyDatabaseFiles(db, local, validateTransferMembers(manifest), root);
}

/** Offline only: a completed restore stays held; inspection grants no activation. */
export async function inspectTransferTarget(value: string, signal?: AbortSignal) {
  let stage = 'inspection';
  const scratch = temporary();
  let release: (() => void) | undefined, db: Database.Database | undefined;
  try {
    if (signal?.aborted) throw Error('Cancelled');
    const root = privateDirectory(value);
    privateDirectory(path.join(root, '.data'));
    release = acquireProcessLock(root);
    const raw = readPrivate(recoveryHoldPath(root), 65536),
      hold = transferTargetHoldSchema.parse(JSON.parse(raw.toString('utf8')));
    if (hold.phase !== 'held') throw Error('Destination copying is incomplete');
    const frozen = readPrivate(manifestFile(root, hold.id)),
      manifest = transferManifestSchema.parse(JSON.parse(frozen.toString('utf8')));
    nominated(manifest, root, hold.destination.deploymentId);
    verifyTransferDeployment({ root, identityFile: hold.identityFile, ...hold.destination });
    if (
      !same(hold.destination, manifest.destination) ||
      hold.manifestSha256 !== sha256(frozen) ||
      hold.bundleId !== manifest.id ||
      hold.installationId !== manifest.installationId
    )
      throw Error('Destination receipt binding changed');
    const file = path.join(root, DATABASE),
      s = fs.lstatSync(file);
    if (
      !s.isFile() ||
      s.isSymbolicLink() ||
      s.nlink !== 1 ||
      s.mode & 0o077 ||
      (typeof process.getuid === 'function' && s.uid !== process.getuid()) ||
      ['-wal', '-shm', '-journal'].some((suffix) => fs.existsSync(file + suffix)) ||
      fileSha256(file) !== hold.databaseSha256
    )
      throw Error('Destination database custody changed');
    db = new Database(file, { readonly: true, fileMustExist: true, timeout: 500 });
    db.exec('BEGIN');
    checkTransferDatabase(db, manifest, root);
    await checkTransferFiles(root, manifest, scratch, signal);
    if (
      signal?.aborted ||
      !fs.readFileSync(recoveryHoldPath(root)).equals(raw) ||
      fileSha256(file) !== hold.databaseSha256
    )
      throw Error('Destination changed during inspection');
    return {
      id: hold.id,
      bundleId: hold.bundleId,
      installationId: hold.installationId,
      destination: hold.destination,
      holdSha256: sha256(raw),
      held: true as const,
      automaticWork: 'not-started' as const,
      activationTicket: false as const,
      manifestSha256: hold.manifestSha256,
    };
  } catch {
    throw new TransferTargetFailure(stage);
  } finally {
    if (db) {
      if (db.inTransaction) db.exec('ROLLBACK');
      db.close();
    }
    release?.();
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** Copy to the exact fresh nominated deployment. Never clear its startup hold. */
export async function restoreTransferBundle(input: {
  bundle: string;
  output: string;
  deploymentId: string;
  identityFile: string;
  signal?: AbortSignal;
  onStage?: (stage: 'held' | 'copied' | 'verified') => void | Promise<void>;
}) {
  let stage = 'preflight';
  const scratch = temporary();
  let release: (() => void) | undefined;
  try {
    const bundle = directory(input.bundle);
    separate(bundle, input.output);
    const verified = await verifyTransferBundle(bundle, input.signal),
      manifest = verified.manifest;
    const output = nominated(manifest, input.output, input.deploymentId),
      deployment = verifyTransferDeployment({
        root: output,
        identityFile: input.identityFile,
        ...manifest.destination,
      });
    let existing = false;
    try {
      fs.lstatSync(output);
      existing = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (existing) {
      const prior = await inspectTransferTarget(output, input.signal);
      if (prior.manifestSha256 !== verified.manifestSha256 || prior.bundleId !== manifest.id)
        throw Error('Existing destination belongs to another restore');
      return { ...prior, replayed: true };
    }
    requireDiskBudget(path.dirname(output), [
      { kind: 'data', bytes: BigInt(manifest.bytes) },
      {
        kind: 'temporary',
        bytes: BigInt(manifest.entries.length) * 4096n + 3n * BigInt(SNAPSHOT_LIMITS.manifestBytes),
      },
    ]);
    stage = 'destination';
    const root = freshDirectory(output);
    fs.mkdirSync(path.join(root, '.data'), { mode: 0o700 });
    const hold = transferTargetHoldSchema.parse({
      format: 'furby-planned-transfer-destination/v1',
      phase: 'copying',
      id: crypto.randomUUID(),
      bundleId: manifest.id,
      manifestSha256: verified.manifestSha256,
      installationId: manifest.installationId,
      destination: manifest.destination,
      identityFile: deployment.identityFile,
      createdAt: new Date().toISOString(),
    });
    privateWrite(recoveryHoldPath(root), JSON.stringify(hold) + '\n');
    syncDirectory(root);
    release = acquireProcessLock(root);
    for (const folder of [
      path.join(root, '.data/planned-transfers'),
      path.dirname(manifestFile(root, hold.id)),
    ]) {
      fs.mkdirSync(folder, { mode: 0o700 });
      syncDirectory(path.dirname(folder));
    }
    // Preserve the exact verified bytes and give the worker its own frozen copy.
    const frozen = readPrivate(path.join(bundle, 'manifest.json'));
    if (sha256(frozen) !== verified.manifestSha256)
      throw Error('Transfer manifest changed before copy');
    privateWrite(manifestFile(root, hold.id), frozen);
    const workerManifest = path.join(scratch, 'restore-manifest.json');
    privateWrite(workerManifest, frozen);
    await input.onStage?.('held');
    stage = 'copy';
    await snapshotFiles(
      {
        operation: 'restore',
        source: path.join(bundle, 'payload'),
        target: root,
        manifest: workerManifest,
      },
      path.join(scratch, 'copied.json'),
      input.signal,
    );
    await input.onStage?.('copied');
    stage = 'relocation';
    const db = new Database(path.join(root, DATABASE), { fileMustExist: true, timeout: 500 });
    try {
      db.pragma('trusted_schema=OFF');
      db.pragma('journal_mode=DELETE');
      db.transaction(() => relocateNativePointers(db, manifest, root)).immediate();
      checkTransferDatabase(db, manifest, root);
    } finally {
      db.close();
    }
    stage = 'verification';
    await checkTransferFiles(root, manifest, scratch, input.signal);
    if (
      input.signal?.aborted ||
      sha256(readPrivate(manifestFile(root, hold.id))) !== verified.manifestSha256 ||
      !same(
        transferTargetHoldSchema.parse(
          JSON.parse(readPrivate(recoveryHoldPath(root), 65536).toString('utf8')),
        ),
        hold,
      )
    )
      throw Error('Destination control state changed');
    const complete = transferTargetHoldSchema.parse({
        ...hold,
        phase: 'held',
        restoredAt: new Date().toISOString(),
        databaseSha256: fileSha256(path.join(root, DATABASE)),
        automaticWork: 'not-started',
        activation: 'source ticket and destination activation still required',
      }),
      next = recoveryHoldPath(root) + '.next';
    const completedRaw = JSON.stringify(complete) + '\n';
    privateWrite(next, completedRaw);
    fs.renameSync(next, recoveryHoldPath(root));
    syncDirectory(path.join(root, '.data'));
    await input.onStage?.('verified');
    return {
      id: complete.id,
      bundleId: manifest.id,
      installationId: manifest.installationId,
      destination: complete.destination,
      holdSha256: sha256(completedRaw),
      held: true as const,
      automaticWork: 'not-started' as const,
      activationTicket: false as const,
      manifestSha256: verified.manifestSha256,
      replayed: false,
    };
  } catch {
    throw new TransferTargetFailure(stage);
  } finally {
    release?.();
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
