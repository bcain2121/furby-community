import { z } from 'zod';
import { watchFieldsSchema } from './watch-contracts.js';
import { scheduleFieldsSchema } from './schedule-contracts.js';

export const RULE_DRAFT_LIMITS = { receipts: 1024, page: 20 } as const;
export const prepareWatchRuleSchema = z
  .object({
    fields: watchFieldsSchema,
    watchId: z.uuid().optional(),
    revision: z.number().int().positive().optional(),
  })
  .strict()
  .refine(
    (value) => (value.watchId === undefined) === (value.revision === undefined),
    'An existing check needs its exact ID and revision',
  );
export const prepareScheduledWorkSchema = z.object({ fields: scheduleFieldsSchema }).strict();
export const ruleDraftSchema = z
  .object({
    id: z.uuid(),
    kind: z.enum(['watch', 'schedule']),
    ruleId: z.uuid(),
    title: z.string(),
    executorId: z.uuid(),
    status: z.enum(['draft', 'active', 'paused', 'needs_review', 'gap', 'completed', 'archived']),
    revision: z.number().int().positive(),
    preparedRevision: z.number().int().positive(),
    sourceAgentId: z.uuid(),
    sourceThreadId: z.uuid(),
    sourceRunId: z.uuid(),
    createdAt: z.iso.datetime(),
  })
  .strict();
export const ruleDraftPageRequestSchema = z
  .object({ before: z.uuid().optional(), ownerView: z.literal('true').optional() })
  .strict();
export const ruleDraftPageSchema = z
  .object({
    threadId: z.uuid(),
    drafts: z.array(ruleDraftSchema).max(RULE_DRAFT_LIMITS.page),
    nextBefore: z.uuid().nullable(),
  })
  .strict();
export const ruleDraftAcceptedSchema = z
  .object({ proposal: ruleDraftSchema, replayed: z.boolean(), activated: z.literal(false) })
  .strict();

export const manageScheduleSchema = z
  .object({
    action: z.enum(['list', 'inspect', 'pause', 'stop', 'archive', 'resume']),
    id: z.uuid().optional(),
    revision: z.number().int().positive().optional(),
  })
  .strict()
  .refine(
    (value) => value.action === 'list' || value.id !== undefined,
    'Name the schedule ID from list',
  )
  .refine(
    (value) => ['list', 'inspect'].includes(value.action) || value.revision !== undefined,
    'Inspect the current revision before changing a schedule',
  );
export const manageCheckSchema = z
  .object({
    action: z.enum(['inspect', 'update', 'pause', 'resume', 'stop', 'revoke', 'archive']),
    id: z.uuid(),
    revision: z.number().int().positive().optional(),
    fields: watchFieldsSchema.optional(),
  })
  .strict()
  .refine(
    (value) => value.action === 'inspect' || value.revision !== undefined,
    'Inspect the current revision before changing a check',
  )
  .refine(
    (value) => (value.action === 'update') === (value.fields !== undefined),
    'Supply exact fields only when updating a check',
  );
