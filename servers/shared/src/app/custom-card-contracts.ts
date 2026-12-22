import { z } from 'zod';

const clean = z.string().trim().min(1);
const fieldId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,63}$/u);

export const customCardMetricItemSchema = z
  .object({
    label: clean.max(80),
    value: clean.max(160),
    detail: z.string().trim().max(120).optional(),
  })
  .strict();

export const customCardSelectOptionSchema = z
  .object({
    id: fieldId,
    label: clean.max(120),
    description: z.string().trim().max(200).optional(),
  })
  .strict();

export const customCardBlockSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('markdown'),
      text: clean.max(4000),
      tone: z.enum(['default', 'info', 'success', 'warning']).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('metrics'),
      items: z.array(customCardMetricItemSchema).min(1).max(8),
    })
    .strict(),
  z
    .object({
      type: z.literal('media'),
      artifactVersionId: z.uuid(),
      caption: z.string().trim().max(300).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('input'),
      id: fieldId,
      label: clean.max(120),
      placeholder: z.string().trim().max(200).optional(),
      defaultValue: z.string().max(2000).optional(),
      multiline: z.boolean().optional(),
      required: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('toggle'),
      id: fieldId,
      label: clean.max(120),
      description: z.string().trim().max(240).optional(),
      defaultValue: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('select'),
      id: fieldId,
      label: clean.max(120),
      multiple: z.boolean().optional(),
      options: z.array(customCardSelectOptionSchema).min(1).max(10),
      defaultValue: z.union([fieldId, z.array(fieldId).max(10)]).optional(),
    })
    .strict(),
]);

export const customCardActionSchema = z
  .object({
    id: fieldId,
    label: clean.max(80),
    style: z.enum(['primary', 'secondary', 'danger']).optional(),
  })
  .strict();

export const presentCustomCardSchema = z
  .object({
    title: clean.max(240),
    subtitle: z.string().trim().max(400).optional(),
    badge: z.string().trim().min(1).max(40).optional(),
    blocks: z.array(customCardBlockSchema).min(1).max(16),
    actions: z.array(customCardActionSchema).max(4).optional(),
    onlyReply: z.boolean().optional(),
  })
  .strict();

export const customCardFieldValueSchema = z.union([
  z.string().max(2000),
  z.boolean(),
  z.array(fieldId).max(10),
]);

export const respondCustomCardSchema = z
  .object({
    actionId: fieldId,
    values: z.record(fieldId, customCardFieldValueSchema).default({}),
    requestKey: z.uuid(),
  })
  .strict();

export const cancelCustomCardTaskSchema = z.object({}).strict();
