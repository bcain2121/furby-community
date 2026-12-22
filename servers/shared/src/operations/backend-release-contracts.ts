import { z } from 'zod';
import { snapshotEntrySchema } from './app-snapshot-contracts.js';
import { serverPackagePlatforms, serverPackageArchitectures } from '../platform/host.js';

export const BACKEND_RELEASE_LIMITS = {
  entries: 100000,
  bytes: 2 * 1024 ** 3,
  manifestBytes: 64 * 1024 ** 2,
  commandMs: 120000,
  workerMs: 600000,
} as const;
export const backendRuntimeSchema = z
  .object({
    format: z.literal('furby-backend-runtime/v1'),
    protocol: z.literal(1),
    stateGeneration: z.union([
      z.literal(1),
      z.literal(2),
      z.literal(3),
      z.literal(4),
      z.literal(5),
      z.literal(6),
      z.literal(7),
      z.literal(8),
      z.literal(9),
      z.literal(10),
    ]),
    coreSchema: z.tuple([z.literal(10), z.literal(11)]),
    recoveryPolicy: z.literal('furby-app-recovery/no-replay-v1'),
    ownedInstallRoot: z.literal(true),
    entryPoint: z.enum(['src/app/server.ts', 'src/app/server.js']),
  })
  .strict();
export const BACKEND_CODE_PATHS = [
  'src',
  'scripts',
  'assets',
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'tsconfig.backend.json',
  '.node-version',
  'backend-runtime.json',
] as const;
export const backendReleaseSchema = z
  .object({
    format: z.literal('furby-backend-package/v1'),
    id: z.uuid(),
    createdAt: z.iso.datetime(),
    sourceCommit: z.string().regex(/^[a-f0-9]{40}$/u),
    packageLockSha256: z.string().regex(/^[a-f0-9]{64}$/u),
    runtime: backendRuntimeSchema,
    platform: z.enum(serverPackagePlatforms),
    arch: z.enum(serverPackageArchitectures),
    node: z.string().regex(/^\d+\.\d+\.\d+$/u),
    nodeAbi: z.string().regex(/^\d{1,5}$/u),
    entries: z.array(snapshotEntrySchema).min(8).max(BACKEND_RELEASE_LIMITS.entries),
    bytes: z.number().int().positive().max(BACKEND_RELEASE_LIMITS.bytes),
  })
  .strict();
export type BackendRelease = z.infer<typeof backendReleaseSchema>;
export const backendGenerationSchema = z
  .object({
    format: z.literal('furby-app-runtime-generation/v1'),
    installationId: z.uuid(),
    minimumReaderGeneration: z.number().int().positive(),
  })
  .strict();
