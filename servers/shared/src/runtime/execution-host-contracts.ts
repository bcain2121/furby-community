import path from 'node:path';
import { z } from 'zod';
const absolute = z.string().min(1).max(4096).refine(path.isAbsolute);
export const hostModelSchema = z
  .object({
    provider: z.string().min(1).max(128),
    id: z.string().min(1).max(512),
  })
  .strict();
export const hostInitSchema = z
  .object({
    authPath: absolute,
    modelsPath: absolute.nullable(),
    modelsStorePath: absolute,
    runtimeKeys: z.record(z.string().min(1).max(128), z.string().min(1).max(16384)).default({}),
  })
  .strict();
export const hostSelectionSchema = z
  .object({
    requested: z.string().min(1).max(600),
    fallback: z.string().min(1).max(600),
    pinned: z.boolean(),
    physical: z.boolean(),
    thinking: z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']),
    requireThinking: z.boolean(),
  })
  .strict();
export const hostSelectionResultSchema = z
  .object({
    model: hostModelSchema
      .extend({
        input: z
          .array(z.enum(['text', 'image']))
          .min(1)
          .max(2),
        contextWindow: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      })
      .strict(),
    thinking: z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']),
  })
  .strict();
export type HostSelection = z.input<typeof hostSelectionSchema>;
export type HostSelectionResult = z.infer<typeof hostSelectionResultSchema>;
export const hostJobSchema = z
  .object({
    jobId: z.uuid(),
    kind: z.enum(['owner', 'scoped']).default('owner'),
    closedScope: z.enum(['watch', 'peer']).optional(),
    resourcePurpose: z.enum(['interactive', 'scheduled', 'briefing']).default('interactive'),
    budgeted: z.boolean().default(false),
    requireThinking: z.boolean().default(false),
    workspace: absolute,
    agentDir: absolute,
    handoff: z
      .object({
        id: z.uuid(),
        runId: z.uuid(),
        attemptPath: absolute,
        sessionId: z.string().min(1).max(200),
        leafId: z.string().min(1).max(128).nullable(),
        baseSha256: z.string().regex(/^[a-f0-9]{64}$/u),
        baseBytes: z.number().int().nonnegative(),
      })
      .strict(),
    model: hostModelSchema,
    thinking: z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']),
    systemPrompt: z.string().max(200000),
    input: z.string().max(200000),
    attachmentInput: z.boolean().default(false),
    intake: z
      .object({
        message: z.discriminatedUnion('customType', [
          z
            .object({
              customType: z.enum(['furby-assignment', 'furby-task-result']),
              content: z.string().max(220000),
              display: z.literal(true),
              details: z
                .object({
                  runId: z.uuid(),
                  taskId: z.uuid().nullable().optional(),
                  senderAgentId: z.uuid().nullable().optional(),
                })
                .strict(),
            })
            .strict(),
          z
            .object({
              customType: z.literal('furby-watch-observation'),
              content: z.string().max(220000),
              display: z.literal(true),
              details: z.object({ watchId: z.uuid(), analysisId: z.uuid() }).strict(),
            })
            .strict(),
          z
            .object({
              customType: z.literal('furby-browser-handoff'),
              content: z.string().max(220000),
              display: z.literal(true),
              details: z
                .object({
                  runId: z.uuid(),
                  handoffId: z.uuid(),
                  taskId: z.uuid().nullable().optional(),
                })
                .strict(),
            })
            .strict(),
          z
            .object({
              customType: z.literal('furby-reply-context'),
              content: z.string().max(4000),
              display: z.literal(true),
              details: z
                .object({
                  runId: z.uuid(),
                  replyToMessageId: z.uuid(),
                  targetRole: z.enum(['user', 'assistant', 'guidance']),
                  deleted: z.boolean(),
                })
                .strict(),
            })
            .strict(),
        ]),
        prompt: z.string().max(1000),
      })
      .strict()
      .optional(),
    extensionPaths: z.array(absolute).max(128),
    parentTools: z.array(z.json()).max(1024),
    nativeTools: z
      .array(z.enum(['read', 'edit', 'write']))
      .max(3)
      .default([]),
    settings: z.record(z.string(), z.json()).default({}),
    callbackTimeoutMs: z.number().int().min(10).max(3600000),
  })
  .strict();
export const hostEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ready') }).strict(),
  z.object({ type: z.literal('delta'), text: z.string().max(200000) }).strict(),
  z
    .object({
      type: z.literal('tool'),
      name: z.string().min(1).max(256),
      phase: z.enum(['running', 'failed', 'finished']),
    })
    .strict(),
  z
    .object({
      type: z.literal('model'),
      model: hostModelSchema,
      thinking: z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']).optional(),
    })
    .strict(),
]);
const completed = z
  .object({
    kind: z.literal('completed'),
    output: z.string().max(200000),
    model: hostModelSchema,
    contextTokens: z.number().finite().nonnegative().nullable(),
    completion: z
      .object({
        sessionId: z.string().min(1).max(200),
        leafId: z.string().min(1).max(128).nullable(),
        sha256: z.string().regex(/^[a-f0-9]{64}$/u),
      })
      .strict(),
  })
  .strict();
export const hostResultSchema = z.discriminatedUnion('kind', [
  completed,
  z.object({ kind: z.literal('budget-refused') }).strict(),
  z
    .object({
      kind: z.literal('load-failed'),
      errors: z
        .array(z.object({ path: z.string().max(4096), error: z.string().max(8192) }).strict())
        .max(128),
    })
    .strict(),
]);
export type HostInit = z.input<typeof hostInitSchema>;
export type HostJob = z.input<typeof hostJobSchema>;
