import { z } from 'zod';
import {
  providerIdSchema,
  providerPromptSchema,
  providerLinkSchema,
} from './provider-contracts.js';
const common = { id: z.uuid(), installationId: z.uuid(), providerId: providerIdSchema };
export const hostedAuthRequestSchema = z.discriminatedUnion('operation', [
  z
    .object({ ...common, operation: z.literal('login'), method: z.enum(['api_key', 'oauth']) })
    .strict(),
  z.object({ ...common, operation: z.literal('logout'), method: z.null() }).strict(),
]);
export type ProviderAuthRequest = z.infer<typeof hostedAuthRequestSchema>;
export type ProviderAuthNotice =
  | { type: 'prompt'; prompt: z.infer<typeof providerPromptSchema> }
  | { type: 'prompt-ended'; id: string }
  | { type: 'link'; link: z.infer<typeof providerLinkSchema> }
  | { type: 'done'; ok: boolean };
export const hostedAuthEventSchema = z
  .object({
    authId: z.uuid(),
    event: z.discriminatedUnion('type', [
      z.object({ type: z.literal('link'), link: providerLinkSchema }).strict(),
      z.object({ type: z.literal('prompt-ended'), id: z.uuid() }).strict(),
    ]),
  })
  .strict();
export const hostedAuthPromptSchema = z
  .object({ authId: z.uuid(), prompt: providerPromptSchema })
  .strict();
export interface ProviderAuthOperation {
  /** Actual native callback/SDK settlement and cache release, or confirmed host cleanup. */
  settled: Promise<void>;
  input(promptId: string, value: string): Promise<void>;
  cancel(): void;
}
