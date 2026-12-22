import type Database from 'better-sqlite3';
import { logEvent } from '../observability/logger.js';
import { keepClaimAlive } from '../runtime/lease.js';
import { PiInteractionTimeoutError } from '../runtime/pi-session.js';
import {
  claimNextResearchJob,
  claimResearchBriefing,
  completeResearchBriefing,
  completeResearchJob,
  countActiveResearchJobs,
  createResearchJob,
  failResearchBriefing,
  failResearchJob,
  finalizeResearchBriefingFallback,
  getResearchJob,
  interruptResearchJob,
  listPendingResearchDeliveries,
  markResearchDelivery,
  markResearchJobRunning,
  requestResearchCancellation,
  type ResearchDepth,
  type ResearchJobRow,
} from './jobs.js';

export interface ResearchExecutionResult {
  summaryText: string;
  dossierPath?: string;
  reportPath?: string;
  bibliographyPath?: string;
  metadata?: Record<string, unknown>;
}

export interface ResearchEnqueueInput {
  userId: string;
  telegramChatId: number;
  query: string;
  depth: ResearchDepth;
  requestedModel: string;
  requestedToolMode: string;
  maxAttempts?: number;
  metadata?: Record<string, unknown>;
}

export interface ResearchJobServiceOptions {
  databaseFactory: () => Database.Database;
  execute: (job: ResearchJobRow, signal: AbortSignal) => Promise<ResearchExecutionResult>;
  brief?: (job: ResearchJobRow, signal: AbortSignal) => Promise<string>;
  deliver: (job: ResearchJobRow) => Promise<void>;
  leaseSeconds?: number;
  pollMs?: number;
  maxQueue?: number;
  briefingMaxAttempts?: number;
  deliveryManaged?: boolean;
}

export class ResearchJobService {
  private readonly databaseFactory: () => Database.Database;
  private readonly execute: ResearchJobServiceOptions['execute'];
  private readonly brief: ResearchJobServiceOptions['brief'];
  private readonly deliver: ResearchJobServiceOptions['deliver'];
  private readonly leaseSeconds: number;
  private readonly pollMs: number;
  private readonly maxQueue: number;
  private readonly briefingMaxAttempts: number;
  private readonly deliveryManaged: boolean;
  private drainPromise: Promise<void> | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private stopping = false;
  private activeAbortController: AbortController | null = null;
  private activeJobId: string | null = null;

  constructor(options: ResearchJobServiceOptions) {
    this.databaseFactory = options.databaseFactory;
    this.deliveryManaged = options.deliveryManaged ?? false;
    this.execute = options.execute;
    this.brief = options.brief;
    this.deliver = options.deliver;
    this.leaseSeconds = options.leaseSeconds ?? 4_500;
    this.pollMs = Math.max(100, options.pollMs ?? 5_000);
    this.maxQueue = Math.max(1, options.maxQueue ?? 10);
    this.briefingMaxAttempts = Math.max(1, options.briefingMaxAttempts ?? 3);
  }

  start() {
    if (this.pollTimer) return;
    this.stopping = false;
    this.wake();
    this.pollTimer = setInterval(() => this.wake(), this.pollMs);
    this.pollTimer.unref();
  }

  async stop() {
    this.stopping = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    this.activeAbortController?.abort(new Error('Research service is shutting down.'));
    await this.waitForIdle();
  }

  enqueue(input: ResearchEnqueueInput) {
    const db = this.databaseFactory();
    let jobId: string;
    try {
      if (countActiveResearchJobs(db) >= this.maxQueue) {
        throw new Error(`The Deep Research queue is full (${this.maxQueue} active jobs).`);
      }
      jobId = createResearchJob(db, input);
    } finally {
      db.close();
    }
    logEvent('info', 'research_job.queued', {
      researchJobId: jobId,
      userId: input.userId,
      depth: input.depth,
      requestedModel: input.requestedModel,
    });
    this.wake();
    return jobId;
  }

