import { z } from 'zod';

export const PROVIDER_LIMITS = {
  attemptSeconds: 300,
  attempts: 2048,
  inputBytes: 8192,
  promptSteps: 32,
  testSeconds: 30,
  testOutputTokens: 16,
} as const;
export const providerIdSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u);
export const providerSchema = z.looseObject({
  id: providerIdSchema,
  name: z.string().max(200),
  configured: z.boolean(),
  source: z
    .enum([
      'stored',
      'runtime',
      'environment',
      'fallback',
      'models_json_key',
      'models_json_command',
    ])
    .nullable(),
  storedType: z.enum(['api_key', 'oauth']).nullable(),
  methods: z.array(z.enum(['api_key', 'oauth'])),
  chatModels: z.number().int().nonnegative(),
});
export const providerCatalogSchema = z.looseObject({
  providers: z.array(providerSchema).max(1024),
  checkedAt: z.iso.datetime(),
});
export const startProviderAuthSchema = z.discriminatedUnion('operation', [
  z
    .object({
      operation: z.literal('login'),
      providerId: providerIdSchema,
      method: z.enum(['api_key', 'oauth']),
      requestKey: z.uuid(),
    })
    .strict(),
  z
    .object({ operation: z.literal('logout'), providerId: providerIdSchema, requestKey: z.uuid() })
    .strict(),
]);
export const providerPromptSchema = z.object({
  id: z.uuid(),
  type: z.enum(['text', 'secret', 'select', 'manual_code']),
  message: z.string().max(1000),
  options: z
    .array(z.object({ id: z.string().max(200), label: z.string().max(300) }))
    .max(32)
    .optional(),
});
export const providerLinkSchema = z.object({
  type: z.enum(['auth_url', 'device_code']),
  url: z.string().max(3000),
  userCode: z.string().max(128).optional(),
});
export const providerAttemptSchema = z.looseObject({
  id: z.uuid(),
  providerId: providerIdSchema,
  operation: z.enum(['login', 'logout']),
  method: z.enum(['api_key', 'oauth']).nullable(),
  status: z.enum([
    'starting',
    'running',
    'waiting',
    'succeeded',
    'uncertain',
    'cancelled',
    'expired',
  ]),
  createdAt: z.iso.datetime(),
  expiresAt: z.number().int(),
  updatedAt: z.iso.datetime(),
  refreshNeeded: z.boolean(),
  reason: z
    .enum([
      'unsupported-method',
      'worker-stopped',
      'native-operation-incomplete',
      'device-revoked',
      'setup-expired',
      'owner-cancelled',
      'server-restart',
      'server-stopped',
    ])
    .nullable(),
  prompt: providerPromptSchema.nullable(),
  link: providerLinkSchema.nullable(),
});
export const providerInputSchema = z
  .object({ promptId: z.uuid(), value: z.string().min(1).max(PROVIDER_LIMITS.inputBytes) })
  .strict();
export const providerRefreshSchema = z.object({ providerId: providerIdSchema }).strict();
export const providerTestRequestSchema = z
  .object({ providerId: providerIdSchema, model: z.string().min(3).max(300), requestKey: z.uuid() })
  .strict();
export const providerTestSchema = z.looseObject({
  id: z.uuid(),
  providerId: providerIdSchema,
  model: z.string(),
  status: z.enum(['running', 'succeeded', 'uncertain']),
  inputTokens: z.number().nonnegative(),
  outputTokens: z.number().nonnegative(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
