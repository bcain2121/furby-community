import { isMcpAuthReply } from '../runtime/mcp-phone-auth.js';
import { AppError } from './errors.js';
export function protectedAuthInput(text: string) {
  return (
    isMcpAuthReply(text) ||
    /https?:\/\/[^\s]*[?&](?:code_challenge|device_code|user_code)=/i.test(text)
  );
}
export function rejectAuthChatInput(text: string) {
  if (protectedAuthInput(text))
    throw new AppError(
      400,
      'Use the protected sign-in form in Connections or Provider setup. Authorization callbacks are not accepted as chat, task or guidance input.',
    );
}
