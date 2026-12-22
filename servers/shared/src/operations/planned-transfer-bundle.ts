import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import { withPreparedTransferSource } from './planned-transfer-source.js';
import {
  transferManifestSchema,
  transferPayloadHoldSchema,
  validateTransferMembers,
  TRANSFER_EXCLUDES,
  TRANSFER_OMISSIONS,
  TRANSFER_PAYLOAD_HOLD,
  type TransferManifest,
} from './planned-transfer-contracts.js';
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
import { databaseFacts, verifyDatabaseFiles } from './app-snapshot-database.js';
import { logicalDatabaseSha256 } from './recovery-state.js';
import { verifySnapshotPayload } from './app-snapshot.js';
import { requireDiskBudget } from '../platform/disk-budget.js';
import { SNAPSHOT_LIMITS } from './app-snapshot-contracts.js';

const DATABASE = '.data/furby-assistant.db';
const externalDependencies =
  'Pi auth/skills and model definitions, Google CLI credentials, browser sign-ins and outside grants require destination review' as const;
const activation =
  'no activation ticket; source preparation alone cannot start a destination' as const;
export class TransferBundleFailure extends Error {
  constructor(readonly stage: string) {
    super('Planned transfer bundle operation failed at ' + stage);
  }
}
const open = (file: string) =>
  new Database(file, { readonly: true, fileMustExist: true, timeout: 500 });
const summary = (m: TransferManifest) => ({
  id: m.id,
  installationId: m.installationId,
  files: m.entries.filter((e) => e.kind !== 'directory').length,
  bytes: m.bytes,
  sourcePreparationId: m.preparation.id,
  activationTicket: false as const,
});
function temporary() {
  const p = fs.mkdtempSync(path.join(os.tmpdir(), 'furby-planned-transfer-'));
  fs.chmodSync(p, 0o700);
  return p;
}

async function verifyTransferPayload(
  manifest: TransferManifest,
  payload: string,
  output: string,
  signal?: AbortSignal,
) {
  directory(path.join(payload, '.data'));
  const raw = readPrivate(path.join(payload, TRANSFER_PAYLOAD_HOLD), 65536),
    hold = transferPayloadHoldSchema.parse(JSON.parse(raw.toString('utf8')));
  if (
    sha256(raw) !== manifest.payloadHold.sha256 ||
    hold.bundleId !== manifest.id ||
    hold.installationId !== manifest.installationId ||
    hold.preparationId !== manifest.preparation.id ||
    hold.destinationDeploymentId !== manifest.destination.deploymentId ||
    hold.createdAt !== manifest.createdAt
  )
    throw Error('Transfer payload hold changed');
  // This separately verified startup fence is control metadata, never a canonical
  // data member or an exclusion that an untrusted manifest can choose.
  await verifySnapshotPayload(
    {
      entries: [
        ...manifest.entries,
        {
          path: TRANSFER_PAYLOAD_HOLD,
          kind: 'file',
          mode: 0o600,
          mtimeNs: '0',
          links: 1,
          bytes: raw.length,
          sha256: manifest.payloadHold.sha256,
        },
      ],
    },
    payload,
    output,
    signal,
  );
}

