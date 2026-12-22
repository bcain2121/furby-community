import { GmailAuthorization } from '../integrations/gmail-auth.js';
import { gmailAddressSchema } from '../app/gmail-message.js';

const abort = new AbortController();
let started = false;
let submitted = false;
let auth: GmailAuthorization | undefined;
const finish = (ok: boolean) => {
  process.send?.({ type: 'done', ok }, () => process.exit(0));
};
for (const signal of ['SIGTERM', 'SIGINT'] as const)
  process.on(signal, () => {
    abort.abort();
    setTimeout(() => process.exit(0), 100).unref();
  });
process.on('disconnect', () => {
  abort.abort();
  process.exit(0);
});
process.on('message', async (raw: any) => {
  try {
    if (raw?.type === 'start' && !started) {
      started = true;
      auth = await GmailAuthorization.create(gmailAddressSchema.parse(raw.account), raw.options);
      if (abort.signal.aborted) return;
      process.send?.({ type: 'authorize', url: auth.authorizationUrl });
    } else if (raw?.type === 'input' && auth && !submitted && typeof raw.value === 'string') {
      submitted = true;
      await auth.exchange(raw.value, abort.signal);
      finish(true);
    } else finish(false);
  } catch {
    finish(false);
  }
});
