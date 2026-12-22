import fs from 'node:fs';
import path from 'node:path';
import { Bot } from 'grammy';
import { isMcpAuthReply } from '../runtime/mcp-phone-auth.js';
import { TelegramIntake } from './intake.js';
import { textParts, type OutboundInput } from './outbox.js';
import { maintenanceCommand } from './maintenance.js';
import { redactText } from '../observability/logger.js';
import { autoRetry } from '@grammyjs/auto-retry';
import { config } from '../config/env.js';
import { transcribeAudio } from '../audio/transcription.js';
import { openDatabase } from '../db/database.js';
import { updateMediaPreview } from '../db/media.js';
import { PreferenceStore } from '../storage/preferences.js';
import { createTelegramCommandHandler, type TelegramResearchControl } from './commands.js';
import { saveTelegramMedia } from './media.js';
import { sendTelegramMarkdownChunks } from './telegram-delivery.js';
import { escapeTelegramHtml } from './telegram-format.js';
import {
  InteractiveMessageBroker,
  combineInteractiveMessages,
  type InteractiveMessage,
} from '../runtime/interactive-message-broker.js';
import type { FurbyPiRuntime } from '../runtime/pi-session.js';

function escapeHtml(text: string) {
  return escapeTelegramHtml(text);
}

function code(text: string) {
  return `<code>${escapeHtml(text)}</code>`;
}

function telegramErrorDetails(error: unknown) {
  const record = error && typeof error === 'object' ? (error as Record<string, any>) : {};
  return {
    name: error instanceof Error ? error.name : undefined,
    message: config.logModelContent
      ? redactText(error instanceof Error ? error.message : String(error))
      : undefined,
    errorCode: record.error_code ?? record.error?.error_code,
    description: config.logModelContent
      ? redactText(String(record.description ?? record.error?.description ?? ''))
      : undefined,
    retryAfter: record.parameters?.retry_after ?? record.error?.parameters?.retry_after,
    method: record.method,
  };
}

function logTelegramRuntime(event: string, details: Record<string, unknown> = {}) {
  try {
    const logPath = path.join(config.rootDir, 'logs', 'telegram-runtime.jsonl');
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.appendFileSync(
      logPath,
      `${JSON.stringify({ timestamp: new Date().toISOString(), event, ...details })}\n`,
    );
  } catch {
    // Runtime logging must never interfere with Telegram delivery.
  }
}

