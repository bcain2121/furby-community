import { z } from 'zod';
import type { TaskCapabilityBinding, TaskCapabilityDriverContext } from './task-capability-contracts.js';

export const OWNER_OPERATION_REVIEW_PATH = '/v1/owner-tool-operations';
export const OWNER_OPERATION_LIMITS = Object.freeze({ retained: 4096, contentBytes: 131072, resultBytes: 262144, timeoutSeconds: 60 });
const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const absolutePath = z.string().min(1).max(4096).refine(v => v.startsWith('/') && !v.includes('\0'), 'Use an exact absolute host path');
const revision = z.number().int().positive();
export const ownerEnvironmentReferenceSchema = z.object({ entryId: z.uuid(), revision }).strict();
export const ownerFileSnapshotSchema = z.object({
  exists: z.boolean(), sha256: hash.nullable(), bytes: z.number().int().nonnegative(),
}).strict();
export const ownerOperationPayloadSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('shell'), command: z.string().min(1).max(16384), cwd: absolutePath,
    environmentKeys: z.array(ownerEnvironmentReferenceSchema).max(8),
    timeoutSeconds: z.number().int().min(1).max(60),
  }).strict(),
  z.object({
    kind: z.literal('host-read'), path: absolutePath, expected: ownerFileSnapshotSchema,
    offset: z.number().int().positive().optional(), limit: z.number().int().positive().max(10000).optional(),
  }).strict(),
  z.object({
    kind: z.literal('host-edit'), path: absolutePath, expected: ownerFileSnapshotSchema,
    edits: z.array(z.object({ oldText: z.string().min(1).max(131072), newText: z.string().max(131072) }).strict()).min(1).max(32),
  }).strict(),
  z.object({
    kind: z.literal('host-write'), path: absolutePath, expected: ownerFileSnapshotSchema,
    content: z.string().max(131072),
  }).strict(),
  z.object({
    kind: z.literal('mcp'), connectionId: z.uuid(), connectionRevision: revision,
    configHash: hash, server: z.string().min(1).max(100), tool: z.string().min(1).max(200),
    toolFingerprint: hash, inputSchema: z.json(), arguments: z.record(z.string(), z.json()),
    environmentKeys: z.array(ownerEnvironmentReferenceSchema).max(8),
  }).strict(),
]);
export type OwnerOperationPayload = z.infer<typeof ownerOperationPayloadSchema>;
export const ownerOperationReviewSchema = z.object({
  operationId: z.uuid(), operationRevision: revision, operationHash: hash,
  operationKind: z.enum(['shell','host-read','host-edit','host-write','mcp']), reviewRef: z.uuid(),
  taskId: z.uuid(), threadId: z.uuid(), agentId: z.uuid(),
  payload: ownerOperationPayloadSchema,
  /** UTF-8 SHA256 of THIS EXACT STRING is operationHash. Render this full string or its full parsed payload. */
  canonicalJson: z.string().max(262144),
  hashAlgorithm: z.literal('sha256-canonical-json-v1'),
}).strict();
export type OwnerOperationReview = z.infer<typeof ownerOperationReviewSchema>;
export const ownerOperationResultSchema = z.object({
  operationId: z.uuid(), operationRevision: revision, operationHash: hash, reviewRef: z.uuid(),
  status: z.enum(['prepared','dispatching','applied','failed','uncertain']),
  receiptId: z.uuid().nullable(), result: z.json().nullable(),
}).strict();
export type OwnerOperationResult = z.infer<typeof ownerOperationResultSchema>;
export interface OwnerOperationPrincipal {
  actorId: string; requestKey: string; decision: 'approve';
  operationKey: string; resourceHash: string;
}
export interface OwnerNativeContext {
  principal: OwnerOperationPrincipal;
  signal: AbortSignal;
  /** Required immediately before every effect after awaits; synchronous and safe inside broker commit transactions. */
  assertCurrent: () => void;
}
export interface OwnerNativeResult {
  status: 'applied' | 'failed' | 'uncertain';
  result: unknown;
}
export interface OwnerMcpAdapter {
  /** Existing app-local approved connection/manifest only. Exact config revision, tool fingerprint and input schema. */
  validate: (payload: Extract<OwnerOperationPayload, {kind:'mcp'}>) => void;
  execute: (payload: Extract<OwnerOperationPayload, {kind:'mcp'}>, context: OwnerNativeContext) => Promise<OwnerNativeResult>;
}
export interface OwnerEnvironmentAdapter {
  validate: (references: {entryId:string; revision:number}[]) => void;
  /** Selected saved key IDs only; never process.env/global Pi credentials or a synthetic owner run. */
  resolve: (references: {entryId:string; revision:number}[], principal: OwnerOperationPrincipal) => Record<string,string>;
}
export interface OwnerOperationDependencies {
  assertSourceCurrent: (binding: TaskCapabilityBinding) => void;
  environment?: OwnerEnvironmentAdapter;
  mcp?: OwnerMcpAdapter;
  /** Must authenticate owner through the actual capability request. */
  capabilityForOwner: (requestId: string, actorId: string) => TaskCapabilityDriverContext['request'];
  capability: (requestId: string) => TaskCapabilityDriverContext['request'];
  clock?: () => number;
}
/**
 * GET /v1/owner-tool-operations/:id/review?requestId=:capabilityRequestId&reviewRef=:uuid
 *   -> OwnerOperationReview (200); only authenticated Companion owner; read-only/no effect.
 * GET /v1/owner-tool-operations/:id/result?requestId=:capabilityRequestId&reviewRef=:uuid
 *   -> OwnerOperationResult; same bound owner authorization.
 * The capability resource references operationId/operationRevision/operationHash/operationKind/reviewRef.
 * operationHash = SHA256 UTF8(canonicalJson), canonicalJson is stable sorted-key JSON
 * {version:'owner-operation-v1',payload:<full exact payload>}. No summary approval.
 * Secret values are forbidden in payload. Environment references remain IDs+saved revisions.
 * MCP arguments may contain an exact {$environmentKey: UUID, revision: N} reference, resolved
 * by the trusted bounded MCP adapter; raw credential values must never be supplied as arguments.
 * This contract never confers standing shell/filesystem/MCP access on the Minion.
 */
