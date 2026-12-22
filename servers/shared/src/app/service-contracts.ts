import { z } from 'zod';
import { runtimeBuildSchema, runtimeStatusSchema } from './runtime-status.js';

export const SERVICE_LIMITS = Object.freeze({
  reviewSeconds: 120,
  reviews: 2048,
  commands: 1024,
  doctorCacheMs: 5000,
});
export const serviceRestartReasonSchema = z.enum([
  'available',
  'unmanaged',
  'fixture',
  'manager-disconnected',
]);
export const serviceStatusSchema = z
  .object({
    installationId: z.uuid(),
    instanceId: z.uuid(),
    runtime: runtimeStatusSchema,
    restart: z.object({ supported: z.boolean(), reason: serviceRestartReasonSchema }).strict(),
  })
  .strict();
export const serviceDoctorSchema = z
  .object({
    installationId: z.uuid(),
    instanceId: z.uuid(),
    observedAt: z.iso.datetime(),
    cached: z.boolean(),
    checks: z
      .array(
        z
          .object({ id: z.enum(['sqlite-quick-check', 'foreign-key-check']), passed: z.boolean() })
          .strict(),
      )
      .length(2),
  })
  .strict();
export const createRestartReviewSchema = z
  .object({ requestKey: z.uuid(), instanceId: z.uuid() })
  .strict();
export const restartReviewSchema = z
  .object({
    id: z.uuid(),
    requestKey: z.uuid(),
    installationId: z.uuid(),
    instanceId: z.uuid(),
    managerId: z.uuid(),
    backend: runtimeBuildSchema,
    work: runtimeStatusSchema.shape.work,
    impact: z.literal('interrupt-active-retain-queued-v1'),
    createdAt: z.iso.datetime(),
    expiresAt: z.iso.datetime(),
  })
  .strict();
export const createServiceRestartSchema = z
  .object({ requestKey: z.uuid(), reviewId: z.uuid() })
  .strict();
export const serviceCommandSchema = z
  .object({
    id: z.uuid(),
    requestKey: z.uuid(),
    reviewId: z.uuid(),
    installationId: z.uuid(),
    oldInstanceId: z.uuid(),
    newInstanceId: z.uuid().nullable(),
    backend: runtimeBuildSchema,
    status: z.enum([
      'accepted',
      'draining',
      'awaiting-restart',
      'completed',
      'interrupted',
      'failed',
    ]),
    reason: z
      .enum(['manager-unavailable', 'shutdown-failed', 'server-changed', 'initiator-revoked'])
      .nullable(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .strict();
export const serviceRestartAcceptedSchema = z
  .object({ command: serviceCommandSchema, created: z.boolean() })
  .strict();

/** Supplied only by the sealed-package worker's actual IPC supervisor. No HTTP-provided command/path. */
export interface RuntimeControlHost {
  managerId: string;
  resumeCommandId: string | null;
  connected(): boolean;
  restart(commandId: string, drain: () => Promise<void>): Promise<void>;
}
