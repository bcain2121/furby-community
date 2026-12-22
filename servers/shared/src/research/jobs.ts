import crypto from 'node:crypto';
import type Database from 'better-sqlite3';

export type ResearchDepth = 'quick' | 'standard' | 'deep';
export type ResearchJobStatus =
  | 'queued'
  | 'claimed'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'timed_out'
  | 'cancel_requested'
  | 'cancelled';
export type ResearchDeliveryStatus = 'pending' | 'queued' | 'sent' | 'failed' | 'not_applicable';

export interface ResearchJobRow {
  id: string;
  user_id: string;
  telegram_chat_id: number;
  query: string;
  depth: ResearchDepth;
  status: ResearchJobStatus;
  requested_model: string;
  requested_tool_mode: string;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  claim_token: string | null;
  claim_expires_at: string | null;
  attempt_count: number;
  max_attempts: number;
  summary_text: string | null;
  dossier_path: string | null;
  report_path: string | null;
  bibliography_path: string | null;
  error_text: string | null;
  delivery_status: ResearchDeliveryStatus;
  delivery_error: string | null;
  cancel_requested_at: string | null;
  metadata_json: string;
  raw_summary_text: string | null;
  briefing_status: 'not_applicable' | 'pending' | 'running' | 'succeeded' | 'failed' | 'fallback';
  briefing_error: string | null;
  briefing_attempt_count: number;
  briefing_max_attempts: number;
  briefing_claim_token: string | null;
  briefing_claim_expires_at: string | null;
}

export interface ClaimedResearchJob {
  job: ResearchJobRow;
  runId: string;
  claimToken: string;
}

export function createResearchJob(
  db: Database.Database,
  input: {
    userId: string;
    telegramChatId: number;
    query: string;
    depth: ResearchDepth;
    requestedModel: string;
    requestedToolMode: string;
    maxAttempts?: number;
    metadata?: Record<string, unknown>;
  },
  now = new Date(),
) {
  const id = crypto.randomUUID();
  db.prepare(
    `
    INSERT INTO research_jobs (
      id, user_id, telegram_chat_id, query, depth, status,
      requested_model, requested_tool_mode, created_at, max_attempts, metadata_json
    ) VALUES (
      @id, @userId, @telegramChatId, @query, @depth, 'queued',
      @requestedModel, @requestedToolMode, @createdAt, @maxAttempts, @metadataJson
    )
  `,
  ).run({
    id,
    ...input,
    createdAt: now.toISOString(),
    maxAttempts: Math.max(1, input.maxAttempts ?? 1),
    metadataJson: JSON.stringify(input.metadata ?? {}),
  });
  return id;
}

export function getResearchJob(db: Database.Database, id: string) {
  return db.prepare('SELECT * FROM research_jobs WHERE id = ?').get(id) as
    ResearchJobRow | undefined;
}

export function listResearchJobs(db: Database.Database, userId: string, limit = 20) {
  return db
    .prepare(
      `
    SELECT * FROM research_jobs
    WHERE user_id = @userId
    ORDER BY created_at DESC
    LIMIT @limit
  `,
    )
    .all({ userId, limit: Math.max(1, Math.min(limit, 100)) }) as ResearchJobRow[];
}

export function countActiveResearchJobs(db: Database.Database) {
  const row = db
    .prepare(
      `
    SELECT COUNT(*) AS count FROM research_jobs
    WHERE status IN ('queued', 'claimed', 'running', 'cancel_requested')
  `,
    )
    .get() as { count: number };
  return row.count;
}

