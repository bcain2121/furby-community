import { z } from 'zod';

export const DEVICE_PAGE_SIZE = 50;
export const deviceSchema = z.looseObject({
  id: z.uuid(),
  name: z.string(),
  status: z.enum(['pending', 'active', 'expired', 'revoked']),
  createdAt: z.iso.datetime(),
  approvedAt: z.iso.datetime().nullable(),
  revokedAt: z.iso.datetime().nullable(),
  expiresAt: z.number().int().nonnegative(),
  lastSeenAt: z.iso.datetime().nullable(),
  pairingChallenge: z
    .string()
    .regex(/^[A-F0-9]{10}$/u)
    .nullable()
    .optional(),
});
export const devicePageRequestSchema = z.object({ before: z.uuid().optional() }).strict();
export const devicePageSchema = z.looseObject({
  devices: z.array(deviceSchema).max(DEVICE_PAGE_SIZE),
  currentDeviceId: z.uuid(),
  installationId: z.uuid(),
  nextBefore: z.uuid().nullable(),
  serverTime: z.iso.datetime(),
});
export const deviceDetailSchema = z.looseObject({
  device: deviceSchema,
  currentDeviceId: z.uuid(),
  installationId: z.uuid(),
  serverTime: z.iso.datetime(),
});

export const pairingWindowSchema = z.looseObject({
  open: z.boolean(),
  windowId: z.uuid().nullable(),
  openedAt: z.number().int().nonnegative().nullable(),
  expiresAt: z.number().int().nonnegative().nullable(),
  serverTime: z.number().int().nonnegative(),
});
export const openPairingWindowSchema = z.object({ requestKey: z.uuid() }).strict();
export const closePairingWindowSchema = z.object({ windowId: z.uuid() }).strict();
export const approvePairingSchema = z
  .object({ code: z.string().regex(/^[A-F0-9]{10}$/u), expiresAt: z.number().int().nonnegative() })
  .strict();
