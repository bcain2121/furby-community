import type Database from 'better-sqlite3';
import { logEvent } from '../observability/logger.js';
import { keepClaimAlive } from '../runtime/lease.js';
import type { FieldyApiClient, FieldyConversation, FieldyTranscription } from './client.js';
import {
  acceptFieldyConversations,
  bootstrapFieldyConversations,
  claimNextFieldyJob,
  completeFieldyJob,
  deferFieldyJob,
  failFieldyJob,
  getFieldyJobById,
  getFieldyLastPollAt,
  isFieldyBootstrapped,
  listPendingFieldyDeliveries,
  markFieldyDelivery,
  markFieldyDocumentDelivery,
  markFieldyJobRunning,
  type FieldyJobRow,
} from './jobs.js';

interface FieldyClientLike {
  listConversations: FieldyApiClient['listConversations'];
  listTranscriptions: FieldyApiClient['listTranscriptions'];
  refreshConversation?: FieldyApiClient['refreshConversation'];
}

export interface FieldyExecutionResult {
  title: string;
  resultText: string;
  transcriptHtmlPath: string;
  transcriptFilename: string;
}

export interface FieldyPollingServiceOptions {
  databaseFactory: () => Database.Database;
  client: FieldyClientLike;
  userId: string;
  telegramChatId: number;
  requestedModel: string;
  execute: (
    job: FieldyJobRow,
    transcriptions: FieldyTranscription[],
    signal: AbortSignal,
  ) => Promise<FieldyExecutionResult>;
  deliverDocument: (job: FieldyJobRow) => Promise<void>;
  deliverSummary: (job: FieldyJobRow) => Promise<void>;
  pollMs?: number;
  lookbackHours?: number;
  leaseSeconds?: number;
  maxAttempts?: number;
  readinessSettleMs?: number;
  readinessMaxWaitMs?: number;
  deliveryManaged?: boolean;
}

export interface FieldyTranscriptReadiness {
  ready: boolean;
  reason:
    | 'ready'
    | 'provider_settling'
    | 'empty_transcript'
    | 'partial_transcript'
    | 'partial_after_wait'
    | 'invalid_metadata';
  nonEmptySegmentCount: number;
  durationSeconds?: number;
  lastSegmentEndSeconds?: number;
  coverageRatio?: number;
}

export function assessFieldyTranscriptReadiness(
  conversation: Pick<FieldyConversation, 'startTime' | 'endTime' | 'updatedAt'>,
  transcriptions: FieldyTranscription[],
  now = new Date(),
  options: { settleMs?: number; maxWaitMs?: number } = {},
): FieldyTranscriptReadiness {
  const settleMs = Math.max(0, options.settleMs ?? 120_000);
  const maxWaitMs = Math.max(settleMs, options.maxWaitMs ?? 3_600_000);
  const startMs = new Date(conversation.startTime).getTime();
  const endMs = conversation.endTime ? new Date(conversation.endTime).getTime() : Number.NaN;
  const updatedMs = new Date(conversation.updatedAt).getTime();
  const endAgeMs = Number.isFinite(endMs) ? now.getTime() - endMs : Number.POSITIVE_INFINITY;
  const updatedAgeMs = Number.isFinite(updatedMs)
    ? now.getTime() - updatedMs
    : Number.POSITIVE_INFINITY;
  const nonEmpty = transcriptions.filter((item) => item.text?.trim());
  if (![startMs, endMs, updatedMs].every(Number.isFinite) || endMs < startMs) {
    return { ready: false, reason: 'invalid_metadata', nonEmptySegmentCount: nonEmpty.length };
  }

  if (endAgeMs < settleMs || updatedAgeMs < settleMs) {
    return { ready: false, reason: 'provider_settling', nonEmptySegmentCount: nonEmpty.length };
  }
  if (nonEmpty.length === 0) {
    return { ready: false, reason: 'empty_transcript', nonEmptySegmentCount: 0 };
  }

  const durationSeconds =
    Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs
      ? (endMs - startMs) / 1_000
      : undefined;
  const segmentEnds = nonEmpty
    .map((item) => item.end)
    .filter((value): value is number => Number.isFinite(value));
  const lastSegmentEndSeconds = segmentEnds.length ? Math.max(...segmentEnds) : undefined;
  const coverageRatio =
    durationSeconds && lastSegmentEndSeconds !== undefined
      ? Math.min(1, Math.max(0, lastSegmentEndSeconds / durationSeconds))
      : undefined;

  let incomplete = false;
  if (durationSeconds && lastSegmentEndSeconds !== undefined) {
    const allowedTailSeconds = Math.max(30, Math.min(120, durationSeconds * 0.1));
    const materiallyPartial = durationSeconds - lastSegmentEndSeconds > allowedTailSeconds;
    incomplete = materiallyPartial;
    if (materiallyPartial && endAgeMs < maxWaitMs) {
      return {
        ready: false,
        reason: 'partial_transcript',
        nonEmptySegmentCount: nonEmpty.length,
        durationSeconds,
        lastSegmentEndSeconds,
        coverageRatio,
      };
    }
  }

  return {
    ready: true,
    reason: incomplete ? 'partial_after_wait' : 'ready',
    nonEmptySegmentCount: nonEmpty.length,
    durationSeconds,
    lastSegmentEndSeconds,
    coverageRatio,
  };
}