export function claimNextResearchJob(
  db: Database.Database,
  now = new Date(),
  options: { leaseSeconds?: number } = {},
): ClaimedResearchJob | null {
  const leaseSeconds = Math.max(60, options.leaseSeconds ?? 4_500);
  const nowIso = now.toISOString();
  const expiresAt = new Date(now.getTime() + leaseSeconds * 1_000).toISOString();

  const claim = db.transaction(() => {
    const abandonedCancellations = db
      .prepare(
        `
      SELECT id FROM research_jobs
      WHERE status = 'cancel_requested' AND claim_expires_at <= @now
    `,
      )
      .all({ now: nowIso }) as Array<{ id: string }>;
    for (const row of abandonedCancellations) {
      db.prepare(
        `
        UPDATE research_job_runs
        SET status = 'cancelled', finished_at = @now,
            error_text = COALESCE(error_text, 'Research was cancelled before the worker restarted')
        WHERE job_id = @jobId AND status IN ('claimed', 'running')
      `,
      ).run({ jobId: row.id, now: nowIso });
      db.prepare(
        `
        UPDATE research_jobs
        SET status = 'cancelled', finished_at = @now, error_text = 'Research was cancelled.',
            claim_token = NULL, claim_expires_at = NULL, delivery_status = 'pending'
        WHERE id = @jobId AND status = 'cancel_requested'
      `,
      ).run({ jobId: row.id, now: nowIso });
    }

    const exhausted = db
      .prepare(
        `
      SELECT id FROM research_jobs
      WHERE status IN ('claimed', 'running')
        AND claim_expires_at <= @now
        AND attempt_count >= max_attempts
    `,
      )
      .all({ now: nowIso }) as Array<{ id: string }>;
    for (const row of exhausted) {
      const errorText =
        'Research worker lease expired and the recovery attempt budget was exhausted.';
      db.prepare(
        `
        UPDATE research_job_runs
        SET status = 'interrupted', finished_at = @now,
            error_text = COALESCE(error_text, @errorText)
        WHERE job_id = @jobId AND status IN ('claimed', 'running')
      `,
      ).run({ jobId: row.id, now: nowIso, errorText });
      db.prepare(
        `
        UPDATE research_jobs
        SET status = 'failed', finished_at = @now, error_text = @errorText,
            claim_token = NULL, claim_expires_at = NULL, delivery_status = 'pending'
        WHERE id = @jobId AND status IN ('claimed', 'running')
      `,
      ).run({ jobId: row.id, now: nowIso, errorText });
    }

    const candidate = db
      .prepare(
        `
      SELECT * FROM research_jobs
      WHERE status = 'queued'
         OR (
           status IN ('claimed', 'running')
           AND claim_expires_at <= @now
           AND attempt_count < max_attempts
         )
      ORDER BY created_at ASC
      LIMIT 1
    `,
      )
      .get({ now: nowIso }) as ResearchJobRow | undefined;
    if (!candidate) return null;

    const claimToken = crypto.randomUUID();
    if (candidate.status !== 'queued') {
      db.prepare(
        `
        UPDATE research_job_runs
        SET status = 'interrupted', finished_at = @now,
            error_text = COALESCE(error_text, 'Research worker lease expired before completion')
        WHERE job_id = @jobId AND status IN ('claimed', 'running')
      `,
      ).run({ jobId: candidate.id, now: nowIso });
    }
    const updated = db
      .prepare(
        `
      UPDATE research_jobs
      SET status = 'claimed',
          claim_token = @claimToken,
          claim_expires_at = @expiresAt,
          started_at = COALESCE(started_at, @now),
          attempt_count = attempt_count + 1
      WHERE id = @id
        AND (
          status = 'queued'
          OR (
            status IN ('claimed', 'running')
            AND claim_expires_at <= @now
            AND attempt_count < max_attempts
          )
        )
    `,
      )
      .run({ id: candidate.id, claimToken, expiresAt, now: nowIso });
    if (updated.changes !== 1) return null;

    const job = getResearchJob(db, candidate.id)!;
    const runId = crypto.randomUUID();
    db.prepare(
      `
      INSERT INTO research_job_runs (
        id, job_id, claim_token, attempt_number, status, started_at, metadata_json
      ) VALUES (
        @id, @jobId, @claimToken, @attemptNumber, 'claimed', @startedAt, '{}'
      )
    `,
    ).run({
      id: runId,
      jobId: job.id,
      claimToken,
      attemptNumber: job.attempt_count,
      startedAt: nowIso,
    });

    return { job, runId, claimToken };
  });

  return claim.immediate();
}

