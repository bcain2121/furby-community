import { z } from 'zod';

export const MODEL_POLICY_LIMITS = Object.freeze({
  models: 16,
  requests: 2048,
  outputTokens: 1_000_000,
  calls: 500,
  contextBytes: 16 * 1024 * 1024,
});
export const modelThinkingSchema = z.enum([
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);
export const modelRouteSchema = z
  .object({
    model: z.string().trim().min(1).max(200),
    thinking: modelThinkingSchema,
    policyRevision: z.number().int().nonnegative(),
  })
  .strict();
export const changeModelDefaultSchema = z
  .object({
    model: z.string().trim().min(1).max(200),
    thinking: modelThinkingSchema,
    revision: z.number().int().positive(),
    requestKey: z.uuid(),
  })
  .strict();
const taskSelectionReceipt = { revision: z.number().int().nonnegative(), requestKey: z.uuid() };
export const changeTaskModelSchema = z.discriminatedUnion('mode', [
  z
    .object({
      mode: z.literal('pin'),
      model: z.string().trim().min(1).max(200),
      thinking: modelThinkingSchema,
      ...taskSelectionReceipt,
    })
    .strict(),
  z
    .object({
      mode: z.literal('resume'),
      policyRevision: z.number().int().nonnegative(),
      ...taskSelectionReceipt,
    })
    .strict(),
  z.object({ mode: z.literal('default'), ...taskSelectionReceipt }).strict(),
]);
export const taskModelSelectionSchema = z.object({
  taskId: z.uuid(),
  executorId: z.uuid(),
  revision: z.number().int().nonnegative(),
  mode: z.enum(['pin', 'automatic', 'default']),
  modelPin: z.string().nullable(),
  thinkingPin: modelThinkingSchema.nullable(),
  route: modelRouteSchema.nullable(),
});
export const taskModelAcceptedSchema = z.object({
  selection: taskModelSelectionSchema,
  replayed: z.boolean(),
  acceptedRevision: z.number().int().positive(),
});
export const modelPolicyFieldsSchema = z
  .object({
    automatic: z.boolean(),
    allowed: z
      .array(
        z
          .object({
            model: z.string().trim().min(1).max(200),
            thinking: z.array(modelThinkingSchema).min(1).max(7),
          })
          .strict(),
      )
      .max(MODEL_POLICY_LIMITS.models),
    maxSeconds: z.number().int().min(30).max(3600),
    maxToolCalls: z.number().int().min(1).max(500),
    maxOutputTokens: z.number().int().min(1).max(MODEL_POLICY_LIMITS.outputTokens).default(8192),
    maxProviderCalls: z.number().int().min(1).max(MODEL_POLICY_LIMITS.calls),
    maxContextBytes: z.number().int().min(1024).max(MODEL_POLICY_LIMITS.contextBytes).default(512 * 1024),
  })
  .strict()
  .refine(
    (value) => !value.automatic || value.allowed.length > 0,
    'Choose at least one allowed model before enabling automatic routing',
  );
export const changeModelPolicySchema = modelPolicyFieldsSchema.safeExtend({
  revision: z.number().int().nonnegative(),
  requestKey: z.uuid(),
});
export const modelPolicySchema = modelPolicyFieldsSchema.safeExtend({
  agentId: z.uuid(),
  revision: z.number().int().nonnegative(),
});
export const modelPolicyAcceptedSchema = z.object({
  policy: modelPolicySchema,
  replayed: z.boolean(),
  acceptedRevision: z.number().int().positive(),
});
export const modelDescriptorSchema = z.object({
  id: z.string(),
  name: z.string(),
  provider: z.string(),
  thinkingLevels: z.array(modelThinkingSchema).optional(),
  input: z.array(z.string()).optional(),
  contextWindow: z.number().int().positive().optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  taskCompatible: z.boolean().optional(),
});
export type AppModelDescriptor = z.infer<typeof modelDescriptorSchema>;
export type ModelPolicy = z.infer<typeof modelPolicySchema>;
export type ModelRoute = z.infer<typeof modelRouteSchema>;
export const modelRunSchema = z.object({
  mode: z.enum(['pin', 'automatic', 'default']),
  policyRevision: z.number().int().nonnegative(),
  requestedThinking: modelThinkingSchema,
  effectiveThinking: modelThinkingSchema.nullable(),
  maxOutputTokens: z.number().int(),
  maxProviderCalls: z.number().int(),
  maxContextBytes: z.number().int(),
  maxSeconds: z.number().int(),
  maxToolCalls: z.number().int(),
  providerCalls: z.number().int(),
  outputTokens: z.number().int(),
  reservedTokens: z.number().int(),
  inputTokens: z.number().int(),
  uncertainCalls: z.number().int(),
});

export function defaultModelPolicy(agentId: string): ModelPolicy {
  return {
    agentId,
    revision: 0,
    automatic: false,
    allowed: [],
    maxSeconds: 1800,
    maxToolCalls: 128,
    maxOutputTokens: 65536,
    maxProviderCalls: 150,
    maxContextBytes: 8 * 1024 * 1024,
  };
}
