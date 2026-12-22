import { z } from 'zod';

export const validationIssueSchema = z
  .object({
    path: z.array(z.union([z.string().max(64), z.number().int().min(0).max(100_000)])).max(6),
    code: z.string().min(1).max(40),
  })
  .strict();
export type ValidationIssue = z.infer<typeof validationIssueSchema>;
