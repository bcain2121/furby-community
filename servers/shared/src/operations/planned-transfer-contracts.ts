import { z } from 'zod';
import path from 'node:path';
import {
  snapshotManifestSchema,
  SNAPSHOT_EXCLUDES,
  validateSnapshotMembers,
  type SnapshotEntry,
} from './app-snapshot-contracts.js';

const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const absolute = z
  .string()
  .min(2)
  .max(4096)
  .refine(
    (value) =>
      path.posix.isAbsolute(value) &&
      !value.includes('\0') &&
      value !== '/' &&
      value
        .split('/')
        .slice(1)
        .every((part) => !!part && part !== '.' && part !== '..'),
  );
export const transferDestinationSchema = z
  .object({
    deploymentId: z.uuid(),
    identitySha256: sha,
    platform: z.enum(['darwin', 'linux']),
    arch: z.enum(['arm64', 'x64']),
    physicalRoot: absolute,
  })
  .strict();
const sourcePreparationSchema = z
  .object({
    format: z.literal('furby-planned-transfer-source/v1'),
    phase: z.literal('prepared'),
    id: z.uuid(),
    installationId: z.uuid(),
    ownerId: z.string().min(1).max(200),
    sourceRoot: absolute,
    physicalRoot: absolute,
    destination: transferDestinationSchema,
    databaseSha256: sha,
    createdAt: z.iso.datetime(),
  })
  .strict();
export const transferSourceHoldSchema = z.discriminatedUnion('phase', [
  sourcePreparationSchema,
  sourcePreparationSchema
    .omit({ phase: true })
    .extend({
      phase: z.literal('exported'),
      preparedHoldSha256: sha,
      bundleId: z.uuid(),
      manifestSha256: sha,
      ticketSha256: sha,
      exportedAt: z.iso.datetime(),
    })
    .strict(),
]);
export type TransferSourceHold = z.infer<typeof transferSourceHoldSchema>;
export const transferCancelReceiptSchema = z
  .object({
    format: z.literal('furby-planned-transfer-cancelled/v1'),
    id: z.uuid(),
    installationId: z.uuid(),
    physicalRoot: absolute,
    holdSha256: sha,
    cancelledAt: z.iso.datetime(),
  })
  .strict();
export const TRANSFER_PAYLOAD_HOLD = '.data/recovery-hold.json' as const;
export const transferPayloadHoldSchema = z
  .object({
    format: z.literal('furby-planned-transfer-payload-hold/v1'),
    bundleId: z.uuid(),
    installationId: z.uuid(),
    preparationId: z.uuid(),
    destinationDeploymentId: z.uuid(),
    createdAt: z.iso.datetime(),
  })
  .strict();

// A new format owns this policy. Never change backup/v1's immutable exclusions.
export const TRANSFER_OMISSIONS = [
  { path: '.data/recovery-hold.json', reason: 'source-fence' },
  { path: '.data/telegram-channel.lock', reason: 'source-fence' },
  { path: '.data/telegram-channel-guard.lock', reason: 'source-fence' },
  { path: '.data/backend-selection.json', reason: 'host-code-selection' },
  { path: '.data/backend-switch-reviews', reason: 'host-code-selection' },
  { path: '.data/backend-switch-receipts', reason: 'host-code-selection' },
  { path: '.data/planned-transfers', reason: 'source-fence' },
  { path: '.data/transfer-origin.json', reason: 'source-runtime-binding' },
  { path: '.data/transfer-origin.json.next', reason: 'source-runtime-binding' },
  { path: '.data/browser-runtime', reason: 'native-runtime' },
  { path: '.data/local', reason: 'native-runtime' },
  { path: '.data/browser-profile', reason: 'source-retained-sign-in' },
  { path: '.data/logs', reason: 'source-retained-logs' },
  { path: '.data/extension-worker', reason: 'worker-scratch' },
  { path: '.data/workspace-broker', reason: 'worker-scratch' },
] as const;
export const TRANSFER_EXCLUDES = [
  ...SNAPSHOT_EXCLUDES,
  ...TRANSFER_OMISSIONS.map((item) => item.path),
] as const;
export const transferManifestSchema = snapshotManifestSchema
  .omit({ format: true, exclusions: true, externalDependencies: true })
  .extend({
    format: z.literal('furby-planned-transfer/v1'),
    preparation: z.object({ id: z.uuid(), holdSha256: sha, databaseSha256: sha }).strict(),
    payloadHold: z.object({ path: z.literal(TRANSFER_PAYLOAD_HOLD), sha256: sha }).strict(),
    destination: transferDestinationSchema,
    sourceHost: z
      .object({
        platform: z.enum(['darwin', 'linux']),
        arch: z.enum(['arm64', 'x64']),
        nodeAbi: z.string().regex(/^\d{1,5}$/u),
      })
      .strict(),
    exclusions: z
      .array(z.string())
      .refine((value) => JSON.stringify(value) === JSON.stringify(TRANSFER_EXCLUDES)),
    omissions: z
      .array(z.object({ path: z.string(), reason: z.string() }).strict())
      .refine((value) => JSON.stringify(value) === JSON.stringify(TRANSFER_OMISSIONS)),
    externalDependencies: z.literal(
      'Pi auth/skills and model definitions, Google CLI credentials, browser sign-ins and outside grants require destination review',
    ),
    activation: z.literal(
      'no activation ticket; source preparation alone cannot start a destination',
    ),
  })
  .strict();