  cancel(jobId: string, userId: string) {
    const db = this.databaseFactory();
    let job: ResearchJobRow | undefined;
    try {
      job = requestResearchCancellation(db, jobId, userId);
    } finally {
      db.close();
    }
    if (job) {
      logEvent('info', 'research_job.cancel_requested', {
        researchJobId: job.id,
        userId,
        status: job.status,
      });
    }
    if (job?.status === 'cancel_requested' && this.activeJobId === job.id) {
      this.activeAbortController?.abort(new Error('Research cancellation requested.'));
    }
    if (job?.status === 'cancelled') this.wake();
    return job;
  }

  private wake() {
    if (this.stopping || this.drainPromise) return;
    const running = this.drain();
    this.drainPromise = running.finally(() => {
      if (this.drainPromise === tracked) this.drainPromise = null;
    });
    const tracked = this.drainPromise;
    void tracked.catch((error) => {
      console.error('[research] worker drain failed', error);
    });
  }

  async waitForIdle() {
    while (this.drainPromise) await this.drainPromise;
  }

  private briefingFallback() {
    return [
      'I finished the research, but I could not complete the personalized briefing after several attempts.',
      'The underlying dossier and report were preserved. Ask me to retry the briefing or send the full report.',
    ].join('\n\n');
  }

  private async prepareBriefing(job: ResearchJobRow): Promise<ResearchJobRow | undefined> {
    if (
      job.status !== 'succeeded' ||
      !this.brief ||
      ['not_applicable', 'succeeded', 'fallback'].includes(job.briefing_status)
    ) {
      return job;
    }

    const claimDb = this.databaseFactory();
    let claimed: ResearchJobRow | undefined;
    try {
      claimed = claimResearchBriefing(claimDb, job.id);
      if (!claimed && job.briefing_attempt_count >= job.briefing_max_attempts) {
        claimed = finalizeResearchBriefingFallback(claimDb, job.id, this.briefingFallback());
      }
    } finally {
      claimDb.close();
    }
    if (!claimed) return undefined;
    if (claimed.briefing_status === 'fallback') return claimed;

    this.activeAbortController = new AbortController();
    try {
      const summaryText = (await this.brief(claimed, this.activeAbortController.signal)).trim();
      if (!summaryText) throw new Error('The personalized research briefing was empty.');
      const completedDb = this.databaseFactory();
      try {
        if (
          !completeResearchBriefing(
            completedDb,
            claimed.id,
            summaryText,
            claimed.briefing_claim_token,
          )
        ) {
          throw new Error('The research briefing claim is no longer active.');
        }
        const completed = getResearchJob(completedDb, claimed.id);
        logEvent('info', 'research_job.briefing_completed', {
          researchJobId: claimed.id,
          attemptNumber: claimed.briefing_attempt_count,
        });
        return completed;
      } finally {
        completedDb.close();
      }
    } catch (error) {
      const failedDb = this.databaseFactory();
      try {
        const failed = failResearchBriefing(
          failedDb,
          claimed.id,
          error instanceof Error ? error.message : String(error),
          claimed.briefing_claim_token,
        );
        const fallback =
          failed && failed.briefing_attempt_count >= failed.briefing_max_attempts
            ? finalizeResearchBriefingFallback(failedDb, failed.id, this.briefingFallback())
            : undefined;
        logEvent('error', 'research_job.briefing_failed', {
          researchJobId: claimed.id,
          attemptNumber: claimed.briefing_attempt_count,
          willRetry: !fallback,
          error: error instanceof Error ? error.message : String(error),
        });
        return fallback;
      } finally {
        failedDb.close();
      }
    } finally {
      this.activeAbortController = null;
    }
  }