export class FieldyPollingService {
  private readonly options: FieldyPollingServiceOptions;
  private readonly pollMs: number;
  private readonly lookbackHours: number;
  private readonly leaseSeconds: number;
  private readonly maxAttempts: number;
  private readonly readinessSettleMs: number;
  private readonly readinessMaxWaitMs: number;
  private timer: NodeJS.Timeout | null = null;
  private activeRun: Promise<void> | null = null;
  private activeAbortController: AbortController | null = null;
  private stopping = false;

  constructor(options: FieldyPollingServiceOptions) {
    this.options = options;
    this.pollMs = Math.max(10_000, options.pollMs ?? 300_000);
    this.lookbackHours = Math.max(1, options.lookbackHours ?? 48);
    this.leaseSeconds = Math.max(60, options.leaseSeconds ?? 600);
    this.maxAttempts = Math.max(1, options.maxAttempts ?? 2);
    this.readinessSettleMs = Math.max(0, options.readinessSettleMs ?? 120_000);
    this.readinessMaxWaitMs = Math.max(
      this.readinessSettleMs,
      options.readinessMaxWaitMs ?? 3_600_000,
    );
  }

  start() {
    if (this.timer) return;
    this.stopping = false;
    this.wake();
    this.timer = setInterval(() => this.wake(), this.pollMs);
    this.timer.unref();
  }

  async stop() {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.activeAbortController?.abort(new Error('Fieldy service is shutting down.'));
    if (this.activeRun) await this.activeRun;
  }

  runOnce(now?: Date) {
    if (this.activeRun) return this.activeRun;
    const operation = this.performRun(now ? () => now : () => new Date());
    this.activeRun = operation.finally(() => {
      if (this.activeRun === tracked) this.activeRun = null;
    });
    const tracked = this.activeRun;
    return tracked;
  }

