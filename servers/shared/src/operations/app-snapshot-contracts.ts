import { z } from 'zod';
import path from 'node:path';

export const SNAPSHOT_LIMITS = {
  entries: 100000,
  bytes: 16 * 1024 ** 3,
  fileBytes: 4 * 1024 ** 3,
  manifestBytes: 64 * 1024 ** 2,
  workerMs: 600000,
} as const;
export const SNAPSHOT_EXCLUDES = [
  '.data/furby-assistant.db',
  '.data/furby-assistant.db-wal',
  '.data/furby-assistant.db-shm',
  '.data/furby-assistant.db-journal',
  '.data/poller.lock',
  '.data/poller-guard.lock',
] as const;
const relative = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (value) =>
      !value.includes('\0') &&
      !path.posix.isAbsolute(value) &&
      value.split('/').every((part) => !!part && part !== '.' && part !== '..'),
    'Invalid snapshot member',
  );
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const common = {
  path: relative,
  mode: z.number().int().min(0).max(0o777),
  mtimeNs: z.string().regex(/^-?\d{1,24}$/u),
};
export const snapshotEntrySchema = z.discriminatedUnion('kind', [
  z
    .object({
      ...common,
      kind: z.literal('file'),
      bytes: z.number().int().nonnegative().max(SNAPSHOT_LIMITS.fileBytes),
      sha256: sha,
      links: z.number().int().positive(),
    })
    .strict(),
  z.object({ ...common, kind: z.literal('directory') }).strict(),
  z
    .object({
      ...common,
      kind: z.literal('symlink'),
      target: z
        .string()
        .min(1)
        .max(4096)
        .refine((value) => !value.includes('\0')),
    })
    .strict(),
  z.object({ ...common, kind: z.literal('hardlink'), linkTo: relative }).strict(),
]);
export type SnapshotEntry = z.infer<typeof snapshotEntrySchema>;
export const snapshotManifestSchema = z
  .object({
    format: z.literal('furby-app-backup/v1'),
    id: z.uuid(),
    createdAt: z.iso.datetime(),
    sourceRoot: z.string().min(1).max(4096),
    sourcePhysicalRoot: z.string().min(1).max(4096),
    installationId: z.uuid(),
    ownerId: z.string().min(1).max(200),
    code: z
      .object({
        revision: z
          .string()
          .regex(/^[a-f0-9]{40}$/u)
          .nullable(),
        dirty: z.boolean().nullable(),
      })
      .strict(),
    database: z
      .object({
        path: z.literal('.data/furby-assistant.db'),
        sha256: sha,
        schemaSha256: sha,
        rows: z.record(z.string().max(256), z.number().int().nonnegative()),
      })
      .strict(),
    entries: z.array(snapshotEntrySchema).min(2).max(SNAPSHOT_LIMITS.entries),
    bytes: z.number().int().nonnegative().max(SNAPSHOT_LIMITS.bytes),
    exclusions: z
      .array(z.string())
      .refine((values) => JSON.stringify(values) === JSON.stringify(SNAPSHOT_EXCLUDES)),
    externalDependencies: z.literal(
      'shared Pi auth/skills, Google CLI credentials and outside link/grant targets are not copied',
    ),
  })
  .strict();
export type SnapshotManifest = z.infer<typeof snapshotManifestSchema>;
const holdBase = {
  version: z.literal(1),
  id: z.uuid(),
  sourceSnapshotId: z.uuid(),
  sourceManifestSha256: sha,
  targetRoot: z.string().min(1).max(4096),
  installationId: z.uuid(),
  createdAt: z.iso.datetime(),
};
export const recoveryHoldSchema = z.discriminatedUnion('phase', [
  z.object({ ...holdBase, phase: z.literal('copying') }).strict(),
  z
    .object({
      ...holdBase,
      phase: z.literal('held'),
      restoredAt: z.iso.datetime(),
      restoredDatabaseSha256: sha,
      relocatedPaths: z
        .array(
          z
            .object({
              table: z.enum(['app_threads', 'app_context_heads', 'app_native_attempts']),
              column: z.enum(['session_path', 'path', 'attempt_path', 'snapshot_path']),
              count: z.number().int().nonnegative(),
            })
            .strict(),
        )
        .max(5),
      automaticWork: z.literal('not-started'),
      activation: z.literal('offline recovery review still required'),
    })
    .strict(),
]);

export function validateSnapshotMembers(
  manifest: Pick<SnapshotManifest, 'entries' | 'database' | 'bytes'>,
) {
  const map = new Map(manifest.entries.map((entry) => [entry.path, entry]));
  if (map.size !== manifest.entries.length) throw Error('Duplicate snapshot member');
  for (const entry of manifest.entries) {
    let parent = path.posix.dirname(entry.path);
    while (parent !== '.') {
      if (map.get(parent)?.kind !== 'directory')
        throw Error('Snapshot member has a non-directory parent');
      parent = path.posix.dirname(parent);
    }
    if (
      entry.path === '.data/recovery-hold.json' ||
      (SNAPSHOT_EXCLUDES.includes(entry.path as any) && entry.path !== manifest.database.path)
    )
      throw Error('Snapshot contains transient ownership or recovery state');
    if (
      entry.kind === 'hardlink' &&
      (entry.linkTo === entry.path || map.get(entry.linkTo)?.kind !== 'file')
    )
      throw Error('Snapshot hardlink has no regular-file anchor');
  }
  const database = map.get(manifest.database.path);
  if (database?.kind !== 'file' || database.sha256 !== manifest.database.sha256)
    throw Error('Snapshot database reference does not match');
  if (
    manifest.entries.reduce(
      (count, entry) => count + (entry.kind === 'file' ? entry.bytes : 0),
      0,
    ) !== manifest.bytes
  )
    throw Error('Snapshot byte total does not match');
  return map;
}
