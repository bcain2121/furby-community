import { z } from 'zod';

const slug = z.string().regex(/^[a-z][a-z0-9-]{1,63}$/u);
export const extensionActionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list') }).strict(),
  z
    .object({
      action: z.literal('create'),
      slug,
      name: z.string().trim().min(1).max(120),
      description: z.string().max(2000).default(''),
    })
    .strict(),
  z.object({ action: z.enum(['inspect', 'reload', 'disable', 'rollback']), id: z.uuid() }).strict(),
  z
    .object({
      action: z.literal('test'),
      id: z.uuid(),
      tool: z.string().min(1).max(128),
      arguments: z.record(z.string(), z.json()).default({}),
    })
    .strict(),
  z
    .object({
      action: z.literal('share'),
      id: z.uuid(),
      agentId: z.uuid(),
      enabled: z.boolean(),
      tools: z.array(z.string().min(1).max(128)).max(32),
    })
    .strict(),
]);
export type ExtensionAction = z.infer<typeof extensionActionSchema>;
export const extensionRequestSchema = z
  .object({ requestKey: z.uuid(), operation: extensionActionSchema })
  .strict();
export const extensionViewSchema = z.object({
  id: z.uuid(),
  slug,
  name: z.string(),
  description: z.string(),
  entryPath: z.string(),
  status: z.enum(['draft', 'enabled', 'disabled']),
  revision: z.number().int(),
  activeHash: z.string().nullable(),
  previousHash: z.string().nullable(),
  lastError: z.string().nullable(),
  tools: z.array(
    z.object({
      name: z.string(),
      label: z.string(),
      description: z.string(),
      parameters: z.json(),
    }),
  ),
  updatedAt: z.string(),
});
