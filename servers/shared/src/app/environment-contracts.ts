import { z } from 'zod';

export const ENVIRONMENT_LIMITS = {
  entriesPerAgent: 64,
  retained: 4096,
  receipts: 16384,
  requests: 4096,
  valueBytes: 8192,
  selectedKeys: 8,
} as const;
// These values must never change the server, loader, shell startup or shared Pi identity.
const reserved =
  /^(?:PATH|HOME|USER|LOGNAME|SHELL|ENV|BASH_ENV|SHELLOPTS|BASHOPTS|IFS|CDPATH|TMPDIR|TMP|TEMP|NODE_OPTIONS|NODE_PATH|PYTHONPATH|PYTHONHOME|RUBYOPT|PERL5OPT|GIT_CONFIG.*|LD_.*|DYLD_.*|PI_.*|FURBY_.*)$/;
export const environmentNameSchema = z
  .string()
  .regex(/^[A-Z][A-Z0-9_]{0,95}$/)
  .refine(
    (value) => !reserved.test(value),
    'Use a service variable, not a runtime or shell configuration variable',
  );
export const environmentSetupFieldsSchema = z
  .object({
    name: environmentNameSchema,
    label: z.string().trim().min(1).max(120),
    purpose: z.string().trim().min(1).max(500),
  })
  .strict();
export const writeEnvironmentSchema = z
  .object({
    requestKey: z.uuid(),
    revision: z.number().int().nonnegative(),
    name: environmentNameSchema,
    label: z.string().trim().min(1).max(120),
    value: z
      .string()
      .min(1)
      .max(ENVIRONMENT_LIMITS.valueBytes)
      .refine(
        (value) =>
          Buffer.byteLength(value) <= ENVIRONMENT_LIMITS.valueBytes &&
          !value.includes('\0') &&
          Buffer.from(value).toString('utf8') === value,
        'Enter a bounded literal service key',
      ),
    setupRequestId: z.uuid().optional(),
    shareWithAgentId: z.uuid().optional(),
  })
  .strict();
export const removeEnvironmentSchema = z
  .object({ revision: z.number().int().positive(), requestKey: z.uuid() })
  .strict();
export const shareEnvironmentSchema = z
  .object({ revision: z.number().int().positive(), agentId: z.uuid(), requestKey: z.uuid() })
  .strict();
export const environmentEntrySchema = z.object({
  id: z.uuid(),
  agentId: z.uuid(),
  name: environmentNameSchema,
  label: z.string(),
  revision: z.number().int().positive(),
  status: z.enum(['saved', 'removed']),
  masked: z.literal('••••••••'),
  sharedWith: z.array(z.uuid()),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export const environmentSetupSchema = z.object({
  id: z.uuid(),
  agentId: z.uuid(),
  requestedBy: z.uuid(),
  threadId: z.uuid(),
  runId: z.uuid(),
  name: environmentNameSchema,
  label: z.string(),
  purpose: z.string(),
  status: z.enum(['pending', 'fulfilled', 'dismissed']),
  entryId: z.uuid().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export const environmentCatalogSchema = z.object({
  agentId: z.uuid(),
  ownerAgentId: z.uuid(),
  entries: z.array(environmentEntrySchema),
  requests: z.array(environmentSetupSchema),
  ownerChoices: z.array(environmentEntrySchema),
  usage: z.enum(['interactive-companion-shell', 'scoped-tools-only']),
  limits: z.object({
    entriesPerAgent: z.number(),
    valueBytes: z.number(),
    selectedKeys: z.number(),
  }),
});
export const environmentReceiptSchema = z.object({
  requestKey: z.uuid(),
  entryId: z.uuid(),
  agentId: z.uuid(),
  operation: z.enum(['save', 'remove', 'share', 'unshare']),
  recipientId: z.uuid().nullable(),
  acceptedRevision: z.number().int().positive(),
  createdAt: z.iso.datetime(),
});
export const abandonEnvironmentSchema = z.object({
  status: z.enum(['accepted', 'abandoned']),
  requestKey: z.uuid(),
  receipt: environmentReceiptSchema.nullable(),
});
