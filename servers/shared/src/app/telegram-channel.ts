import { Bot } from 'grammy';
import { z } from 'zod';
import type { AppStore } from './store.js';
import type { AppRunService } from './runner.js';
import { AppError } from './errors.js';
import { protectedAuthInput } from './auth-input-policy.js';
import { APP_LIMITS } from './contracts.js';
import { TelegramChannelJournal, type ChannelUpdate } from './telegram-channel-journal.js';
import { TelegramChannelDelivery } from './telegram-channel-delivery.js';
import {
  TELEGRAM_CHANNEL_LIMITS,
  telegramChannelStatusSchema,
} from './telegram-channel-contracts.js';
import { acquireProcessLock } from '../operations/process-lock.js';

export interface SharedTelegramOptions {
  bot: Bot;
  ownerTelegramId: number;
  coalesceMs?: number;
  poll?: boolean;
  clock?: () => number;
}
const installedBots = new WeakSet<Bot>();
const protectedInput = (text: string) =>
  protectedAuthInput(text) ||
  /https?:\/\/[^\s]*[?#&](?:code|state|access_token|id_token|refresh_token|code_verifier|client_secret|device_code|user_code|code_challenge)=/iu.test(
    text,
  );
const stopText = (text: string) => /^(?:stop|please stop|stop please|stop now)[.!]?$/iu.test(text);
export const TELEGRAM_IDLE_FALLBACK_MS = 5000;
export const TELEGRAM_TRANSACTION_RETRY_MS = 250;
const ATTENTION_RETRY_MS = 1000;
const IGNORED_WAKE_TYPES = new Set(['run.delta', 'run.tool', 'run.progress', 'debug.input']);
/** Thin optional transport over the app's one owner, canonical admissions and existing Pi workers. */
export class SharedTelegramChannel {
  private state: 'starting' | 'ready' | 'polling' | 'stopped' | 'polling-failed' | 'attention' =
    'starting';
  private timer?: NodeJS.Timeout;
  private timerDueAt: number | null = null;
  private lastTickAt = 0;
  private wakeQueued = false;
  private pendingRefresh = false;
  private unsubscribe?: () => void;
  private release?: () => void;
  private journal?: TelegramChannelJournal;
  private delivery?: TelegramChannelDelivery;
  private polling?: Promise<void>;
  private stopping = false;
  private ownsPolling = false;
  private stopPromise?: Promise<void>;
  private constructor(
    private store: AppStore,
    private runner: AppRunService,
    readonly options: SharedTelegramOptions,
    private intakeAllowed: () => boolean,
  ) {}
  static async start(
    store: AppStore,
    runner: AppRunService,
    options: SharedTelegramOptions,
    intakeAllowed: () => boolean,
  ) {
    const channel = new SharedTelegramChannel(store, runner, options, intakeAllowed);
    try {
      await channel.start();
      return channel;
    } catch (error) {
      await channel.stop();
      throw error;
    }
  }
  private async start() {
    z.number().int().positive().safe().parse(this.options.ownerTelegramId);
    const coalesce = z
      .number()
      .int()
      .min(0)
      .max(10000)
      .parse(this.options.coalesceMs ?? 800);
    this.release = acquireProcessLock(this.store.root, 'telegram-channel');
    if (this.options.bot.isRunning() || installedBots.has(this.options.bot))
      throw Error('Shared Telegram requires a fresh bot without another poller or middleware');
    try {
      await this.options.bot.init(AbortSignal.timeout(15000) as Parameters<Bot['init']>[0]);
    } catch {
      throw new AppError(
        503,
        'Telegram initialization failed. Inspect the configured bot access without copying its token into chat.',
      );
    }
    const botId = z.number().int().positive().safe().parse(this.options.bot.botInfo.id);
    this.journal = new TelegramChannelJournal(
      this.store,
      botId,
      this.options.ownerTelegramId,
      coalesce,
      this.options.clock,
    );
    this.delivery = new TelegramChannelDelivery(
      this.journal,
      this.options.bot,
      (hadInflightWake, attemptedSend) => this.onDeliverySettled(hadInflightWake, attemptedSend),
    );
    installedBots.add(this.options.bot);
    this.options.bot.catch(() => {
      /* No update, callback, provider text or token enters process logs. */
    });
    this.options.bot.on('message:text', async (ctx) => {
      if (
        ctx.from?.id !== this.options.ownerTelegramId ||
        ctx.chat.type !== 'private' ||
        ctx.chat.id !== this.options.ownerTelegramId
      )
        return;
      const text = ctx.message.text;
      if (protectedInput(text)) {
        await ctx.deleteMessage().catch(() => undefined);
        await ctx
          .reply(
            'Use Furby’s protected Connections or Provider setup form. Sign-in callbacks are not chat messages.',
          )
          .catch(() => undefined);
        return;
      }
      if (this.stopping || !this.intakeAllowed()) {
        await ctx
          .reply('Furby is restarting. This message was not accepted; resend after reconnection.')
          .catch(() => undefined);
        return;
      }
      const input = {
        updateId: ctx.update.update_id,
        messageId: ctx.message.message_id,
        text,
        ...(ctx.message.reply_to_message
          ? { replyToMessageId: ctx.message.reply_to_message.message_id }
          : {}),
      };
      try {
        this.receive(input);
      } catch (error) {
        try {
          this.journal?.reject(input, 'input-rejected');
          this.schedule();
        } catch {
          /* Existing receipt or storage bound stays authoritative. */
        }
        await ctx
          .reply(
            error instanceof AppError
              ? error.message
              : error instanceof z.ZodError
                ? 'The target reference is invalid. Use /help; no agent input was admitted.'
                : 'This Telegram input could not be confirmed. Inspect its saved intake before resending.',
          )
          .catch(() => undefined);
      }
    });
    // grammY cancels the long poll on stop, then sends one final offset acknowledgement without a signal.
    // Bound that last network request too; a lost acknowledgement can be replayed safely through our update journal.
    this.options.bot.api.config.use((previous, method, payload, signal) =>
      previous(
        method,
        payload,
        signal ??
          (this.stopping && method === 'getUpdates'
            ? (AbortSignal.timeout(15000) as unknown as typeof signal)
            : undefined),
      ),
    );
    this.state = 'ready';
    this.unsubscribe = this.store.changes.subscribe((types) => {
      if ([...types].some((type) => !IGNORED_WAKE_TYPES.has(type))) this.tick();
    });
    this.tick();
    if (this.options.poll !== false) {
      this.ownsPolling = true;
      this.polling = this.options.bot
        .start({
          allowed_updates: ['message'],
          onStart: () => {
            this.state = 'polling';
          },
        })
        .catch(() => {
          if (!this.stopping) this.state = 'polling-failed';
        });
    }
  }
  private main() {
    return this.store.agents().find((agent) => agent.role === 'companion')!;
  }
  private receive(input: ChannelUpdate) {
    z.number().int().nonnegative().safe().parse(input.updateId);
    z.number().int().positive().safe().parse(input.messageId);
    if (!input.text.trim() || input.text.length > APP_LIMITS.messageCharacters)
      throw new AppError(400, 'Use a nonempty text message within Furby’s text limit.');
    const journal = this.journal!;
    if (journal.prior(input)) return;
    if (this.intakeAllowed() && journal.flush()) this.runner.tick();
    const text = input.text.trim(),
      main = this.main();
    const command = text.match(/^[!/]([a-z]+)(?:@[^\s]+)?(?:\s+([\s\S]*))?$/iu);
    let threadId = main.mainThreadId,
      body = text;
    if (
      input.replyToMessageId &&
      (!command || (command[1].toLowerCase() === 'stop' && !command[2]?.trim()))
    )
      threadId = journal.replyThread(input.replyToMessageId);
    if (command) {
      const action = command[1].toLowerCase(),
        args = command[2]?.trim() ?? '';
      if (['help', 'start', 'status', 'minions'].includes(action)) {
        const reply =
          action === 'minions'
            ? this.store
                .agents()
                .filter((a) => a.role === 'minion')
                .map((a) => `${a.name} · ${a.status}\n/minion ${a.id} your message`)
                .join('\n\n') || 'No Minions configured.'
            : action === 'status'
              ? `Shared Furby · ${main.name}\nDefault thread: ${threadId}\n${this.status().pendingInputs} pending inputs · ${this.status().uncertainDeliveries} unconfirmed deliveries`
              : `Ordinary text goes to ${main.name}.\n/minions lists explicit Minion targets.\n/minion AGENT_ID message\n/thread THREAD_ID message\n/stop [THREAD_ID] stops known work, without repeating it.\nUse the Furby app for protected setup, files, drafts and detailed controls.`;
        journal.inspect(input, threadId, reply);
        this.delivery!.tick();
        this.schedule();
        return;
      }
      if (action === 'stop') {
        if (args) threadId = z.uuid().parse(args);
        this.stopInput(input, threadId);
        return;
      }
      if (action === 'minion' || action === 'thread') {
        const match = args.match(/^([a-f0-9-]{36})\s+([\s\S]+)$/u);
        if (!match) {
          journal.reject(input, 'input-rejected');
          throw new AppError(
            400,
            'Name the exact target and message: /minion AGENT_ID message or /thread THREAD_ID message.',
          );
        }
        if (action === 'minion') {
          const agent = this.store.agent(z.uuid().parse(match[1]));
          if (agent.role !== 'minion' || agent.parentId !== main.id)
            throw new AppError(403, 'Use /minions to select an existing Minion.');
          threadId = agent.mainThreadId;
        } else threadId = z.uuid().parse(match[1]);
        body = match[2].trim();
      } else {
        journal.reject(input, 'input-rejected');
        throw new AppError(
          400,
          'This command is not supported in shared mode. Use /help or the Furby app; no model was called.',
        );
      }
    } else if (stopText(text)) {
      this.stopInput(input, threadId);
      return;
    }
    if (stopText(body)) {
      this.stopInput(input, threadId);
      return;
    }
    // Keep the original transport input for diagnostics; canonical content excludes the routing command.
    try {
      journal.accept(input, threadId, body);
    } catch (error) {
      try {
        journal.reject(input, 'unsupported-target');
      } catch {
        /* Never replace a committed receipt or leak a raw storage error. */
      }
      throw error;
    }
    this.tick();
  }
  private stopInput(input: ChannelUpdate, threadId: string) {
    this.runner.stopRecorded(() => {
      const result = this.journal!.stop(input, threadId);
      return { value: result.row.id, runs: result.created ? result.runs : [] };
    });
    this.delivery!.tick();
    this.schedule();
  }
  private deferPostTransactionWake() {
    if (this.stopping || !this.store.db.open) return;
    this.pendingRefresh = true;
    if (this.wakeQueued) return;
    this.wakeQueued = true;
    queueMicrotask(() => {
      this.wakeQueued = false;
      if (this.stopping || !this.store.db.open || !this.journal || !this.delivery) return;
      if (this.store.db.inTransaction) {
        // Never recursively queueMicrotask while a manual/async transaction stays open; preserve pendingRefresh for timer fallback.
        this.schedule();
        return;
      }
      this.tick();
    });
  }
  private onDeliverySettled(hadInflightWake: boolean, attemptedSend: boolean) {
    if (this.stopping || !this.store.db.open || !this.journal || !this.delivery) return;
    if (this.store.db.inTransaction) {
      this.pendingRefresh = true;
      this.schedule();
      return;
    }
    if ((hadInflightWake || attemptedSend) && !this.delivery.attention) {
      try {
        if (hadInflightWake && this.intakeAllowed() && this.journal.flush()) this.runner.tick();
        this.delivery.rescan();
        if (this.state === 'attention')
          this.state = this.options.bot.isRunning() ? 'polling' : 'ready';
      } catch {
        this.state = 'attention';
      }
    }
    this.schedule(true);
  }
  private clearTimer() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.timerDueAt = null;
  }
  private schedule(rearm = false) {
    if (this.stopping || !this.store.db.open || !this.journal || !this.delivery) {
      this.clearTimer();
      return;
    }
    const now = this.journal.clock();
    if (this.store.db.inTransaction) {
      // While an external SQLite transaction remains open, retain pendingRefresh, ignore cached/stale
      // deadlines, and arm one bounded future retry without sliding an already-armed valid retry.
      this.pendingRefresh = true;
      const retryDueAt = now + TELEGRAM_TRANSACTION_RETRY_MS;
      if (this.timer && this.timerDueAt !== null && this.timerDueAt <= retryDueAt) return;
      this.clearTimer();
      this.timerDueAt = retryDueAt;
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.timerDueAt = null;
        this.tick();
      }, TELEGRAM_TRANSACTION_RETRY_MS);
      this.timer.unref();
      return;
    }
    const fallbackMs =
      this.state === 'attention' || this.delivery.attention
        ? ATTENTION_RETRY_MS
        : TELEGRAM_IDLE_FALLBACK_MS;
    let targetDueAt = (this.lastTickAt || now) + fallbackMs;
    if (this.intakeAllowed() && this.state !== 'attention') {
      const flushAt = this.journal.nextFlushAt;
      if (flushAt !== null && flushAt < targetDueAt) targetDueAt = flushAt;
    }
    if (!this.delivery.busy && !this.delivery.attention) {
      const wakeAt = this.delivery.nextWakeAt;
      if (wakeAt !== null && wakeAt < targetDueAt) targetDueAt = wakeAt;
    }
    if (!rearm && this.timer && this.timerDueAt !== null && this.timerDueAt <= targetDueAt) return;
    this.clearTimer();
    const delay = Math.max(1, targetDueAt - now);
    this.timerDueAt = now + delay;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.timerDueAt = null;
      this.tick();
    }, delay);
    this.timer.unref();
  }
  private tick() {
    if (this.stopping || !this.store.db.open) return;
    if (this.store.db.inTransaction) {
      this.deferPostTransactionWake();
      return;
    }
    try {
      this.lastTickAt = this.journal!.clock();
      if (this.pendingRefresh) {
        this.pendingRefresh = false;
        this.journal!.refreshPendingFlushAt();
      }
      if (this.intakeAllowed() && this.journal!.flush()) this.runner.tick();
      this.delivery!.tick();
      if (this.state === 'attention')
        this.state = this.options.bot.isRunning() ? 'polling' : 'ready';
    } catch {
      this.state = 'attention';
    } finally {
      this.schedule(true);
    }
  }
  status() {
    return telegramStatus(
      this.store,
      this.journal
        ? {
            journal: this.journal,
            state: this.delivery?.attention ? 'attention' : this.state,
            polling: this.options.bot.isRunning(),
          }
        : undefined,
    );
  }
  beforeAppAdmission(threadId: string) {
    if (!this.journal || !this.store.db.open) return;
    try {
      for (let n = 0; n < TELEGRAM_CHANNEL_LIMITS.pending; n++) {
        if (
          !this.store.db
            .prepare("SELECT 1 FROM app_telegram_inputs WHERE thread_id=? AND status='pending'")
            .get(threadId)
        )
          return;
        if (!this.journal.flush(threadId)) break;
      }
      if (
        this.store.db
          .prepare("SELECT 1 FROM app_telegram_inputs WHERE thread_id=? AND status='pending'")
          .get(threadId)
      )
        throw new AppError(
          429,
          'Earlier Telegram inputs are waiting for capacity. Wait before sending another message.',
        );
    } finally {
      if (!this.stopping && this.store.db.open) {
        if (this.store.db.inTransaction) this.deferPostTransactionWake();
        else if (this.delivery) {
          this.journal.refreshPendingFlushAt();
          this.delivery.tick();
          this.schedule();
        }
      }
    }
  }
  history(before?: number) {
    if (!this.journal) throw new AppError(503, 'Telegram binding is not ready');
    return this.journal.history(before, process.env);
  }
  stop() {
    if (this.stopPromise) return this.stopPromise;
    this.stopping = true;
    this.wakeQueued = false;
    this.pendingRefresh = false;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.clearTimer();
    this.stopPromise = (async () => {
      const sending = this.delivery?.stop();
      if (this.ownsPolling && this.options.bot.isRunning())
        try {
          await this.options.bot.stop();
        } catch {
          /* Final offset acknowledgement can fail; the durable intake journal prevents duplicate admission on restart. */
        }
      await this.polling;
      await sending;
      this.state = 'stopped';
      this.release?.();
      this.release = undefined;
    })();
    return this.stopPromise;
  }
}
export function telegramStatus(
  store: AppStore,
  active?: { journal: TelegramChannelJournal; state: string; polling: boolean },
  starting = false,
) {
  const main = store.agents().find((a) => a.role === 'companion')!;
  const count = (table: string, where: string) =>
    store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)
      ? (
          store.db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${where}`).get() as {
            n: number;
          }
        ).n
      : 0;
  const retained = store.db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='app_telegram_binding'")
    .get()
    ? (store.db.prepare('SELECT id,bot_id FROM app_telegram_binding WHERE singleton=1').get() as
        { id: string; bot_id: number } | undefined)
    : undefined;
  const uncertain = count('app_telegram_outbox', "status='uncertain'"),
    blocked = count('app_telegram_outbox', "status='blocked'");
  let state = active?.state ?? (starting ? 'starting' : 'not-configured');
  if (active && (uncertain || blocked) && ['ready', 'polling'].includes(state)) state = 'attention';
  return telegramChannelStatusSchema.parse({
    installationId: store.installationId,
    configured: !!active || starting,
    bindingId: active?.journal.bindingId ?? retained?.id ?? null,
    botId: active?.journal.botId ?? retained?.bot_id ?? null,
    state,
    polling: active?.polling ?? false,
    defaultAgentId: main.id,
    defaultThreadId: main.mainThreadId,
    pendingInputs: count('app_telegram_inputs', "status='pending'"),
    pendingDeliveries: count('app_telegram_outbox', "status IN ('pending','sending')"),
    uncertainDeliveries: uncertain,
    blockedDeliveries: blocked,
    capabilities: active
      ? ['text', 'explicit-minion', 'explicit-thread', 'stop', 'inspection']
      : [],
    limits: TELEGRAM_CHANNEL_LIMITS,
  });
}
