import { gmailAccessToken } from '../integrations/gmail-auth.js';
import { googleCliAccountRevision } from '../integrations/google-cli.js';
import { GmailTransport } from '../integrations/gmail-transport.js';
import { gmailAddressSchema, type GmailPacket } from '../app/gmail-message.js';
const abort = new AbortController();
let started = false;
let consumed = false;
let transport: GmailTransport | undefined;
let account = '';
let revision = '';
let home: string | undefined;
let kind: 'send' | 'check';
let packet: GmailPacket;
let providerMessageId: string | null = null;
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
    if (raw?.type === 'prepare' && !started) {
      started = true;
      account = gmailAddressSchema.parse(raw.account);
      revision = raw.accountRevision;
      home = raw.options?.home;
      kind = raw.kind;
      if (!['send', 'check'].includes(kind) || googleCliAccountRevision(account, home) !== revision)
        throw Error();
      packet = raw.packet;
      providerMessageId = raw.providerMessageId ?? null;
      const token = await gmailAccessToken(account, abort.signal, {
        home,
        tokenUrl: raw.options?.tokenUrl,
      });
      transport = new GmailTransport(token, fetch, raw.options?.messageBase);
      await transport.verifyAccount(account, abort.signal);
      abort.signal.throwIfAborted();
      if (googleCliAccountRevision(account, home) !== revision) throw Error();
      process.send?.({ type: 'ready' });
    } else if (raw?.type === 'execute' && transport && !consumed) {
      consumed = true;
      abort.signal.throwIfAborted();
      if (googleCliAccountRevision(account, home) !== revision) throw Error();
      const result =
        kind === 'send'
          ? await transport.send(packet, abort.signal)
          : await transport.reconcile(packet, abort.signal, providerMessageId);
      finish({ type: 'result', result });
    } else throw Error();
  } catch {
    finish({ type: 'preparation-failed' });
  }
});
