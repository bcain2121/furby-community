import { AppError } from './errors.js';
import { rejectAuthChatInput } from './auth-input-policy.js';
import { redactText } from '../observability/logger.js';

/** Rule text is durable reference material; recognized credentials belong in protected setup. */
export function rejectSavedRuleInput(text: string) {
  rejectAuthChatInput(text);
  if (
    redactText(text) !== text ||
    /-----BEGIN (?:[A-Z ]*PRIVATE KEY|PGP PRIVATE KEY)|\b(?:password|api[_ -]?key|access[_ -]?token|refresh[_ -]?token|client[_ -]?secret)\s*(?:is|:|=)\s*\S+/iu.test(
      text,
    )
  )
    throw new AppError(
      400,
      'Use protected service-key or connection setup; credentials cannot be saved in rule text',
    );
}