  private async deliverJob(job: ResearchJobRow) {
    const prepared = await this.prepareBriefing(job);
    if (!prepared) return;
    try {
      await this.deliver(prepared);
      const sentDb = this.databaseFactory();
      try {
        if (!this.deliveryManaged) markResearchDelivery(sentDb, prepared.id, 'sent');
      } finally {
        sentDb.close();
      }
      logEvent(
        'info',
        this.deliveryManaged ? 'research_job.delivery_queued' : 'research_job.delivery_sent',
        {
          researchJobId: prepared.id,
          status: prepared.status,
        },
      );
    } catch (error) {
      const failedDb = this.databaseFactory();
      try {
        markResearchDelivery(
          failedDb,
          prepared.id,
          'failed',
          error instanceof Error ? error.message : String(error),
        );
      } finally {
        failedDb.close();
      }
      logEvent('error', 'research_job.delivery_failed', {
        researchJobId: prepared.id,
        status: prepared.status,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async retryPendingDeliveries() {
    const db = this.databaseFactory();
    let jobs: ResearchJobRow[];
    try {
      jobs = listPendingResearchDeliveries(db);
    } finally {
      db.close();
    }
    for (const job of jobs) await this.deliverJob(job);
  }

  private async drain() {
    await this.retryPendingDeliveries();
    while (true) {
      if (this.stopping) return;
      const claimDb = this.databaseFactory();
      let claim;
      try {
        claim = claimNextResearchJob(claimDb, new Date(), { leaseSeconds: this.leaseSeconds });
        if (claim) {
          logEvent('info', 'research_job.claimed', {
            researchJobId: claim.job.id,
            runId: claim.runId,
            attemptNumber: claim.job.attempt_count,
          });
          markResearchJobRunning(claimDb, claim);
        }
      } finally {
        claimDb.close();
      }
      if (!claim) return;

      this.activeAbortController = new AbortController();
      this.activeJobId = claim.job.id;
      const stopHeartbeat = keepClaimAlive(
        this.databaseFactory,
        'research_jobs',
        claim.job.id,
        claim.claimToken,
        this.leaseSeconds,
        () => this.activeAbortController?.abort(new Error('Research claim lost')),
      );
      logEvent('info', 'research_job.started', {
        researchJobId: claim.job.id,
        runId: claim.runId,
        depth: claim.job.depth,
        requestedModel: claim.job.requested_model,
      });
      try {
        const result = await this.execute(claim.job, this.activeAbortController.signal);
        const completionDb = this.databaseFactory();
        try {
          completeResearchJob(completionDb, claim, result, new Date(), {
            deferBriefing: Boolean(this.brief),
            briefingMaxAttempts: this.briefingMaxAttempts,
          });
        } finally {
          completionDb.close();
        }
        logEvent('info', 'research_job.completed', {
          researchJobId: claim.job.id,
          runId: claim.runId,
          dossierPath: result.dossierPath,
          reportPath: result.reportPath,
        });
      } catch (error) {
        const failureDb = this.databaseFactory();
        try {
          if (this.stopping) {
            interruptResearchJob(
              failureDb,
              claim,
              'Research worker stopped during application shutdown.',
            );
            logEvent('warn', 'research_job.recovered', {
              researchJobId: claim.job.id,
              runId: claim.runId,
              reason: 'application_shutdown',
            });
          } else {
            const cancelled =
              getResearchJob(failureDb, claim.job.id)?.status === 'cancel_requested';
            const timedOut = error instanceof PiInteractionTimeoutError;
            const status = cancelled ? 'cancelled' : timedOut ? 'timed_out' : 'failed';
            failResearchJob(
              failureDb,
              claim,
              cancelled
                ? 'Research was cancelled.'
                : error instanceof Error
                  ? error.message
                  : String(error),
              status,
            );
            logEvent(status === 'failed' ? 'error' : 'warn', `research_job.${status}`, {
              researchJobId: claim.job.id,
              runId: claim.runId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        } finally {
          failureDb.close();
        }
      } finally {
        stopHeartbeat();
        this.activeAbortController = null;
        this.activeJobId = null;
      }

      const deliveryDb = this.databaseFactory();
      const job = getResearchJob(deliveryDb, claim.job.id);
      deliveryDb.close();
      if (!job || !['succeeded', 'failed', 'timed_out', 'cancelled'].includes(job.status)) continue;
      await this.deliverJob(job);
    }
  }
}
