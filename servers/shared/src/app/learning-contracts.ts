import { z } from 'zod';

export const LEARNING_LIMITS = Object.freeze({
  records: 2000,
  page: 50,
  contextRecords: 10,
  contextCharacters: 20_000,
  modelResultBytes: 20_000,
  versions: 100,
});
export const procedureSchema = z
  .object({
    when: z.string().trim().min(1).max(1000),
    steps: z.array(z.string().trim().min(1).max(1000)).min(1).max(12),
    outcome: z.string().trim().max(1000),
  })
  .strict();
export const learningFields = z
  .object({
    kind: z.enum(['fact', 'preference', 'procedure']).default('fact'),
    title: z.string().trim().max(160).default(''),
    content: z.string().trim().max(8000).default(''),
    procedure: procedureSchema.nullable().default(null),
  })
  .strict();
export const createLearningSchema = learningFields.extend({ requestKey: z.uuid() });
export const changeLearningSchema = learningFields.extend({
  revision: z.number().int().positive(),
  requestKey: z.uuid(),
});
export const deleteLearningSchema = z
  .object({ revision: z.number().int().positive(), requestKey: z.uuid() })
  .strict();
export const learningSchema = z.looseObject({
  id: z.uuid(),
  agentId: z.uuid(),
  kind: z.enum(['fact', 'preference', 'procedure']),
  title: z.string(),
  content: z.string(),
  procedure: procedureSchema.nullable(),
  revision: z.number().int().positive(),
  deleted: z.boolean(),
  sourceThreadId: z.uuid().nullable(),
  sourceRunId: z.uuid().nullable(),
  changedBy: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export const learningPageSchema = z.looseObject({
  memories: z.array(learningSchema).max(LEARNING_LIMITS.page),
  nextBefore: z.string().nullable(),
  epoch: z.string(),
});
