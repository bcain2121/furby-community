import type { Bot } from 'grammy';
import { textParts, type OutboundInput } from '../bot/outbox.js';
import { config } from '../config/env.js';
import { appUserIdForTelegram, openDatabase } from '../db/database.js';
import { logEvent } from '../observability/logger.js';
import type { FurbyPiRuntime } from '../runtime/pi-session.js';
import type { PreferenceStore } from '../storage/preferences.js';
import { sendTelegramMarkdownChunks } from '../bot/telegram-delivery.js';
import { escapeTelegramHtml } from '../bot/telegram-format.js';
import {
  claimDueScheduledTasks,
  completeClaimedTask,
  failClaimedTask,
  interruptClaimedTask,
  markTaskDelivery,
  markTaskRunStarted,
} from './tasks.js';

function escapeHtml(text: string) {
  return escapeTelegramHtml(text);
}

export class FurbyScheduler {
  private timer?: NodeJS.Timeout;
  private running = false;
  private stopping = false;

  constructor(
    private readonly bot: Bot,
    private readonly runtime: FurbyPiRuntime,
    private readonly preferences: PreferenceStore,
    private readonly databaseFactory: typeof openDatabase = openDatabase,
    private readonly enqueue?: (input: OutboundInput) => unknown,
  ) {}

  start() {
    if (this.timer) return;
    this.stopping = false;
    this.timer = setInterval(() => {
      this.tick().catch((error) => console.error('[scheduler] tick failed', error));
    }, 30_000);
    void this.tick().catch((error) =>
      console.error(
        '[scheduler] initial tick failed',
        error instanceof Error ? error.name : 'Error',
      ),
    );
    console.log('[scheduler] started');
  }

  async stop() {
    this.stopping = true;
    await this.runtime.abortPurpose?.('scheduled');
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    while (this.running) await new Promise((resolve) => setTimeout(resolve, 25));
    console.log('[scheduler] stopped');
  }

  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      if (this.enqueue) {
        const pendingDb = this.databaseFactory();
        try {
          const pending = pendingDb
            .prepare(
              `SELECT r.id,r.output_text,t.telegram_chat_id,t.title FROM scheduled_task_runs r
            JOIN scheduled_tasks t ON t.id=r.task_id WHERE r.status='success' AND r.delivery_status IN ('pending','failed') LIMIT 20`,
            )
            .all() as Array<{
            id: string;
            output_text: string;
            telegram_chat_id: number;
            title: string;
          }>;
          for (const row of pending)
            this.enqueue({
              source: 'scheduled',
              sourceId: row.id,
              stage: 'result',
              chatId: row.telegram_chat_id,
              parts: textParts(
                `**Scheduled Furby task**\n${row.title || ''}\n\n${row.output_text}`,
              ),
            });
        } finally {
          pendingDb.close();
        }
      }
      for (let iteration = 0; iteration < 10 && !this.stopping; iteration++) {
        const db = this.databaseFactory();
        const claims = claimDueScheduledTasks(db, new Date(), {
          limit: 1,
          leaseSeconds: config.piPromptTimeoutSeconds + 600,
        });
        db.close();
        if (!claims.length) break;
        for (const claim of claims) {
          const task = claim.task;
          logEvent('info', 'scheduled_task.claimed', { taskId: task.id, runId: claim.runId });
          const startDb = this.databaseFactory();
          markTaskRunStarted(startDb, claim);
          startDb.close();

          const telegramUserId =
            Number(task.user_id.replace(/^telegram:/u, '')) || config.telegramUserId;
          const model =
            config.scheduledModel ??
            this.preferences.getModel(telegramUserId) ??
            config.defaultModel;
          const toolMode = this.preferences.getToolMode(telegramUserId) ?? config.toolMode;

          let responseText: string;
          try {
            const response = await this.runtime.prompt(
              telegramUserId,
              `Scheduled Furby task: ${task.prompt}`,
              model,
              toolMode,
              [],
              'scheduled',
            );
            responseText = response.text;
            const doneDb = this.databaseFactory();
            completeClaimedTask(doneDb, claim, responseText);
            doneDb.close();
            logEvent('info', 'scheduled_task.executed', { taskId: task.id, runId: claim.runId });
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            logEvent('error', 'scheduled_task.failed', {
              taskId: task.id,
              runId: claim.runId,
              error: message,
            });
            const failDb = this.databaseFactory();
            if (this.stopping) interruptClaimedTask(failDb, claim);
            else failClaimedTask(failDb, claim, message);
            failDb.close();
            if (this.stopping) continue;
            await this.bot.api
              .sendMessage(
                task.telegram_chat_id,
                `❌ Scheduled task failed and will follow its retry policy: ${escapeHtml(message)}`,
                { parse_mode: 'HTML' },
              )
              .catch(() => undefined);
            continue;
          }

          const telegramResult = [
            '**Scheduled Furby task**',
            task.title ? `Task: ${task.title}` : '',
            '',
            responseText,
          ]
            .filter(Boolean)
            .join('\n');

          if (this.enqueue) {
            this.enqueue({
              source: 'scheduled',
              sourceId: claim.runId,
              stage: 'result',
              chatId: task.telegram_chat_id,
              parts: textParts(telegramResult),
            });
            continue;
          }
          try {
            await sendTelegramMarkdownChunks(
              (body, options) => this.bot.api.sendMessage(task.telegram_chat_id, body, options),
              telegramResult,
              {
                onFormattedChunkError: (error, chunkIndex) => {
                  console.warn(
                    `[scheduler] formatted Telegram chunk ${chunkIndex + 1} failed; retrying as escaped plain text`,
                    error,
                  );
                },
              },
            );
            const deliveryDb = this.databaseFactory();
            markTaskDelivery(deliveryDb, claim.runId, 'sent');
            deliveryDb.close();
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            logEvent('error', 'scheduled_task.delivery_failed', {
              taskId: task.id,
              runId: claim.runId,
              error: message,
            });
            const deliveryDb = this.databaseFactory();
            markTaskDelivery(deliveryDb, claim.runId, 'failed', message);
            deliveryDb.close();
          }
        }
      }
    } finally {
      this.running = false;
    }
  }
}

export function defaultSchedulerUserId() {
  return appUserIdForTelegram(config.telegramUserId);
}