export function markResearchJobRunning(db: Database.Database, claim: ClaimedResearchJob) {
  const start = db.transaction(() => {
    const jobUpdate = db
      .prepare(
        `
      UPDATE research_jobs
      SET status = 'running'
      WHERE id = @jobId AND claim_token = @claimToken AND status = 'claimed'
    `,
      )
      .run({ jobId: claim.job.id, claimToken: claim.claimToken });
    if (jobUpdate.changes !== 1) return false;
    db.prepare(
      `
      UPDATE research_job_runs
      SET status = 'running'
      WHERE id = @runId AND claim_token = @claimToken AND status = 'claimed'
    `,
    ).run({ runId: claim.runId, claimToken: claim.claimToken });
    return true;
  });
  return start();
}

export function completeResearchJob(
  db: Database.Database,
  claim: ClaimedResearchJob,
  result: {
    summaryText: string;
    dossierPath?: string;
    reportPath?: string;
    bibliographyPath?: string;
    metadata?: Record<string, unknown>;
  },
  now = new Date(),
  options: { deferBriefing?: boolean; briefingMaxAttempts?: number } = {},
) {
  const complete = db.transaction(() => {
    const job = getResearchJob(db, claim.job.id);
    if (
      !job ||
      job.claim_token !== claim.claimToken ||
      !['claimed', 'running'].includes(job.status)
    ) {
      throw new Error('Research job claim is no longer active.');
    }
    const nowIso = now.toISOString();
    let existingMetadata: Record<string, unknown> = {};
    try {
      existingMetadata = JSON.parse(job.metadata_json || '{}');
    } catch {
      // Preserve completion even if optional metadata was malformed.
    }
    const metadataJson = JSON.stringify({ ...existingMetadata, ...(result.metadata ?? {}) });
    const deferBriefing = options.deferBriefing === true;
    const runUpdate = db
      .prepare(
        `
      UPDATE research_job_runs
      SET status = 'succeeded', finished_at = @now, output_text = @summaryText,
          error_text = NULL, metadata_json = @metadataJson
      WHERE id = @runId AND claim_token = @claimToken AND status IN ('claimed', 'running')
    `,
      )
      .run({
        runId: claim.runId,
        claimToken: claim.claimToken,
        now: nowIso,
        summaryText: result.summaryText,
        metadataJson,
      });
    if (runUpdate.changes !== 1) throw new Error('Research job run is no longer active.');

    const jobUpdate = db
      .prepare(
        `
      UPDATE research_jobs
      SET status = 'succeeded', finished_at = @now,
          summary_text = @deliverySummaryText, raw_summary_text = @rawSummaryText,
          briefing_status = @briefingStatus, briefing_error = NULL,
          briefing_attempt_count = 0, briefing_max_attempts = @briefingMaxAttempts,
          dossier_path = @dossierPath, report_path = @reportPath,
          bibliography_path = @bibliographyPath, error_text = NULL,
          claim_token = NULL, claim_expires_at = NULL, metadata_json = @metadataJson
      WHERE id = @jobId AND claim_token = @claimToken
    `,
      )
      .run({
        jobId: job.id,
        claimToken: claim.claimToken,
        now: nowIso,
        deliverySummaryText: deferBriefing ? null : result.summaryText,
        rawSummaryText: deferBriefing ? result.summaryText : null,
        briefingStatus: deferBriefing ? 'pending' : 'not_applicable',
        briefingMaxAttempts: Math.max(1, options.briefingMaxAttempts ?? 3),
        dossierPath: result.dossierPath ?? null,
        reportPath: result.reportPath ?? null,
        bibliographyPath: result.bibliographyPath ?? null,
        metadataJson,
      });
    if (jobUpdate.changes !== 1) throw new Error('Research job claim is no longer active.');
  });
  complete();
}