export function createTelegramBot(
  runtime: FurbyPiRuntime,
  preferences: PreferenceStore,
  research?: TelegramResearchControl,
  options: {
    bot?: Bot;
    databaseFactory?: typeof openDatabase;
    enqueue?: (input: OutboundInput) => unknown;
    restart?: (
      userId: number,
      chatId: number,
      updateId: number,
      acknowledge: () => Promise<unknown>,
    ) => Promise<void>;
  } = {},
) {
  const bot = options.bot ?? new Bot(config.telegramBotToken);
  const intake = new TelegramIntake(options.databaseFactory ?? openDatabase);
  let preparationTail = Promise.resolve();
  let generation = 0;
  let restarting = false;
  const preparation = new WeakMap<
    object,
    { prior: Promise<void>; release: () => void; generation: number }
  >();
  bot.api.config.use(autoRetry({ maxDelaySeconds: 60, maxRetryAttempts: 3 }));
  const handleCommand = createTelegramCommandHandler(runtime, preferences, research);
  const broker = new InteractiveMessageBroker<number>(config.telegramCoalesceMs);

  bot.catch((failure) => {
    logTelegramRuntime('update_handler.failed', telegramErrorDetails(failure.error));
    console.error('[telegram] update handler failed', failure.error);
    void failure.ctx
      .reply('❌ That update failed, but Furby is still running. Please try again.')
      .catch(() => undefined);
  });

  void bot.api
    .setMyCommands([
      { command: 'help', description: 'Show Furby help' },
      { command: 'commands', description: 'Show commands and Pi passthrough help' },
      { command: 'status', description: 'Show runtime status' },
      { command: 'model', description: 'Toggle/list quick-select models' },
      { command: 'models', description: 'List available authenticated models' },
      { command: 'thinking', description: 'Show/set/cycle model thinking levels' },
      { command: 'skills', description: 'List loaded Pi skills' },
      { command: 'mcp', description: 'Configure and manage MCP servers' },
      { command: 'files', description: 'List recent uploads' },
      { command: 'memories', description: 'Search Furby memories' },
      { command: 'transcript', description: 'Show latest voice transcript' },
      { command: 'sendfile', description: 'Send a vault file/photo back to Telegram' },
      { command: 'schedule', description: 'Manage scheduled tasks' },
      { command: 'research', description: 'Manage background Deep Research' },
      { command: 'security', description: 'Show/set security mode' },
      { command: 'reset', description: 'Reset current Pi session' },
      {
        command: 'reload',
        description: 'Refresh session resources on next message; retain history',
      },
      { command: 'stop', description: 'Cancel the current conversational request' },
      { command: 'restart', description: 'Restart Furby and reload configuration (owner only)' },
      { command: 'health', description: 'Show worker and delivery health' },
      {
        command: 'compact',
        description: 'Summarize earlier context while preserving session history',
      },
      { command: 'fieldy', description: 'List or retry Fieldy recordings' },
      { command: 'delivery', description: 'List or retry outgoing results' },
    ])
    .catch((error) => console.warn('[telegram] setMyCommands failed', error));

  bot.use(async (ctx, next) => {
    const userId = ctx.from?.id;
    if (
      !userId ||
      userId !== config.telegramUserId ||
      ctx.chat?.type !== 'private' ||
      ctx.chat.id !== config.telegramUserId
    ) {
      console.warn(`[auth] rejected Telegram user ${userId ?? 'unknown'}`);
      return;
    }
    await next();
  });

  // Polling remains sequential, but durable intake does not wait for model execution.
  // Commands bypass work capacity; handlers reject unsafe changes while work is active.
  bot.use(async (ctx, next) => {
    const text = ctx.message?.text?.trim() ?? '';
    if (restarting) {
      if (isMcpAuthReply(text)) await ctx.deleteMessage().catch(() => undefined);
      await ctx.reply('Furby is restarting. Please resend after the back-online notice.');
      return;
    }
    if (/^[!\/]/u.test(text) || isMcpAuthReply(text)) {
      await next();
      return;
    }
    const prior = preparationTail;
    let release!: () => void;
    preparationTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    preparation.set(ctx, { prior, release, generation });
    const accepted = intake.accept(
      ctx.update.update_id,
      ctx.chat!.id,
      async () => {
        try {
          await next();
        } finally {
          release();
        }
      },
      async () => {
        await ctx.reply('That request failed. Please try again.');
      },
    );
    if (accepted !== 'accepted') release();
    if (accepted === 'busy')
      await ctx.reply('My incoming queue is full or stopping. Please try again shortly.');
  });

  async function replyModelText(
    ctx: { reply: (body: string, options?: { parse_mode: 'HTML' }) => Promise<unknown> },
    text: string,
  ) {
    await sendTelegramMarkdownChunks((body, options) => ctx.reply(body, options), text, {
      onFormattedChunkError: (error, chunkIndex) => {
        logTelegramRuntime('reply_chunk.formatting_failed', {
          chunkIndex,
          ...telegramErrorDetails(error),
        });
        console.warn(
          `[telegram] formatted reply chunk ${chunkIndex + 1} failed; retrying as escaped plain text`,
          error,
        );
      },
      onRateLimitRetry: (error, attempt, delayMs) => {
        logTelegramRuntime('reply_chunk.rate_limited', {
          attempt,
          delayMs,
          ...telegramErrorDetails(error),
        });
        console.warn(`[telegram] rate limited; retry ${attempt} in ${delayMs}ms`, error);
      },
    });
  }

  async function submitInteractive(ctx: any, message: InteractiveMessage) {
    const slot = preparation.get(ctx);
    await slot?.prior;
    if (slot && slot.generation !== generation) throw new Error('Cancelled before processing.');
    const userId = ctx.from.id as number;
    const model = preferences.getModel(userId) ?? config.defaultModel;
    const toolMode = preferences.getToolMode(userId) ?? config.toolMode;
    const submission = broker.submit(userId, message, {
      runInitial: async (messages) =>
        runtime.promptInteractiveBatch(
          userId,
          combineInteractiveMessages(messages),
          model,
          toolMode,
          messages.flatMap((item) => item.images ?? []),
        ),
      steer: async (nextMessage) =>
        runtime.steerInteractive(userId, nextMessage.text, nextMessage.images ?? []),
    });
    slot?.release();
    if (!submission.owner) {
      await submission.completion?.catch(() => undefined);
      return;
    }
    if (!submission.completion) return;

    const sendTyping = () => ctx.api.sendChatAction(ctx.chat.id, 'typing').catch(() => undefined);
    await sendTyping();
    const typingTimer = setInterval(sendTyping, 4_000);
    try {
      const response = await submission.completion;
      clearInterval(typingTimer);
      if (options.enqueue) {
        options.enqueue({
          source: 'system',
          sourceId: `interactive:${ctx.update.update_id}`,
          stage: 'answer',
          chatId: ctx.chat.id,
          parts: textParts(response.text),
        });
      } else await replyModelText(ctx, response.text);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      if (errorMessage === 'Cancelled by the owner.') return;
      logTelegramRuntime('prompt_or_delivery.failed', telegramErrorDetails(error));
      console.error('[telegram] prompt failed', telegramErrorDetails(error));
      await ctx.reply(`❌ ${escapeHtml(redactText(errorMessage))}`, { parse_mode: 'HTML' });
    } finally {
      clearInterval(typingTimer);
    }
  }

  bot.on('message:text', async (ctx) => {
    const userId = ctx.from!.id;
    const text = ctx.message.text.trim();

    if (isMcpAuthReply(text)) {
      // Never queue, log or persist callback text as model input. Delete the cloud message best-effort.
      await ctx.deleteMessage().catch(() => undefined);
      try {
        await ctx.reply(escapeHtml(runtime.mcpAuthReply(userId, text)), {
          parse_mode: 'HTML',
          link_preview_options: { is_disabled: true },
        });
      } catch {
        await ctx.reply(
          'MCP callback was not accepted. Check the current login link/state, or use !mcp login NAME to restart. It was not sent to the model.',
        );
      }
      return;
    }

    if (text.startsWith('!') || text.startsWith('/')) {
      if (/^[!\/]restart(?:@[^\s]+)?(?:\s|$)/iu.test(text)) {
        if (!/^[!\/]restart(?:@[^\s]+)?\s*$/iu.test(text)) {
          await ctx.reply('Use !restart with no arguments.');
          return;
        }
        if (!options.restart) {
          await ctx.reply('Restart is not configured for this process.');
          return;
        }
        if (intake.pending > 0) {
          await ctx.reply(
            'A request is active. Use /stop or wait for it to finish, then retry !restart.',
          );
          return;
        }
        restarting = true;
        try {
          await options.restart(userId, ctx.chat.id, ctx.update.update_id, () =>
            ctx.reply(
              'Restarting Furby now. Conversations and preferences will be kept, and configuration will be reloaded. Any pending MCP sign-in will be cancelled. I’ll send a back-online notice after startup.',
            ),
          );
        } catch (error) {
          restarting = false;
          await ctx.reply(
            error instanceof Error &&
              /^(Work is active|Restart is unavailable|A restart is already|That restart request)/.test(
                error.message,
              )
              ? error.message
              : 'Restart was not scheduled. Please try again; if it persists, check the host logs.',
          );
        }
        return;
      }
      if (/^[!\/](health|fieldy|delivery)(?:\s|$)/iu.test(text)) {
        const db = (options.databaseFactory ?? openDatabase)();
        let result: string | undefined;
        try {
          result = maintenanceCommand(db, userId, text);
        } finally {
          db.close();
        }
        if (result !== undefined) await ctx.reply(escapeHtml(result), { parse_mode: 'HTML' });
        return;
      }
      if (/^[!\/](stop|cancel)(?:\s|$)/iu.test(text)) {
        generation += 1;
        broker.dispose(new Error('Cancelled by the owner.'));
        await runtime.abortPurpose('interactive');
        await ctx.reply(
          'Stopped the current conversational request. Background jobs are unchanged.',
        );
        return;
      }
      if (/^[!\/]compact\s*$/iu.test(text)) {
        if (intake.pending > 0) {
          await ctx.reply('Use /stop or wait for active work before compacting.');
          return;
        }
        intake.accept(
          ctx.update.update_id,
          ctx.chat.id,
          async () => {
            await runtime.compactInteractive(userId);
            await ctx.reply(
              'Earlier conversation context was compacted. The original session history is retained.',
            );
          },
          async () => {
            await ctx.reply('Compaction failed or was cancelled; original history is retained.');
          },
        );
        return;
      }
      const fastCommand =
        /^[!\/](status|help|commands|research)(?:\s|$)/iu.test(text) ||
        /^[!\/]mcp(?:@[^\s]+)?\s+cancel\s*$/iu.test(text);
      if (!fastCommand && intake.pending > 0) {
        await ctx.reply('A request is still active. Use /stop first, then retry this command.');
        return;
      }
      const executeCommand = () =>
        handleCommand({
          text,
          userId,
          reply: (body: string) =>
            ctx.reply(body, { parse_mode: 'HTML', link_preview_options: { is_disabled: true } }),
          replyFormatted: (body: string) => replyModelText(ctx, body),
          typing: () => ctx.api.sendChatAction(userId, 'typing'),
        });
      if (fastCommand) await executeCommand();
      else {
        // Serialize preparation behind a control change without blocking polling.
        const prior = preparationTail;
        let release!: () => void;
        preparationTail = new Promise<void>((resolve) => {
          release = resolve;
        });
        const accepted = intake.accept(
          ctx.update.update_id,
          ctx.chat.id,
          async () => {
            try {
              await prior;
              await executeCommand();
            } finally {
              release();
            }
          },
          async () => {
            await ctx.reply('That command failed or was cancelled. Please check /status.');
          },
        );
        if (accepted !== 'accepted') release();
      }
      return;
    }

    await submitInteractive(ctx, { text });
  });

  bot.on('message:photo', async (ctx) => {
    const userId = ctx.from!.id;
    await ctx.api.sendChatAction(userId, 'typing');
    try {
      const photos = ctx.message.photo;
      const photo = photos[photos.length - 1];
      const asset = await saveTelegramMedia({
        telegramUserId: userId,
        file: photo,
        kind: 'photo',
        fallbackMimeType: 'image/jpeg',
        fallbackName: 'photo',
      });
      const caption = ctx.message.caption?.trim() || 'Please inspect this image.';
      await submitInteractive(ctx, {
        text: `${caption}\n\n[Image saved to Furby mobile vault: ${asset.vaultPath}]`,
        images: [
          {
            mediaType: asset.mimeType,
            data: fs.readFileSync(asset.absolutePath).toString('base64'),
          },
        ],
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[telegram] photo failed', telegramErrorDetails(error));
      await ctx.reply(`❌ ${escapeHtml(redactText(message))}`, { parse_mode: 'HTML' });
    }
  });

  bot.on('message:document', async (ctx) => {
    const userId = ctx.from!.id;
    await ctx.api.sendChatAction(userId, 'typing');
    try {
      const document = ctx.message.document;
      const asset = await saveTelegramMedia({
        telegramUserId: userId,
        file: document,
        kind: 'document',
        fallbackMimeType: document.mime_type || 'application/octet-stream',
        fallbackName: document.file_name || 'document',
      });
      await ctx.reply(
        [
          '📎 Saved document to Furby mobile vault.',
          '',
          `Path: ${code(asset.vaultPath)}`,
          `Type: ${code(asset.mimeType)}`,
          `Preview: ${escapeHtml(asset.previewText || 'No preview available.')}`,
          '',
          'Ask me to read/analyze it when you want full extraction.',
        ].join('\n'),
        { parse_mode: 'HTML' },
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[telegram] document failed', telegramErrorDetails(error));
      await ctx.reply(`❌ ${escapeHtml(redactText(message))}`, { parse_mode: 'HTML' });
    }
  });

  bot.on('message:voice', async (ctx) => {
    const userId = ctx.from!.id;
    await ctx.api.sendChatAction(userId, 'typing');
    try {
      const voice = ctx.message.voice;
      const asset = await saveTelegramMedia({
        telegramUserId: userId,
        file: voice,
        kind: 'voice',
        fallbackMimeType: voice.mime_type || 'audio/ogg',
        fallbackName: 'voice',
      });
      const transcript = await transcribeAudio(asset.absolutePath, asset.mimeType);
      const db = openDatabase();
      try {
        updateMediaPreview(db, asset.id, `Transcript: ${transcript.text}`);
      } finally {
        db.close();
      }
      await submitInteractive(ctx, {
        text: `Voice message transcript (${transcript.provider}/${transcript.model}); audio saved to Furby mobile vault at ${asset.vaultPath}:\n\n${transcript.text}`,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[telegram] voice failed', telegramErrorDetails(error));
      await ctx.reply(`❌ ${escapeHtml(redactText(message))}`, { parse_mode: 'HTML' });
    }
  });

  return Object.assign(bot, {
    disposeInteractiveBroker: () => {
      generation += 1;
      intake.stop();
      broker.dispose();
    },
    waitForInteractiveIdle: () => broker.waitForIdle(),
    waitForIntakeIdle: () => intake.waitForIdle(),
  });
}