  private wake() {
    if (this.stopping || this.activeRun) return;
    void this.runOnce().catch((error) => {
      logEvent('error', 'fieldy_poll.failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  private defaults() {
    return {
      userId: this.options.userId,
      telegramChatId: this.options.telegramChatId,
      requestedModel: this.options.requestedModel,
      maxAttempts: this.maxAttempts,
    };
  }

  private async poll(now: Date) {
    const stateDb = this.options.databaseFactory();
    let bootstrapped: boolean;
    let lastPollAt: Date | undefined;
    try {
      bootstrapped = isFieldyBootstrapped(stateDb);
      lastPollAt = getFieldyLastPollAt(stateDb);
    } finally {
      stateDb.close();
    }
    const maximumLookback = now.getTime() - this.lookbackHours * 3_600_000;
    const incrementalLookback = lastPollAt
      ? Math.min(lastPollAt.getTime(), now.getTime()) - 5 * 60_000
      : maximumLookback;
    const startTime = new Date(Math.max(maximumLookback, incrementalLookback)).toISOString();
    const conversations = await this.options.client.listConversations({
      startTime,
      endTime: now.toISOString(),
    });
    const completed = conversations.filter(
      (conversation) =>
        typeof conversation.id === 'string' &&
        typeof conversation.startTime === 'string' &&
        typeof conversation.endTime === 'string' &&
        typeof conversation.updatedAt === 'string',
    );
    const db = this.options.databaseFactory();
    try {
      if (!bootstrapped) {
        const observed = bootstrapFieldyConversations(db, completed, this.defaults(), now);
        logEvent('info', 'fieldy_poll.bootstrapped', { observedCount: observed });
        return;
      }
      const accepted = acceptFieldyConversations(db, completed, this.defaults(), now);
      logEvent('info', 'fieldy_poll.completed', {
        conversationCount: conversations.length,
        acceptedCount: accepted,
      });
    } finally {
      db.close();
    }
  }

  private conversationFor(job: FieldyJobRow): FieldyConversation {
    let metadata: Record<string, any> = {};
    try {
      metadata = JSON.parse(job.metadata_json || '{}');
    } catch {
      // Optional provider metadata does not affect transcript retrieval.
    }
    return {
      id: job.fieldy_conversation_id,
      title: job.title,
      startTime: job.start_time,
      endTime: job.end_time,
      updatedAt: job.provider_updated_at,
      summary: typeof metadata.providerSummary === 'string' ? metadata.providerSummary : undefined,
      speakers: Array.isArray(metadata.speakers) ? metadata.speakers : undefined,
      keywords: Array.isArray(metadata.keywords) ? metadata.keywords : undefined,
      type: metadata.type,
    };
  }

  private async deliverJob(job: FieldyJobRow) {
    let documentDelivered =
      job.status !== 'succeeded' || ['sent', 'queued'].includes(job.document_delivery_status);
    let summaryDelivered = ['sent', 'queued'].includes(job.delivery_status);

    if (!documentDelivered) {
      try {
        if (!job.transcript_html_path || !job.transcript_filename) {
          throw new Error('The Fieldy transcript artifact is missing.');
        }
        await this.options.deliverDocument(job);
        const db = this.options.databaseFactory();
        try {
          if (!this.options.deliveryManaged) markFieldyDocumentDelivery(db, job.id, 'sent');
        } finally {
          db.close();
        }
        documentDelivered = true;
        logEvent(
          'info',
          this.options.deliveryManaged
            ? 'fieldy_job.document_delivery_queued'
            : 'fieldy_job.document_delivery_sent',
          {
            fieldyJobId: job.id,
            fieldyConversationId: job.fieldy_conversation_id,
          },
        );
      } catch (error) {
        const db = this.options.databaseFactory();
        try {
          markFieldyDocumentDelivery(
            db,
            job.id,
            'failed',
            error instanceof Error ? error.message : String(error),
          );
        } finally {
          db.close();
        }
        logEvent('error', 'fieldy_job.document_delivery_failed', {
          fieldyJobId: job.id,
          fieldyConversationId: job.fieldy_conversation_id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    if (!summaryDelivered) {
      try {
        await this.options.deliverSummary(job);
        const db = this.options.databaseFactory();
        try {
          if (!this.options.deliveryManaged) markFieldyDelivery(db, job.id, 'sent');
        } finally {
          db.close();
        }
        summaryDelivered = true;
        logEvent(
          'info',
          this.options.deliveryManaged
            ? 'fieldy_job.summary_delivery_queued'
            : 'fieldy_job.summary_delivery_sent',
          {
            fieldyJobId: job.id,
            fieldyConversationId: job.fieldy_conversation_id,
            status: job.status,
          },
        );
      } catch (error) {
        const db = this.options.databaseFactory();
        try {
          markFieldyDelivery(
            db,
            job.id,
            'failed',
            error instanceof Error ? error.message : String(error),
          );
        } finally {
          db.close();
        }
        logEvent('error', 'fieldy_job.summary_delivery_failed', {
          fieldyJobId: job.id,
          fieldyConversationId: job.fieldy_conversation_id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    if (documentDelivered && summaryDelivered) {
      logEvent(
        'info',
        this.options.deliveryManaged ? 'fieldy_job.delivery_queued' : 'fieldy_job.delivery_sent',
        {
          fieldyJobId: job.id,
          fieldyConversationId: job.fieldy_conversation_id,
          status: job.status,
        },
      );
    }
  }

  private async retryDeliveries() {
    const db = this.options.databaseFactory();
    let jobs: FieldyJobRow[];
    try {
      jobs = listPendingFieldyDeliveries(db);
    } finally {
      db.close();
    }
    for (const job of jobs) await this.deliverJob(job);
  }

  private async drainJobs(clock: () => Date) {
    while (!this.stopping) {
      const now = clock();
      const db = this.options.databaseFactory();
      let claim;
      try {
        claim = claimNextFieldyJob(db, now, { leaseSeconds: this.leaseSeconds });
        if (claim) markFieldyJobRunning(db, claim);
      } finally {
        db.close();
      }
      if (!claim) return;

      this.activeAbortController = new AbortController();
      logEvent('info', 'fieldy_job.started', {
        fieldyJobId: claim.job.id,
        fieldyConversationId: claim.job.fieldy_conversation_id,
        attemptNumber: claim.job.attempt_count,
      });
      let terminal = false;
      const stopHeartbeat = keepClaimAlive(
        this.options.databaseFactory,
        'fieldy_jobs',
        claim.job.id,
        claim.claimToken,
        this.leaseSeconds,
        () => this.activeAbortController?.abort(new Error('Fieldy claim lost')),
      );
      try {
        const original = this.conversationFor(claim.job);
        const conversation =
          (await this.options.client.refreshConversation?.(original)) ?? original;
        claim.job = {
          ...claim.job,
          title: conversation.title ?? claim.job.title,
          start_time: conversation.startTime,
          end_time: conversation.endTime ?? null,
          provider_updated_at: conversation.updatedAt,
        };
        const transcriptions = await this.options.client.listTranscriptions(conversation);
        this.activeAbortController.signal.throwIfAborted();
        const readiness = assessFieldyTranscriptReadiness(conversation, transcriptions, now, {
          settleMs: this.readinessSettleMs,
          maxWaitMs: this.readinessMaxWaitMs,
        });
        if (!readiness.ready) {
          const deferredDb = this.options.databaseFactory();
          try {
            deferFieldyJob(
              deferredDb,
              claim,
              {
                nextCheckAt: new Date(clock().getTime() + this.pollMs),
                reason: readiness.reason,
                readiness: {
                  nonEmptySegmentCount: readiness.nonEmptySegmentCount,
                  durationSeconds: readiness.durationSeconds,
                  lastSegmentEndSeconds: readiness.lastSegmentEndSeconds,
                  coverageRatio: readiness.coverageRatio,
                },
              },
              now,
            );
          } finally {
            deferredDb.close();
          }
          logEvent('info', 'fieldy_job.deferred', {
            fieldyJobId: claim.job.id,
            fieldyConversationId: claim.job.fieldy_conversation_id,
            reason: readiness.reason,
            transcriptionCount: transcriptions.length,
            coverageRatio: readiness.coverageRatio,
          });
          continue;
        }
        claim.job.metadata_json = JSON.stringify({
          ...JSON.parse(claim.job.metadata_json || '{}'),
          transcriptReadiness: readiness,
        });
        const result = await this.options.execute(
          claim.job,
          transcriptions,
          this.activeAbortController.signal,
        );
        if (readiness.reason === 'partial_after_wait') {
          result.resultText = `⚠️ Transcript coverage is incomplete; this summary covers only available segments.\n\n${result.resultText}`;
        }
        const completionDb = this.options.databaseFactory();
        try {
          completeFieldyJob(completionDb, claim, result, clock());
        } finally {
          completionDb.close();
        }
        terminal = true;
        logEvent('info', 'fieldy_job.completed', {
          fieldyJobId: claim.job.id,
          fieldyConversationId: claim.job.fieldy_conversation_id,
          transcriptionCount: transcriptions.length,
          coverageRatio: readiness.coverageRatio,
        });
      } catch (error) {
        const failureDb = this.options.databaseFactory();
        try {
          failFieldyJob(
            failureDb,
            claim,
            this.stopping
              ? 'Fieldy processing interrupted by application shutdown.'
              : error instanceof Error
                ? error.message
                : String(error),
            clock(),
          );
          if (this.stopping)
            failureDb
              .prepare("UPDATE fieldy_job_runs SET status='interrupted' WHERE id=?")
              .run(claim.runId);
          failureDb
            .prepare("UPDATE fieldy_jobs SET next_check_at = ? WHERE id = ? AND status = 'queued'")
            .run(new Date(clock().getTime() + this.pollMs).toISOString(), claim.job.id);
          terminal = getFieldyJobById(failureDb, claim.job.id)?.status === 'failed';
        } finally {
          failureDb.close();
        }
        logEvent('error', 'fieldy_job.failed', {
          fieldyJobId: claim.job.id,
          fieldyConversationId: claim.job.fieldy_conversation_id,
          error: error instanceof Error ? error.message : String(error),
          willRetry: !terminal,
        });
      } finally {
        stopHeartbeat();
        this.activeAbortController = null;
      }

      if (terminal) {
        const resultDb = this.options.databaseFactory();
        const job = getFieldyJobById(resultDb, claim.job.id);
        resultDb.close();
        if (job) await this.deliverJob(job);
      }
    }
  }

  private async performRun(clock: () => Date) {
    await this.retryDeliveries();
    try {
      await this.poll(clock());
    } catch (error) {
      logEvent('warn', 'fieldy_discovery.failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    await this.drainJobs(clock);
  }
}