export function claimResearchBriefing(
  db: Database.Database,
  jobId: string,
  now = new Date(),
  leaseSeconds = 1_200,
) {
  const result = db
    .prepare(
      `UPDATE research_jobs
    SET briefing_status = 'running', briefing_attempt_count = briefing_attempt_count + 1,
        briefing_error = NULL, briefing_claim_token = @token, briefing_claim_expires_at = @expires
    WHERE id = @jobId AND status = 'succeeded'
      AND (briefing_status IN ('pending', 'failed') OR (briefing_status='running' AND (briefing_claim_expires_at IS NULL OR briefing_claim_expires_at <= @now)))
      AND briefing_attempt_count < briefing_max_attempts`,
    )
    .run({
      jobId,
      token: crypto.randomUUID(),
      now: now.toISOString(),
      expires: new Date(now.getTime() + leaseSeconds * 1000).toISOString(),
    });
  return result.changes === 1 ? getResearchJob(db, jobId) : undefined;
}

export function completeResearchBriefing(
  db: Database.Database,
  jobId: string,
  summaryText: string,
  token: string | null,
) {
  const result = db
    .prepare(
      `UPDATE research_jobs
    SET briefing_status = 'succeeded', briefing_error = NULL, summary_text = @summaryText,
        briefing_claim_token=NULL, briefing_claim_expires_at=NULL
    WHERE id = @jobId AND status = 'succeeded' AND briefing_status = 'running' AND briefing_claim_token=@token`,
    )
    .run({ jobId, summaryText, token });
  return result.changes === 1;
}

export function failResearchBriefing(
  db: Database.Database,
  jobId: string,
  errorText: string,
  token: string | null,
) {
  const result = db
    .prepare(
      `UPDATE research_jobs
    SET briefing_status = 'failed', briefing_error = @errorText, briefing_claim_token=NULL, briefing_claim_expires_at=NULL
    WHERE id = @jobId AND status = 'succeeded' AND briefing_status = 'running' AND briefing_claim_token=@token`,
    )
    .run({ jobId, errorText, token });
  return result.changes === 1 ? getResearchJob(db, jobId) : undefined;
}

export function finalizeResearchBriefingFallback(
  db: Database.Database,
  jobId: string,
  summaryText: string,
) {
  const result = db
    .prepare(
      `UPDATE research_jobs
    SET briefing_status = 'fallback', summary_text = @summaryText
    WHERE id = @jobId AND status = 'succeeded'
      AND (briefing_status IN ('pending','failed') OR (briefing_status='running' AND (briefing_claim_expires_at IS NULL OR briefing_claim_expires_at <= @now)))
      AND briefing_attempt_count >= briefing_max_attempts`,
    )
    .run({ jobId, summaryText, now: new Date().toISOString() });
  return result.changes === 1 ? getResearchJob(db, jobId) : undefined;
}

export function interruptResearchJob(
  db: Database.Database,
  claim: ClaimedResearchJob,
  errorText = 'Research worker stopped before completion.',
  now = new Date(),
) {
  const interrupt = db.transaction(() => {
    const job = getResearchJob(db, claim.job.id);
    if (
      !job ||
      job.claim_token !== claim.claimToken ||
      !['claimed', 'running', 'cancel_requested'].includes(job.status)
    ) {
      throw new Error('Research job claim is no longer active.');
    }
    const nowIso = now.toISOString();
    const userCancelled = job.status === 'cancel_requested';
    const canRetry = !userCancelled && job.attempt_count < job.max_attempts;
    const finalError = userCancelled ? 'Research was cancelled.' : errorText;
    db.prepare(
      `
      UPDATE research_job_runs
      SET status = @runStatus, finished_at = @now, error_text = @errorText
      WHERE id = @runId AND claim_token = @claimToken
        AND status IN ('claimed', 'running')
    `,
    ).run({
      runStatus: userCancelled ? 'cancelled' : 'interrupted',
      now: nowIso,
      errorText: finalError,
      runId: claim.runId,
      claimToken: claim.claimToken,
    });
    db.prepare(
      `
      UPDATE research_jobs
      SET status = @status, finished_at = @finishedAt, error_text = @errorText,
          claim_token = NULL, claim_expires_at = NULL,
          delivery_status = @deliveryStatus
      WHERE id = @jobId AND claim_token = @claimToken
    `,
    ).run({
      status: userCancelled ? 'cancelled' : canRetry ? 'queued' : 'failed',
      finishedAt: canRetry ? null : nowIso,
      errorText: finalError,
      deliveryStatus: 'pending',
      jobId: job.id,
      claimToken: claim.claimToken,
    });
  });
  interrupt();
}

