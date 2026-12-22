import { z } from 'zod';
import { AppError } from './errors.js';
import type { ValidationIssue } from './validation-contracts.js';
export class RequestValidationError extends AppError {
  constructor(readonly issues: ValidationIssue[]) {
    super(400, 'Invalid request fields', 'invalid_request_fields');
  }
}
/** Schema names and bounded indices only. Never include values, unknown keys or issue messages. */
export function validationIssues(
  error: z.ZodError,
  fields: ReadonlySet<string>,
): ValidationIssue[] {
  return error.issues.slice(0, 8).map((issue) => ({
    path: issue.path
      .slice(0, 6)
      .map((part, index) =>
        typeof part === 'number' && Number.isInteger(part) && part >= 0 && part <= 100000
          ? part
          : index === 0 && typeof part === 'string' && part.length <= 64 && fields.has(part)
            ? part
            : '*',
      ),
    code: issue.code,
  }));
}
export function parseRouteInput<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  const fields = new Set<string>(schema instanceof z.ZodObject ? Object.keys(schema.shape) : []);
  throw new RequestValidationError(validationIssues(result.error, fields));
}
/** Recheck after all asynchronous intake, including a malformed body, before any feature effect. */
export async function readRouteInput<T>(
  schema: z.ZodType<T>,
  read: () => Promise<unknown>,
  authorize: () => void,
): Promise<T> {
  let input: unknown;
  try {
    input = await read();
  } catch (error) {
    authorize();
    throw error;
  }
  authorize();
  return parseRouteInput(schema, input);
}
