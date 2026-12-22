import { z } from 'zod';

export const browserActionSchema = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('navigate'), url: z.url().max(2048) }).strict(),
  z.object({ operation: z.literal('inspect') }).strict(),
  z.object({ operation: z.literal('frame') }).strict(),
  z.object({ operation: z.literal('back') }).strict(),
  z
    .object({
      operation: z.literal('click'),
      x: z.number().min(0).max(1200),
      y: z.number().min(0).max(800),
    })
    .strict(),
  z.object({ operation: z.literal('type'), text: z.string().max(6000) }).strict(),
  z
    .object({
      operation: z.literal('key'),
      key: z.enum([
        'Enter',
        'Tab',
        'Escape',
        'Backspace',
        'ArrowUp',
        'ArrowDown',
        'ArrowLeft',
        'ArrowRight',
      ]),
    })
    .strict(),
  z
    .object({ operation: z.literal('scroll'), delta: z.number().int().min(-2000).max(2000) })
    .strict(),
]);
export const browserStartSchema = z.object({ waitForReady: z.boolean().optional() }).strict();
export const browserSessionSchema = z.object({ sessionId: z.uuid() }).strict();
export const browserControlSchema = browserSessionSchema.extend({
  mode: z.enum(['owner', 'agent']),
});
export const browserRequestSchema = browserSessionSchema.extend({ action: browserActionSchema });
export const browserPageSchema = z.object({
  url: z.string(),
  title: z.string(),
  width: z.literal(1200),
  height: z.literal(800),
  pageId: z.uuid().optional(),
  text: z.string().optional(),
  controls: z.array(z.object({ label: z.string(), x: z.number(), y: z.number() })).optional(),
  jpeg: z.string().optional(),
});
export const browserStatusSchema = z.object({
  available: z.boolean(),
  engine: z.literal('camoufox'),
  running: z.boolean(),
  starting: z.boolean().optional(),
  error: z.string().max(300).nullable().optional(),
  sessionId: z.uuid().nullable(),
  mode: z.enum(['owner', 'agent']),
  page: browserPageSchema,
});