export function failResearchJob(
  db: Database.Database,
  claim: ClaimedResearchJob,
  errorText: string,
  status: Extract<ResearchJobStatus, 'failed' | 'timed_out' | 'cancelled'> = 'failed',
  now = new Date(),
) {
  const fail = db.transaction(() => {
    const job = getResearchJob(db, claim.job.id);
    if (
      !job ||
      job.claim_token !== claim.claimToken ||
      !['claimed', 'running', 'cancel_requested'].includes(job.status)
    ) {
      throw new Error('Research job claim is no longer active.');
    }
    const nowIso = now.toISOString();
    db.prepare(
      `
      UPDATE research_job_runs
      SET status = @status, finished_at = @now, error_text = @errorText
      WHERE id = @runId AND claim_token = @claimToken
        AND status IN ('claimed', 'running')
    `,
    ).run({ status, now: nowIso, errorText, runId: claim.runId, claimToken: claim.claimToken });
    db.prepare(
      `
      UPDATE research_jobs
      SET status = @status, finished_at = @now, error_text = @errorText,
          claim_token = NULL, claim_expires_at = NULL, delivery_status = 'pending'
      WHERE id = @jobId AND claim_token = @claimToken
    `,
    ).run({ status, now: nowIso, errorText, jobId: job.id, claimToken: claim.claimToken });
  });
  fail();
}

export function requestResearchCancellation(
  db: Database.Database,
  jobId: string,
  userId: string,
  now = new Date(),
) {
  const request = db.transaction(() => {
    const job = db
      .prepare(
        `
      SELECT * FROM research_jobs WHERE id = @jobId AND user_id = @userId
    `,
      )
      .get({ jobId, userId }) as ResearchJobRow | undefined;
    if (!job) return undefined;
    if (job.status === 'queued') {
      db.prepare(
        `
        UPDATE research_jobs
        SET status = 'cancelled', cancel_requested_at = @now, finished_at = @now,
            error_text = 'Cancelled before research started', delivery_status = 'pending'
        WHERE id = @jobId AND user_id = @userId AND status = 'queued'
      `,
      ).run({ jobId, userId, now: now.toISOString() });
    } else if (['claimed', 'running'].includes(job.status)) {
      db.prepare(
        `
        UPDATE research_jobs
        SET status = 'cancel_requested', cancel_requested_at = @now
        WHERE id = @jobId AND user_id = @userId AND status IN ('claimed', 'running')
      `,
      ).run({ jobId, userId, now: now.toISOString() });
    }
    return getResearchJob(db, jobId);
  });
  return request();
}

export function listPendingResearchDeliveries(db: Database.Database, limit = 10) {
  return db
    .prepare(
      `
    SELECT * FROM research_jobs
    WHERE status IN ('succeeded', 'failed', 'timed_out', 'cancelled')
      AND delivery_status IN ('pending', 'failed')
    ORDER BY finished_at ASC, created_at ASC
    LIMIT @limit
  `,
    )
    .all({ limit: Math.max(1, Math.min(limit, 100)) }) as ResearchJobRow[];
}

export function markResearchDelivery(
  db: Database.Database,
  jobId: string,
  status: Extract<ResearchDeliveryStatus, 'queued' | 'sent' | 'failed'>,
  errorText?: string,
) {
  const result = db
    .prepare(
      `
    UPDATE research_jobs
    SET delivery_status = @status, delivery_error = @errorText
    WHERE id = @jobId AND status IN ('succeeded', 'failed', 'timed_out', 'cancelled')
  `,
    )
    .run({ jobId, status, errorText: errorText ?? null });
  return result.changes === 1;
}
