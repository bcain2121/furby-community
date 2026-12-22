import { z } from 'zod';

const clean = z.string().trim().min(1);
export const reactionRequestSchema = z.object({ emoji: z.string().max(32).nullable() }).strict();
export const choiceOptionInputSchema = z.union([
  clean.max(240),
  z
    .object({
      label: clean.max(240),
      description: z.string().trim().max(300).optional(),
      recommended: z.boolean().optional(),
    })
    .strict(),
]);
export const askChoicesSchema = z
  .object({
    title: clean.max(240),
    body: z.string().max(2000).default(''),
    options: z.array(choiceOptionInputSchema).min(1).max(8),
  })
  .strict();
export const cardReferenceSchema = z
  .object({
    kind: z.enum(['choice', 'message-draft', 'rule-draft', 'directory', 'trigger-handoff-draft']),
    id: z.uuid(),
  })
  .strict();
export const repostCardSchema = cardReferenceSchema.extend({ requestKey: z.uuid() });
export const chooseCardSchema = z.object({ option: z.string().regex(/^[A-H]$/u) }).strict();
export const cancelTaskChoiceSchema = z.object({}).strict();
export const deleteMessageRequestSchema = z.object({ requestKey: z.uuid() }).strict();
export const messageReplyPreviewSchema = z
  .object({
    messageId: z.uuid(),
    role: z.enum(['user', 'assistant', 'guidance']),
    excerpt: z.string().max(240),
    deleted: z.boolean(),
    hasAttachments: z.boolean().optional(),
    hasVoice: z.boolean().optional(),
  })
  .strict();
