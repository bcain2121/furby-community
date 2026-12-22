import { z } from 'zod';

export const TASK_CAPABILITY_FEATURE = 'task-capability-requests-v1';
export const TASK_CAPABILITY_PATH = '/v1/task-capability-requests';
export const TASK_CAPABILITY_LIMITS = Object.freeze({
  pendingPerTask: 1, retained: 4096, maxLifetimeMs: 24 * 60 * 60 * 1000,
  leaseMs: 30_000, operationTimeoutMs: 15_000, recoveryBatch: 16,
});
const revision = z.number().int().positive();
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const shortId = z.string().min(1).max(200);
// References and exact scopes only. Secret values, tool arguments and owner tokens are forbidden.
export const taskCapabilityResourceSchema = z.discriminatedUnion('driver', [
  z.object({
    driver: z.literal('owner-tool-operation'), operationId: z.uuid(),
    operationRevision: revision, operationHash: digest,
    operationKind: z.enum(['shell', 'host-read', 'host-edit', 'host-write', 'mcp']),
    reviewRef: z.uuid(),
  }).strict(),
  z.object({
    driver: z.literal('integration-grant'), connectionId: z.uuid(),
    searchId: z.uuid(), toolkit: z.string().regex(/^[a-z][a-z0-9_]{0,79}$/u),
    accountId: shortId, enabled: z.literal(true),
  }).strict(),
  z.object({
    driver: z.literal('workspace-grant'), resourceAgentId: z.uuid(),
    path: z.string().min(1).max(1024), scope: z.enum(['file', 'directory']),
    operations: z.array(z.enum(['read', 'write', 'list'])).min(1).max(3),
    maxBytes: z.number().int().positive().max(131_072),
    parentGrantId: z.uuid().nullable(),
  }).strict(),
  z.object({
    driver: z.literal('environment-key'), entryId: z.uuid(), entryRevision: revision,
    enabled: z.literal(true),
  }).strict(),
  z.object({
    driver: z.literal('extension-grant'), extensionId: z.uuid(),
    extensionRevision: revision, tools: z.array(z.string().min(1).max(128)).min(1).max(32),
    enabled: z.literal(true),
  }).strict(),
]);
export type TaskCapabilityResource = z.infer<typeof taskCapabilityResourceSchema>;
export type TaskCapabilityDriverKind = TaskCapabilityResource['driver'];
export const taskCapabilitySourceSchema = z.object({
  kind: z.enum(['owner', 'schedule', 'watch']), id: shortId,
  revision, eventId: z.string().min(1).max(512), installationId: z.uuid(),
}).strict();
export const taskCapabilityBindingSchema = z.object({
  taskId: z.uuid(), runId: z.uuid(), executorId: z.uuid(), threadId: z.uuid(),
  latestRunId: z.uuid(), fence: revision, source: taskCapabilitySourceSchema,
  parentGrantRevisions: z.array(z.object({
    driver: z.enum(['integration-grant', 'workspace-grant', 'environment-key', 'extension-grant', 'owner-tool-operation']),
    id: shortId, revision,
  }).strict()).max(32),
}).strict();
export type TaskCapabilityBinding = z.infer<typeof taskCapabilityBindingSchema>;
export const taskCapabilityStatusSchema = z.enum([
  'pending', 'approved', 'applying', 'uncertain', 'granted', 'resuming', 'resumed',
  'denied', 'failed', 'expired', 'cancelled', 'stale',
]);
export const taskCapabilityRequestSchema = z.object({
  id: z.uuid(), kind: z.literal('capability-request'), taskId: z.uuid(),
  threadId: z.uuid(), companionThreadId: z.uuid(), agentId: z.uuid(),
  binding: taskCapabilityBindingSchema, resource: taskCapabilityResourceSchema,
  argsHash: digest, reason: z.string().min(1).max(1000),
  expiresAt: z.iso.datetime(), revision, reviewHash: digest,
  status: taskCapabilityStatusSchema,
  resumeStatus: z.enum(['blocked', 'pending', 'resumed']),
  grantReceipt: z.object({
    operationKey: z.uuid(), resourceHash: digest, receiptId: shortId,
  }).strict().nullable(),
  continuationRunId: z.uuid().nullable(), createdAt: z.iso.datetime(), updatedAt: z.iso.datetime(),
}).strict();
export type TaskCapabilityRequest = z.infer<typeof taskCapabilityRequestSchema>;
export const taskCapabilityDecisionSchema = z.object({
  decision: z.enum(['approve', 'decline']), revision, requestKey: z.uuid(), reviewHash: digest,
}).strict();
export type TaskCapabilityDecision = z.infer<typeof taskCapabilityDecisionSchema>;
export const taskCapabilityDecisionResponseSchema = z.object({
  request: taskCapabilityRequestSchema, accepted: z.boolean(),
}).strict();
export type TaskCapabilityDecisionResponse = z.infer<typeof taskCapabilityDecisionResponseSchema>;
export const createTaskCapabilitySchema = z.object({
  requestKey: z.uuid(), binding: taskCapabilityBindingSchema, resource: taskCapabilityResourceSchema,
  argsHash: digest, reason: z.string().min(1).max(1000), expiresAt: z.iso.datetime(),
}).strict();
export type CreateTaskCapability = z.infer<typeof createTaskCapabilitySchema>;
export type TaskCapabilityGrantReceipt = NonNullable<TaskCapabilityRequest['grantReceipt']>;
export type TaskCapabilityGrantOutcome =
  | { status: 'applied' | 'failed'; receipt: TaskCapabilityGrantReceipt }
  | { status: 'not-applied' }
  | { status: 'uncertain' };
