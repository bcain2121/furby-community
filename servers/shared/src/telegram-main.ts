import fs from 'node:fs';
import path from 'node:path';
import { InputFile } from 'grammy';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  enqueueOutbound,
  OutboundDeliveryWorker,
  textParts,
  type OutboundInput,
} from './bot/outbox.js';
import { FurbyA2AService } from './a2a/service.js';
import { sendTelegramMarkdownChunks } from './bot/telegram-delivery.js';
import { createTelegramBot } from './bot/telegram.js';
import { config, validateRuntimeConfig } from './config/env.js';
import { ensureTelegramUser, openDatabase } from './db/database.js';
import { writeFieldyTranscriptArtifact } from './fieldy/artifact.js';
import { FieldyApiClient } from './fieldy/client.js';
import { formatFieldyNotification, formatFieldyTranscriptChunks } from './fieldy/format.js';
import { FieldyPollingService } from './fieldy/service.js';
import { loadResearchBriefingMaterial } from './research/briefing.js';
import { TelegramResearchCoordinator } from './research/coordinator.js';
import { formatResearchNotification } from './research/format.js';
import { ResearchJobService } from './research/service.js';
import { FurbyPiRuntime } from './runtime/pi-session.js';
import { FurbyScheduler } from './scheduler/runner.js';
import { PreferenceStore } from './storage/preferences.js';
import { acquireProcessLock } from './operations/process-lock.js';
import { TelegramRestart } from './operations/telegram-restart.js';
import { assertNoRecoveryHold } from './operations/recovery-hold.js';
import { assertRecoveryTransport } from './operations/recovery-runtime.js';
import { assertBackendGeneration } from './operations/backend-state-compatibility.js';
import { assertSelectedCode } from './operations/backend-selection.js';

assertNoRecoveryHold(config.rootDir);
assertBackendGeneration(config.rootDir);
assertSelectedCode(config.rootDir, config.codeRootDir);
assertRecoveryTransport(config.rootDir, false);

const issues = validateRuntimeConfig();
if (issues.length > 0) {
  console.error('Configuration errors:');
  for (const issue of issues) console.error(`- ${issue}`);
  process.exit(1);
}

const releaseProcessLock = acquireProcessLock(config.rootDir);
process.once('exit', releaseProcessLock);
assertNoRecoveryHold(config.rootDir);
assertBackendGeneration(config.rootDir);
assertSelectedCode(config.rootDir, config.codeRootDir);
fs.mkdirSync(path.join(config.rootDir, '.data'), { recursive: true });
const db = openDatabase();
ensureTelegramUser(db, config.telegramUserId, config.ownerName);
db.transaction(() => {
  const interrupted = db
    .prepare("SELECT update_id FROM telegram_intake WHERE status='running' AND chat_id=?")
    .all(config.telegramUserId) as { update_id: number }[];
  if (interrupted.length) {
    enqueueOutbound(db, {
      source: 'system',
      sourceId: `interrupted:${interrupted.map((row) => row.update_id).join(',')}`,
      stage: 'notice',
      chatId: config.telegramUserId,
      parts: textParts(
        `Furby restarted with ${interrupted.length} unfinished incoming request(s). I have not automatically repeated actions. Please resend anything still needed.`,
      ),
    });
    db.prepare(
      "UPDATE telegram_intake SET status='interrupted',finished_at=? WHERE status='running' AND chat_id=?",
    ).run(new Date().toISOString(), config.telegramUserId);
  }
})();
db.close();

