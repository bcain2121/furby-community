import { z } from 'zod';
import { mcpNameSchema, mcpServerSchema } from '../runtime/mcp-config.js';
import { providerLinkSchema, providerPromptSchema } from './provider-contracts.js';

export const CONNECTION_LIMITS = {
  connections: 16,
  retained: 128,
  requests: 2048,
  operations: 2048,
  calls: 32768,
  discoverySeconds: 30,
  authSeconds: 300,
  reviewSeconds: 300,
  manifestBytes: 256 * 1024,
  declarationBytes: 32768,
  tools: 128,
  resources: 128,
} as const;
export const connectionModeSchema = z.enum(['direct', 'codemode', 'deferred']);
export const connectionToolSchema = z.looseObject({
  key: z.string().min(1).max(256),
  name: z.string().min(1).max(100),
  description: z.string().max(8192),
  declaration: z.record(z.string(), z.unknown()),
  fingerprint: z.string().length(64),
});
export const connectionResourceSchema = z.looseObject({
  uri: z.string().min(1).max(2048),
  name: z.string().max(256),
  description: z.string().max(2048).optional(),
  mimeType: z.string().max(128).optional(),
});
export const connectionManifestSchema = z.object({
  tools: z.array(connectionToolSchema).max(CONNECTION_LIMITS.tools),
  resources: z.array(connectionResourceSchema).max(CONNECTION_LIMITS.resources),
  templates: z
    .array(z.object({ uriTemplate: z.string().max(2048), name: z.string().max(256) }))
    .max(CONNECTION_LIMITS.resources),
});
export const connectionAccessSchema = z.object({
  companionId: z.uuid(),
  discoveryId: z.uuid(),
  configHash: z.string().length(64),
  tools: z
    .array(z.object({ key: z.string().max(256), mode: connectionModeSchema }))
    .max(CONNECTION_LIMITS.tools),
  resources: z.array(z.string().max(2048)).max(CONNECTION_LIMITS.resources),
  resourceMode: connectionModeSchema,
});
export const connectionOperationSchema = z.looseObject({
  id: z.uuid(),
  connectionId: z.uuid(),
  kind: z.enum(['discover', 'login', 'logout']),
  status: z.enum([
    'running',
    'connected',
    'needs-auth',
    'succeeded',
    'failed',
    'uncertain',
    'cancelled',
    'expired',
  ]),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  expiresAt: z.number().int(),
  configHash: z.string().length(64),
  manifest: connectionManifestSchema.nullable(),
  reason: z.string().max(100).nullable(),
  prompt: providerPromptSchema.nullable(),
  link: providerLinkSchema.nullable(),
});
export const connectionSchema = z.looseObject({
  id: z.uuid(),
  name: mcpNameSchema,
  config: z.unknown(),
  revision: z.number().int().positive(),
  status: z.enum(['saved', 'enabled', 'disabled', 'removed', 'review-required']),
  configHash: z.string().length(64),
  access: connectionAccessSchema.nullable(),
  latestOperation: connectionOperationSchema.nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export const connectionCatalogSchema = z.looseObject({
  revision: z.number().int().nonnegative(),
  connections: z.array(connectionSchema).max(CONNECTION_LIMITS.retained),
  companionId: z.uuid(),
});
const controls = { revision: z.number().int().nonnegative(), requestKey: z.uuid() };
export const importConnectionsSchema = z
  .object({
    ...controls,
    entries: z
      .array(z.object({ name: mcpNameSchema, config: mcpServerSchema }))
      .min(1)
      .max(CONNECTION_LIMITS.connections),
  })
  .strict();
export const changeConnectionSchema = z
  .object({ ...controls, name: mcpNameSchema, config: mcpServerSchema })
  .strict();
export const connectionActionSchema = z
  .object({ ...controls, action: z.enum(['disable', 'remove']) })
  .strict();
export const approveConnectionSchema = connectionAccessSchema
  .omit({ configHash: true })
  .extend(controls)
  .strict();
export const startConnectionOperationSchema = z
  .object({
    revision: z.number().int().positive(),
    requestKey: z.uuid(),
    kind: z.enum(['discover', 'login', 'logout']),
  })
  .strict();