export interface TaskCapabilityDriverContext {
  request: TaskCapabilityRequest;
  operationKey: string;
  resourceHash: string;
  /** Actual authenticated device decision; never synthesize an owner run or inherit its role. */
  ownerDecision: { actorId: string; requestKey: string; decision: 'approve' };
  signal: AbortSignal;
  /** Recheck immediately before a broker commits an effect after any await. */
  assertCurrent: () => void;
}
/** Trusted adapters must use the existing brokers, exact scope, and durable operation-key receipts. */
export interface TaskCapabilityDriver {
  validate: (request: CreateTaskCapability) => void;
  apply: (context: TaskCapabilityDriverContext) => Promise<TaskCapabilityGrantOutcome>;
  /** Read/reconcile only. not-applied MUST prove definitive absence AND that the prior attempt can never commit later. */
  reconcile: (context: TaskCapabilityDriverContext) => Promise<TaskCapabilityGrantOutcome>;
}
export interface TaskCapabilityDependencies {
  drivers: Partial<Record<TaskCapabilityDriverKind, TaskCapabilityDriver>>;
  /** Synchronous: compare durable source/latest-turn/parent-grant revisions; throw on any change. */
  assertCurrent: (request: CreateTaskCapability) => void;
  /** Authenticated paired owner, in the Companion stream. Rechecked at decision commit. */
  assertOwner: (actorId: string, companionThreadId: string) => void;
  /** Normal AppTasks admission with this durable idempotency key; never hand-run app_runs. */
  resume: (request: TaskCapabilityRequest, continuationKey: string, assertCurrent: () => void) => Promise<{ runId: string }>;
  onChange?: (request: TaskCapabilityRequest) => void;
  wake?: () => void;
  clock?: () => number;
  /** Trusted bounded worker setting; tests may use a short deadline. */
  operationTimeoutMs?: number;
}
/**
 * Opt-in projection only: kind=capability-request; include=capability-request on actions/resolve.
 * GET /v1/task-capability-requests/:id -> TaskCapabilityRequest
 * POST /v1/task-capability-requests/:id/decision -> { request, accepted }
 * First decision: 202; identical request-key replay: 200; stale/hash/key conflict: 409.
 * No secret entry here. Existing PUT /v1/agents/:agentId/environment/:entryId handles native
 * protected entry; this workflow only shares an already saved entry at its exact revision.
 * Installing this schema requires the integrating reader-generation guard before activation.
 */
