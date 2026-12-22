import { z } from 'zod';
import type { AppStore } from './store.js';
import { backendRuntimeSchema } from '../operations/backend-release-contracts.js';

export const runtimeBuildSchema = z
  .object({
    releaseId: z.uuid(),
    sourceCommit: z.string().regex(/^[a-f0-9]{40}$/u),
    manifestSha256: z.string().regex(/^[a-f0-9]{64}$/u),
    stateGeneration: backendRuntimeSchema.shape.stateGeneration,
  })
  .strict();
export type RuntimeBuild = z.infer<typeof runtimeBuildSchema>;
export const runtimeStatusSchema = z
  .object({
    installationId: z.uuid(),
    backend: runtimeBuildSchema.nullable(),
    startedAt: z.iso.datetime(),
    observedAt: z.iso.datetime(),
    transport: z.literal('app'),
    work: z
      .object({
        queued: z.number().int().nonnegative(),
        running: z.number().int().nonnegative(),
        stopping: z.number().int().nonnegative(),
      })
      .strict(),
    automation: z
      .object({
        activeSchedules: z.number().int().nonnegative(),
        activeWatches: z.number().int().nonnegative(),
        sourceIntakeEnabled: z.boolean(),
      })
      .strict(),
    notifications: z.object({ enabled: z.boolean() }).strict(),
  })
  .strict();
/** Owner-only operational facts. No paths, credentials, message text or inferred build identity. */
export function runtimeStatus(
  store: AppStore,
  backend: RuntimeBuild | null,
  startedAt: string,
  sourceIntakeEnabled: boolean,
) {
  const count = (table: string, where: string) =>
    (store.db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${where}`).get() as { n: number })
      .n;
  const notificationsEnabled = store.attention.enabledRoutes().length > 0;
  return runtimeStatusSchema.parse({
    installationId: store.installationId,
    backend,
    startedAt,
    observedAt: new Date().toISOString(),
    transport: 'app',
    work: {
      queued: count('app_runs', "status='queued'"),
      running: count('app_runs', "status='running'"),
      stopping: count('app_runs', "status='cancel_requested'"),
    },
    automation: {
      activeSchedules: count('app_schedules', "status='active'"),
      activeWatches: count('app_watches', "status='active'"),
      sourceIntakeEnabled,
    },
    notifications: { enabled: notificationsEnabled },
  });
}