const preferences = new PreferenceStore(path.join(config.rootDir, '.data', 'preferences.json'));
const runtime = new FurbyPiRuntime(preferences);
await runtime.getModelRuntime();
let telegramBot: ReturnType<typeof createTelegramBot> | undefined;
function enqueueDelivery(input: OutboundInput) {
  const db = openDatabase();
  try {
    return enqueueOutbound(db, input);
  } finally {
    db.close();
  }
}
const outbound = new OutboundDeliveryWorker(openDatabase, async (chatId, part, signal) => {
  if (!telegramBot) throw new Error('Telegram not ready');
  await sleep(1_000, undefined, { signal });
  // grammY's fetch adapter types use abort-controller; Node's signal implements the consumed contract.
  const telegramSignal = signal as unknown as Parameters<typeof telegramBot.api.sendMessage>[3];
  if (part.kind === 'document')
    return telegramBot.api.sendDocument(
      chatId,
      new InputFile(part.path, part.filename),
      { caption: part.caption },
      telegramSignal,
    );
  let receipt: unknown;
  await sendTelegramMarkdownChunks(
    async (text, options) => {
      receipt = await telegramBot!.api.sendMessage(chatId, text, options, telegramSignal);
      return receipt;
    },
    part.text,
    { maxRateLimitRetries: 0, sleep: (ms) => sleep(ms, undefined, { signal }) },
  );
  return receipt;
});
const researchService = new ResearchJobService({
  databaseFactory: openDatabase,
  deliveryManaged: true,
  leaseSeconds: config.researchLeaseSeconds,
  pollMs: config.researchPollMs,
  maxQueue: config.researchMaxQueue,
  execute: async (job, signal) => {
    let metadata: { maxTasks?: number; maxPasses?: number } = {};
    try {
      metadata = JSON.parse(job.metadata_json || '{}');
    } catch {
      // Invalid optional metadata must not discard the durable research query.
    }
    return runtime.runResearchJob(job.telegram_chat_id, {
      query: job.query,
      depth: job.depth,
      modelName: job.requested_model,
      maxTasks: metadata.maxTasks,
      maxPasses: metadata.maxPasses,
      signal,
    });
  },
  brief: async (job, signal) => {
    let summaryPath: string | undefined;
    try {
      const metadata = JSON.parse(job.metadata_json || '{}');
      if (typeof metadata.summaryPath === 'string') summaryPath = metadata.summaryPath;
    } catch {
      // Raw worker output and the final report remain valid briefing inputs.
    }
    const material = loadResearchBriefingMaterial(
      {
        rawSummaryText: job.raw_summary_text,
        dossierPath: job.dossier_path,
        summaryPath,
        reportPath: job.report_path,
      },
      config.researchBriefingMaxChars,
    );
    return runtime.runResearchBriefing(job.telegram_chat_id, {
      query: job.query,
      material,
      modelName: config.briefingModel ?? job.requested_model,
      signal,
    });
  },
  deliver: async (job) => {
    enqueueDelivery({
      source: 'research',
      sourceId: job.id,
      stage: 'briefing',
      chatId: job.telegram_chat_id,
      parts: textParts(formatResearchNotification(job)),
    });
    if (job.report_path && job.dossier_path && fs.existsSync(job.report_path)) {
      const relative = path.relative(
        fs.realpathSync(job.dossier_path),
        fs.realpathSync(job.report_path),
      );
      if (relative && !relative.startsWith('..') && !path.isAbsolute(relative))
        enqueueDelivery({
          source: 'research',
          sourceId: job.id,
          stage: 'report',
          chatId: job.telegram_chat_id,
          parts: [
            {
              kind: 'document',
              path: job.report_path,
              filename: `research-${job.id.slice(0, 8)}.md`,
              caption: 'Full research report, including source and evidence limitations.',
            },
          ],
        });
    }
  },
});
const research = new TelegramResearchCoordinator(researchService, preferences, openDatabase);
runtime.setResearchDispatcher(research);
const telegramRestart = new TelegramRestart({
  root: config.rootDir,
  owner: config.telegramUserId,
  database: openDatabase,
  managed: () =>
    /^\d+$/.test(process.env.pm_id ?? '') &&
    process.env.name === 'furby-assistant' &&
    process.env.autorestart === 'true',
  busy: () => runtime.hasActiveWork(),
  restart: () => {
    setImmediate(() => {
      void shutdown('Telegram !restart');
    });
  },
});
const bot = createTelegramBot(runtime, preferences, research, {
  enqueue: enqueueDelivery,
  restart: (userId, chatId, updateId, acknowledge) =>
    telegramRestart.request(userId, chatId, updateId, acknowledge),
});
telegramBot = bot;
const scheduler = new FurbyScheduler(bot, runtime, preferences, openDatabase, enqueueDelivery);
const skills = config.a2aEnabled ? await runtime.listSkills(500) : [];
const fieldyClient = config.fieldyEnabled
  ? new FieldyApiClient({ apiKey: config.fieldyApiKey })
  : null;