export type TransferManifest = z.infer<typeof transferManifestSchema>;
const targetBase = {
  format: z.literal('furby-planned-transfer-destination/v1'),
  id: z.uuid(),
  bundleId: z.uuid(),
  manifestSha256: sha,
  installationId: z.uuid(),
  destination: transferDestinationSchema,
  identityFile: absolute,
  createdAt: z.iso.datetime(),
};
export const transferTargetHoldSchema = z.discriminatedUnion('phase', [
  z.object({ ...targetBase, phase: z.literal('copying') }).strict(),
  z
    .object({
      ...targetBase,
      phase: z.literal('held'),
      restoredAt: z.iso.datetime(),
      databaseSha256: sha,
      automaticWork: z.literal('not-started'),
      activation: z.literal('source ticket and destination activation still required'),
    })
    .strict(),
]);
export const transferTargetInspectionSchema = z
  .object({
    id: z.uuid(),
    bundleId: z.uuid(),
    installationId: z.uuid(),
    destination: transferDestinationSchema,
    holdSha256: sha,
    held: z.literal(true),
    automaticWork: z.literal('not-started'),
    activationTicket: z.literal(false),
    manifestSha256: sha,
  })
  .strict();
export const transferTicketSchema = z
  .object({
    format: z.literal('furby-planned-transfer-ticket/v1'),
    id: z.uuid(),
    bundleId: z.uuid(),
    installationId: z.uuid(),
    manifestSha256: sha,
    preparedHoldSha256: sha,
    databaseSha256: sha,
    sourcePhysicalRoot: absolute,
    destination: transferDestinationSchema,
    targetRestoreId: z.uuid(),
    targetHoldSha256: sha,
    issuedAt: z.iso.datetime(),
  })
  .strict();
export type TransferTicket = z.infer<typeof transferTicketSchema>;
export const transferOriginUnsignedSchema = z
  .object({
    format: z.literal('furby-planned-transfer-origin/v1'),
    activationId: z.uuid(),
    transferId: z.uuid(),
    bundleId: z.uuid(),
    installationId: z.uuid(),
    ticketSha256: sha,
    destination: transferDestinationSchema,
    identityFile: absolute,
    appliedAt: z.iso.datetime(),
  })
  .strict();
export const transferOriginSchema = transferOriginUnsignedSchema
  .extend({ authentication: sha })
  .strict();
export type TransferOrigin = z.infer<typeof transferOriginSchema>;

/** Directory timestamps change with ownership/control journals; original file bytes and timestamps do not. */
export function transferDataEntries(values: SnapshotEntry[]) {
  return values
    .filter((e) => e.path !== '.data/furby-assistant.db')
    .map((e) =>
      e.kind === 'directory'
        ? { path: e.path, kind: e.kind, mode: e.mode }
        : e.kind === 'file'
          ? {
              path: e.path,
              kind: e.kind,
              mode: e.mode,
              mtimeNs: e.mtimeNs,
              bytes: e.bytes,
              sha256: e.sha256,
            }
          : e.kind === 'symlink'
            ? { path: e.path, kind: e.kind, target: e.target }
            : { path: e.path, kind: e.kind, linkTo: e.linkTo },
    )
    .sort((a, b) => a.path.localeCompare(b.path));
}

export function validateTransferMembers(manifest: TransferManifest) {
  for (const entry of manifest.entries)
    if (
      TRANSFER_EXCLUDES.some(
        (excluded) => entry.path === excluded || entry.path.startsWith(excluded + '/'),
      ) &&
      entry.path !== manifest.database.path
    )
      throw Error('Transfer contains source control or host-only material');
  // Reader floor, encrypted key, native sessions, files, voice and opaque owner
  // workspace bytes retain the existing checked member/reference contract.
  return validateSnapshotMembers(manifest);
}
