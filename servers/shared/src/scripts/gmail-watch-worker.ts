import { gmailAccessToken } from '../integrations/gmail-auth.js';
import { googleCliAccountRevision } from '../integrations/google-cli.js';
import { GmailWatchSourceReader } from '../integrations/gmail-watch-source.js';
import {
  gmailWatchReadSchema,
  GmailWatchError,
  type GmailWatchRead,
} from '../integrations/gmail-watch-contracts.js';

// This worker performs one bounded source read. It has no Pi session, tools or mail-write operation.
const abort = new AbortController();
let prepared = false;
let executed = false;
let reader: GmailWatchSourceReader | undefined;
let input: GmailWatchRead;
let revision = '';
let home: string | undefined;
const finish = (message: unknown) => process.send?.(message, () => process.exit(0));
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
    if (raw?.type === 'prepare' && !prepared) {
      prepared = true;
      input = gmailWatchReadSchema.parse(raw.input);
      revision = raw.accountRevision;
      home = raw.options?.home;
      if (googleCliAccountRevision(input.source.account, home) !== revision)
        throw new GmailWatchError('authority-changed');
      const token = await gmailAccessToken(input.source.account, abort.signal, {
        home,
        tokenUrl: raw.options?.tokenUrl,
      });
      reader = new GmailWatchSourceReader(token, fetch, raw.options?.messageBase);
      await reader.verifyAccount(input.source.account, abort.signal);
      abort.signal.throwIfAborted();
      if (googleCliAccountRevision(input.source.account, home) !== revision)
        throw new GmailWatchError('authority-changed');
      process.send?.({ type: 'ready' });
    } else if (raw?.type === 'execute' && reader && !executed) {
      executed = true;
      abort.signal.throwIfAborted();
      if (googleCliAccountRevision(input.source.account, home) !== revision)
        throw new GmailWatchError('authority-changed');
      const result = await reader.read(input, abort.signal);
      abort.signal.throwIfAborted();
      if (googleCliAccountRevision(input.source.account, home) !== revision)
        throw new GmailWatchError('authority-changed');
      finish({ type: 'result', result });
    } else throw new GmailWatchError('invalid-source');
  } catch (error) {
    finish({
      type: 'failed',
      reason: error instanceof GmailWatchError ? error.reason : 'source-unavailable',
      ...(error instanceof GmailWatchError && error.retryAfterSeconds
        ? { retryAfterSeconds: error.retryAfterSeconds }
        : {}),
    });
  }
});
