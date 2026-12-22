import { z } from 'zod';

export const WORKSPACE_LIMITS = Object.freeze({
  fileBytes: 131_072,
  readCharacters: 32_000,
  directoryEntries: 100,
  grants: 512,
  workers: 2,
  operationSeconds: 10,
  workspaceBytes: 64 * 1024 * 1024,
  workspaceFiles: 1000,
  workspaceDirectories: 128,
});
export const fileOperationSchema = z.enum(['list', 'read', 'write']);
const fields = {
  path: z.string().min(1).max(1024).default('.'),
  scope: z.enum(['file', 'directory']).default('directory'),
  operations: z.array(fileOperationSchema).min(1).max(3),
  maxBytes: z
    .number()
    .int()
    .min(1)
    .max(WORKSPACE_LIMITS.fileBytes)
    .default(WORKSPACE_LIMITS.fileBytes),
  expiresAt: z.number().int().positive().nullable().default(null),
  delegableTo: z.array(z.uuid()).max(32).default([]),
};
export const createAccessSchema = z
  .object({ agentId: z.uuid(), resourceAgentId: z.uuid(), ...fields, requestKey: z.uuid() })
  .strict();
export const updateAccessSchema = z
  .object({
    path: fields.path.removeDefault().optional(),
    scope: fields.scope.removeDefault().optional(),
    operations: fields.operations.optional(),
    maxBytes: fields.maxBytes.removeDefault().optional(),
    expiresAt: fields.expiresAt.removeDefault().optional(),
    delegableTo: fields.delegableTo.removeDefault().optional(),
    revision: z.number().int().positive(),
  })
  .strict();
export const delegateAccessSchema = z
  .object({ parentId: z.uuid(), agentId: z.uuid(), ...fields })
  .omit({ delegableTo: true })
  .strict();
export const revokeAccessSchema = z.object({ revision: z.number().int().positive() }).strict();
export const accessSchema = z.looseObject({
  id: z.uuid(),
  agentId: z.uuid(),
  resourceAgentId: z.uuid(),
  parentId: z.uuid().nullable(),
  path: z.string(),
  scope: z.enum(['file', 'directory']),
  operations: z.array(fileOperationSchema),
  maxBytes: z.number().int(),
  expiresAt: z.number().int().nullable(),
  delegableTo: z.array(z.uuid()),
  status: z.enum(['active', 'revoked', 'expired', 'suspended', 'out_of_scope']),
  revision: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const workspaceRequestSchema = z
  .object({
    grantId: z.uuid(),
    path: z.string().min(1).max(1024),
    operation: fileOperationSchema,
    content: z.string().max(WORKSPACE_LIMITS.fileBytes).optional(),
    expectedHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable()
      .optional(),
    before: z.string().max(255).optional(),
    offset: z.number().int().nonnegative().optional(),
  })
  .strict();
export const fileEffectSchema = z.looseObject({
  id: z.uuid(),
  runId: z.uuid(),
  agentId: z.uuid(),
  grantId: z.uuid(),
  resourceAgentId: z.uuid(),
  path: z.string(),
  status: z.enum(['committing', 'completed', 'failed', 'uncertain']),
  error: z.string().nullable(),
  result: z.unknown(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

/** A single normalized logical path, never an OS path, URL or traversal expression. */
export function workspacePath(value: string) {
  if (value === '.') return value;
  const parts = value.split('/');
  if (
    value !== value.normalize('NFC') ||
    Buffer.byteLength(value) > 1024 ||
    parts.length > 32 ||
    /[\\\x00-\x1f\x7f]/.test(value) ||
    parts.some(
      (p) => !p || p === '.' || p === '..' || p.startsWith('.furby-') || Buffer.byteLength(p) > 255,
    )
  )
    throw Error('Use a normalized relative workspace path');
  return value;
}