/** A portable, private capture; neither a backup-v1 artifact nor permission to start a copied server. */
export async function createTransferBundle(input: {
  root: string;
  requestKey: string;
  holdSha256: string;
  output: string;
  signal?: AbortSignal;
  onStage?: (stage: 'captured' | 'verified') => void | Promise<void>;
}) {
  let stage = 'preflight';
  const scratch = temporary();
  try {
    return await withPreparedTransferSource(input, async ({ root, database, preparation }) => {
      separate(root, input.output);
      const parent = fs.realpathSync(path.dirname(path.resolve(input.output)));
      // Metadata may live on a separate RAM-backed /tmp. The output filesystem
      // below retains the full data/metadata allocation plus the 3 GiB reserve.
      requireDiskBudget(
        scratch,
        [{ kind: 'temporary', bytes: 5n * BigInt(SNAPSHOT_LIMITS.manifestBytes) }],
        0n,
      );
      stage = 'estimate';
      const inventory = await snapshotFiles(
        { operation: 'inventory', source: root, exclude: TRANSFER_EXCLUDES },
        path.join(scratch, 'estimate.json'),
        input.signal,
      );
      const databaseBytes =
        BigInt(database.pragma('page_count', { simple: true }) as number) *
        BigInt(database.pragma('page_size', { simple: true }) as number);
      requireDiskBudget(parent, [
        { kind: 'data', bytes: BigInt(inventory.bytes) + databaseBytes },
        {
          kind: 'temporary',
          bytes:
            BigInt(inventory.entries.length) * 4096n + 6n * BigInt(SNAPSHOT_LIMITS.manifestBytes),
        },
      ]);
      stage = 'capture';
      const output = freshDirectory(input.output),
        payload = path.join(output, 'payload');
      fs.mkdirSync(payload, { mode: 0o700 });
      fs.mkdirSync(path.join(payload, '.data'), { mode: 0o700 });
      privateWrite(
        path.join(output, 'incomplete'),
        'Transfer capture has not committed a manifest.',
      );
      const id = crypto.randomUUID(),
        createdAt = new Date().toISOString(),
        hold = transferPayloadHoldSchema.parse({
          format: 'furby-planned-transfer-payload-hold/v1',
          bundleId: id,
          installationId: preparation.installationId,
          preparationId: preparation.id,
          destinationDeploymentId: preparation.destination.deploymentId,
          createdAt,
        });
      const holdRaw = JSON.stringify(hold) + '\n';
      privateWrite(path.join(payload, TRANSFER_PAYLOAD_HOLD), holdRaw);
      syncDirectory(payload);
      // Persist a startup hold before the first database byte is copied. A partial
      // capture must never be usable as a second live installation.
      const copied = path.join(payload, DATABASE),
        source = open(path.join(root, DATABASE));
      try {
        const progress = await source.backup(copied, {
          progress() {
            if (input.signal?.aborted) throw Error('Cancelled');
            return 100;
          },
        });
        if (progress.remainingPages || progress.totalPages < 1)
          throw Error('Database capture failed');
      } finally {
        source.close();
      }
      fs.chmodSync(copied, 0o600);
      const normalized = new Database(copied, { fileMustExist: true });
      try {
        normalized.pragma('journal_mode=DELETE');
      } finally {
        normalized.close();
      }
      const initial = await snapshotFiles(
        { operation: 'inventory', source: root, target: payload, exclude: TRANSFER_EXCLUDES },
        path.join(scratch, 'captured.json'),
        input.signal,
      );
      await input.onStage?.('captured');
      stage = 'stability';
      const after = await snapshotFiles(
        { operation: 'inventory', source: root, exclude: TRANSFER_EXCLUDES },
        path.join(scratch, 'after.json'),
        input.signal,
      );
      if (!same(inventory, initial) || !same(initial, after))
        throw Error('Source files changed during transfer capture');
      const stat = fs.lstatSync(copied, { bigint: true }),
        hash = fileSha256(copied),
        facts = databaseFacts(database);
      const entries = [
        ...cleanEntries(initial.entries),
        {
          path: DATABASE,
          kind: 'file' as const,
          mode: 0o600,
          mtimeNs: stat.mtimeNs.toString(),
          links: 1,
          bytes: Number(stat.size),
          sha256: hash,
        },
      ].sort((a, b) => a.path.localeCompare(b.path));
      const manifest = transferManifestSchema.parse({
        format: 'furby-planned-transfer/v1',
        id,
        createdAt,
        sourceRoot: root,
        sourcePhysicalRoot: fs.realpathSync(root),
        installationId: facts.installationId,
        ownerId: facts.ownerId,
        code: { revision: null, dirty: null },
        database: {
          path: DATABASE,
          sha256: hash,
          schemaSha256: facts.schemaSha256,
          rows: facts.rows,
        },
        entries,
        bytes: initial.bytes + Number(stat.size),
        exclusions: TRANSFER_EXCLUDES,
        omissions: TRANSFER_OMISSIONS,
        externalDependencies,
        activation,
        preparation: {
          id: preparation.id,
          holdSha256: input.holdSha256,
          databaseSha256: preparation.databaseSha256,
        },
        payloadHold: { path: TRANSFER_PAYLOAD_HOLD, sha256: sha256(holdRaw) },
        destination: preparation.destination,
        sourceHost: {
          platform: process.platform,
          arch: process.arch,
          nodeAbi: process.versions.modules,
        },
      });
      stage = 'references';
      const saved = open(copied);
      try {
        if (
          !same(databaseFacts(saved), facts) ||
          logicalDatabaseSha256(saved, manifest) !== preparation.databaseSha256
        )
          throw Error('Database capture changed canonical records');
        verifyDatabaseFiles(saved, manifest, validateTransferMembers(manifest), payload);
      } finally {
        saved.close();
      }
      await verifyTransferPayload(
        manifest,
        payload,
        path.join(scratch, 'checked.json'),
        input.signal,
      );
      if (input.signal?.aborted) throw Error('Cancelled');
      const raw = JSON.stringify(manifest, null, 2) + '\n';
      if (Buffer.byteLength(raw) > SNAPSHOT_LIMITS.manifestBytes)
        throw Error('Transfer manifest exceeds its limit');
      fs.unlinkSync(path.join(output, 'incomplete'));
      privateWrite(path.join(output, 'manifest.sha256'), sha256(raw) + '\n');
      privateWrite(path.join(output, 'manifest.json'), raw);
      syncDirectory(output);
      await input.onStage?.('verified');
      return { ...summary(manifest), sourceHeld: true as const };
    });
  } catch {
    throw new TransferBundleFailure(stage);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** Verification initializes no runtime, loads no environment, and follows no owner links. */
export async function verifyTransferBundle(value: string, signal?: AbortSignal) {
  let stage = 'manifest';
  const scratch = temporary();
  try {
    if (signal?.aborted) throw Error('Cancelled');
    const root = directory(value),
      stat = fs.lstatSync(root);
    if (
      stat.mode & 0o077 ||
      (typeof process.getuid === 'function' && stat.uid !== process.getuid())
    )
      throw Error('Transfer custody unavailable');
    if (!same(fs.readdirSync(root).sort(), ['manifest.json', 'manifest.sha256', 'payload']))
      throw Error('Transfer bundle is incomplete');
    const raw = readPrivate(path.join(root, 'manifest.json'));
    if (
      sha256(raw) !== readPrivate(path.join(root, 'manifest.sha256'), 100).toString('utf8').trim()
    )
      throw Error('Transfer manifest changed');
    const manifest = transferManifestSchema.parse(JSON.parse(raw.toString('utf8')));
    if (!path.isAbsolute(manifest.sourceRoot) || !path.isAbsolute(manifest.sourcePhysicalRoot))
      throw Error('Source root is not absolute');
    stage = 'payload';
    const payload = directory(path.join(root, 'payload')),
      members = validateTransferMembers(manifest);
    await verifyTransferPayload(manifest, payload, path.join(scratch, 'verified.json'), signal);
    stage = 'database';
    const db = open(path.join(payload, DATABASE));
    try {
      const facts = databaseFacts(db);
      if (
        facts.installationId !== manifest.installationId ||
        facts.ownerId !== manifest.ownerId ||
        facts.schemaSha256 !== manifest.database.schemaSha256 ||
        !same(facts.rows, manifest.database.rows) ||
        logicalDatabaseSha256(db, manifest) !== manifest.preparation.databaseSha256
      )
        throw Error('Transfer database differs from preparation');
      verifyDatabaseFiles(db, manifest, members, payload);
    } finally {
      db.close();
    }
    return { manifest, manifestSha256: sha256(raw), summary: summary(manifest) };
  } catch {
    throw new TransferBundleFailure(stage);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