const fieldyService = fieldyClient
  ? new FieldyPollingService({
      databaseFactory: openDatabase,
      deliveryManaged: true,
      client: fieldyClient,
      userId: `telegram:${config.telegramUserId}`,
      telegramChatId: config.telegramUserId,
      requestedModel: config.fieldyModel,
      pollMs: config.fieldyPollMs,
      readinessSettleMs: config.fieldyReadinessSettleMs,
      readinessMaxWaitMs: config.fieldyReadinessMaxWaitMs,
      lookbackHours: config.fieldyLookbackHours,
      leaseSeconds: config.fieldyLeaseSeconds,
      maxAttempts: config.fieldyMaxAttempts,
      execute: async (job, transcriptions, signal) => {
        let providerSummary: string | undefined;
        try {
          const metadata = JSON.parse(job.metadata_json || '{}');
          if (typeof metadata.providerSummary === 'string')
            providerSummary = metadata.providerSummary;
        } catch {
          // Optional Fieldy metadata must not block transcript processing.
        }
        const analysis = await runtime.runFieldyJob(job.telegram_chat_id, {
          title: job.title,
          startTime: job.start_time,
          endTime: job.end_time,
          providerSummary,
          transcript: '',
          transcriptChunks: formatFieldyTranscriptChunks(
            transcriptions,
            config.fieldyMaxTranscriptChars,
          ),
          modelName: job.requested_model,
          signal,
        });
        const conversation = {
          id: job.fieldy_conversation_id,
          title: analysis.title,
          startTime: job.start_time,
          endTime: job.end_time,
          updatedAt: job.provider_updated_at,
          transcriptWarning:
            JSON.parse(job.metadata_json || '{}').transcriptReadiness?.reason ===
            'partial_after_wait'
              ? 'Coverage is incomplete: Fieldy had not supplied the full recording transcript after the waiting limit.'
              : undefined,
        };
        const artifact = writeFieldyTranscriptArtifact(
          config.mobileVaultRoot,
          conversation,
          transcriptions,
        );
        return {
          title: analysis.title,
          resultText: analysis.summaryText,
          transcriptHtmlPath: artifact.path,
          transcriptFilename: artifact.filename,
        };
      },
      deliverDocument: async (job) => {
        if (!job.transcript_html_path || !job.transcript_filename)
          throw new Error('Fieldy transcript artifact is missing.');
        enqueueDelivery({
          source: 'fieldy',
          sourceId: job.id,
          stage: 'document',
          chatId: job.telegram_chat_id,
          parts: [
            {
              kind: 'document',
              path: job.transcript_html_path,
              filename: job.transcript_filename,
              caption: `Available Fieldy transcript: ${job.title || 'Conversation'}`,
            },
          ],
        });
      },
      deliverSummary: async (job) => {
        enqueueDelivery({
          source: 'fieldy',
          sourceId: job.id,
          stage: 'summary',
          chatId: job.telegram_chat_id,
          parts: textParts(formatFieldyNotification(job)),
        });
      },
    })
  : null;
const a2a = config.a2aEnabled
  ? new FurbyA2AService(runtime, {
      hostname: config.a2aHostname,
      authToken: config.a2aToken,
      port: config.a2aPort,
      taskDir: config.a2aDir,
      userId: config.telegramUserId,
      modelName: config.defaultModel,
      toolMode: config.toolMode,
      maxConcurrency: config.a2aMaxConcurrency,
      agentName: config.name,
      skills: skills.map((skill) => skill.name),
    })
  : null;

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[shutdown] ${signal}`);
  bot.disposeInteractiveBroker();
  const forceExit = setTimeout(() => {
    runtime.dispose();
    process.exit(1);
  }, 20_000);
  await Promise.allSettled([
    bot.stop(),
    scheduler.stop(),
    fieldyService?.stop(),
    researchService.stop(),
    a2a?.stop(),
    outbound.stop(),
    runtime.abortPurpose('interactive'),
  ]);
  await bot.waitForIntakeIdle();
  await runtime.dispose();
  clearTimeout(forceExit);
  process.exit(0);
}

process.on('SIGINT', () => {
  void shutdown('SIGINT');
});
process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});

console.log(`[start] ${config.name}`);
console.log(
  `[start] model=${config.defaultModel} fallback=${config.fallbackModel} toolMode=${config.toolMode}`,
);
console.log(
  `[start] fieldy=${config.fieldyEnabled ? `enabled pollMs=${config.fieldyPollMs}` : 'disabled'}`,
);
if (a2a) await a2a.start();
outbound.start();
researchService.start();
fieldyService?.start();
scheduler.start();
await bot.start({
  onStart: () => {
    try {
      telegramRestart.announceStartup();
    } catch {
      console.error(
        '[restart] Could not queue the back-online notice; restart marker retained for recovery.',
      );
    }
  },
});
