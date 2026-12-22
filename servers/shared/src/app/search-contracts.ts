import { z } from 'zod';

export const SEARCH_LIMITS = Object.freeze({
  queryCharacters: 200,
  ownerPage: 25,
  modelPage: 10,
  snippetCharacters: 320,
  titleCharacters: 160,
  ownerResultBytes: 40_000,
  modelResultBytes: 16_000,
  modelContextBytes: 32_000,
  cursorCharacters: 1024,
});
export const searchFieldsSchema = z
  .object({
    query: z.string().trim().min(1).max(SEARCH_LIMITS.queryCharacters),
    type: z.enum(['messages', 'threads', 'files']),
    before: z.string().max(SEARCH_LIMITS.cursorCharacters).optional(),
  })
  .strict();
export const searchRequestSchema = searchFieldsSchema
  .extend({ agentId: z.uuid().optional() })
  .strict();
export const searchHitSchema = z.object({
  id: z.uuid(),
  kind: z.enum(['message', 'thread', 'file']),
  agentId: z.uuid(),
  agentName: z.string(),
  threadId: z.uuid(),
  taskId: z.uuid().nullable(),
  runId: z.uuid().nullable(),
  messageId: z.uuid().nullable(),
  artifactVersionId: z.uuid().nullable(),
  role: z.string().nullable(),
  title: z.string().max(SEARCH_LIMITS.titleCharacters),
  snippet: z.string().max(SEARCH_LIMITS.snippetCharacters),
  snippetTruncated: z.boolean(),
  createdAt: z.string(),
  availability: z.enum(['available', 'unavailable']).nullable(),
});
export const searchPageSchema = z.object({
  scope: z.object({ mode: z.enum(['owner', 'identity']), agentId: z.uuid().nullable() }),
  query: z.string(),
  type: z.enum(['messages', 'threads', 'files']),
  results: z.array(searchHitSchema).max(SEARCH_LIMITS.ownerPage),
  nextBefore: z.string().nullable(),
});
