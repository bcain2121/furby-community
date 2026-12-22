import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { verifyTransferBundle } from './planned-transfer-bundle.js';
import { withTransferSourcePublication } from './planned-transfer-source.js';
import {
  transferTargetInspectionSchema,
  transferTicketSchema,
  transferSourceHoldSchema,
  transferDataEntries,
  TRANSFER_EXCLUDES,
} from './planned-transfer-contracts.js';
import {
  snapshotFiles,
  cleanEntries,
  privateWrite,
  readPrivate,
  same,
  sha256,
  syncDirectory,
} from './app-snapshot-files.js';
import { recoveryHoldPath } from './recovery-hold.js';

export class TransferTicketFailure extends Error {
  constructor(readonly stage: string) {
    super('Planned transfer ticket operation failed at ' + stage);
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
function journal(root: string, id: string) {
  const folders = [
    path.join(root, '.data/planned-transfers'),
    path.join(root, '.data/planned-transfers', id),
  ];
  for (const folder of folders) {
    if (!exists(folder)) {
      fs.mkdirSync(folder, { mode: 0o700 });
      syncDirectory(path.dirname(folder));
    }
    const s = fs.lstatSync(folder);
    if (
      s.isSymbolicLink() ||
      !s.isDirectory() ||
      s.mode & 0o077 ||
      (typeof process.getuid === 'function' && s.uid !== process.getuid())
    )
      throw Error('Source journal custody changed');
  }
  return folders[1];
}

/** Private operator handoff. Publishes one exact ticket and keeps the source held indefinitely. */
export async function publishTransferTicket(input: {
  root: string;
  requestKey: string;
  holdSha256: string;
  bundle: string;
  target: z.input<typeof transferTargetInspectionSchema>;
  signal?: AbortSignal;
  clock?: () => number;
  onStage?: (stage: 'ticket-staged' | 'source-exported') => void | Promise<void>;
}) {
  let stage = 'validation';
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'furby-transfer-ticket-'));
  fs.chmodSync(scratch, 0o700);
  try {
    const verified = await verifyTransferBundle(input.bundle, input.signal),
      manifest = verified.manifest,
      target = transferTargetInspectionSchema.parse(input.target);
    if (
      manifest.preparation.id !== input.requestKey ||
      manifest.preparation.holdSha256 !== input.holdSha256 ||
      target.manifestSha256 !== verified.manifestSha256 ||
      target.bundleId !== manifest.id ||
      target.installationId !== manifest.installationId ||
      !same(target.destination, manifest.destination)
    )
      throw Error('Choose the exact held restore of this prepared bundle');
    return await withTransferSourcePublication(input, async ({ root, preparation }) => {
      stage = 'source-verification';
      if (
        preparation.installationId !== manifest.installationId ||
        preparation.ownerId !== manifest.ownerId ||
        preparation.physicalRoot !== manifest.sourcePhysicalRoot ||
        preparation.databaseSha256 !== manifest.preparation.databaseSha256 ||
        !same(preparation.destination, manifest.destination)
      )
        throw Error('Bundle does not belong to this source');
      const files = cleanEntries(
        (
          await snapshotFiles(
            { operation: 'inventory', source: root, exclude: TRANSFER_EXCLUDES },
            path.join(scratch, 'source-files.json'),
            input.signal,
          )
        ).entries,
      );
      if (!same(transferDataEntries(files), transferDataEntries(manifest.entries)))
        throw Error('Source files changed after capture');
      stage = 'ticket';
      const folder = journal(root, preparation.id),
        file = path.join(folder, 'activation-ticket.json');
      let prior: ReturnType<typeof transferTicketSchema.parse> | null = null,
        raw: Buffer | undefined;
      if (exists(file)) {
        raw = readPrivate(file, 65536);
        prior = transferTicketSchema.parse(JSON.parse(raw.toString('utf8')));
      }
      const ticket = transferTicketSchema.parse({
        format: 'furby-planned-transfer-ticket/v1',
        id: preparation.id,
        bundleId: manifest.id,
        installationId: manifest.installationId,
        manifestSha256: verified.manifestSha256,
        preparedHoldSha256: input.holdSha256,
        databaseSha256: preparation.databaseSha256,
        sourcePhysicalRoot: preparation.physicalRoot,
        destination: manifest.destination,
        targetRestoreId: target.id,
        targetHoldSha256: target.holdSha256,
        issuedAt: prior?.issuedAt ?? new Date((input.clock ?? Date.now)()).toISOString(),
      });
      if (prior && !same(prior, ticket))
        throw Error('This source already nominated another exact restore');
      const text = raw ?? Buffer.from(JSON.stringify(ticket) + '\n'),
        ticketSha256 = sha256(text);
      if (
        preparation.phase === 'exported' &&
        (preparation.bundleId !== ticket.bundleId ||
          preparation.manifestSha256 !== ticket.manifestSha256 ||
          preparation.ticketSha256 !== ticketSha256)
      )
        throw Error('Exported source receipt differs');
      if (!raw) privateWrite(file, text);
      await input.onStage?.('ticket-staged');
      if (input.signal?.aborted) throw Error('Cancelled after durable ticket');
      stage = 'source-export';
      const exported = transferSourceHoldSchema.parse({
        ...preparation,
        phase: 'exported',
        preparedHoldSha256: input.holdSha256,
        bundleId: manifest.id,
        manifestSha256: verified.manifestSha256,
        ticketSha256,
        exportedAt: ticket.issuedAt,
      });
      if (preparation.phase === 'prepared') {
        const next = path.join(folder, 'source-export.next'),
          value = JSON.stringify(exported) + '\n';
        if (exists(next)) {
          if (readPrivate(next, 65536).toString('utf8') !== value)
            throw Error('Inspect interrupted source export');
        } else privateWrite(next, value);
        fs.renameSync(next, recoveryHoldPath(root));
        syncDirectory(folder);
        syncDirectory(path.join(root, '.data'));
      }
      await input.onStage?.('source-exported');
      return { ticket, ticketSha256, sourceExported: true as const, replayed: !!prior };
    });
  } catch {
    throw new TransferTicketFailure(stage);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
