import { z } from 'zod';
import { gmailAddressSchema } from './gmail-message.js';
import { providerPromptSchema, providerLinkSchema } from './provider-contracts.js';

export const GMAIL_AUTH_LIMITS = { attempts: 2048, seconds: 300, inputBytes: 8192 } as const;
export const startGmailAuthSchema = z
  .object({ account: gmailAddressSchema, requestKey: z.uuid() })
  .strict();
const address = z.email().max(254);
export const gmailCatalogSchema = z.looseObject({
  clientConfigured: z.boolean(),
  installed: z.boolean(),
  version: z.string().nullable(),
  problem: z.string().nullable(),
  accounts: z.array(z.object({ email: address, configured: z.boolean() })).max(32),
  suggestedAccounts: z.array(address).max(32),
  checkedAt: z.iso.datetime(),
});
export const gmailAuthSchema = z.looseObject({
  id: z.uuid(),
  account: address,
  status: z.enum([
    'running',
    'waiting',
    'succeeded',
    'failed',
    'uncertain',
    'cancelled',
    'expired',
  ]),
  reason: z.string().max(100).nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  expiresAt: z.number().int().nonnegative(),
  prompt: providerPromptSchema.nullable(),
  link: providerLinkSchema.nullable(),
});
