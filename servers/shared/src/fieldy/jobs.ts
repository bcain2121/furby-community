import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import type { FieldyConversation } from './client.js';

export type FieldyJobStatus =
  'observed' | 'queued' | 'claimed' | 'running' | 'succeeded' | 'failed' | 'needs_attention';
export type FieldyDeliveryStatus = 'pending' | 'queued' | 'sent' | 'failed' | 'not_applicable';

export interface FieldyJobRow {
  id: string;
  fieldy_conversation_id: string;
  user_id: string;
  telegram_chat_id: number;
  title: string | null;
  start_time: string;
  end_time: string | null;
  provider_updated_at: string;
  status: FieldyJobStatus;
  requested_model: string;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  claim_token: string | null;
  claim_expires_at: string | null;
  attempt_count: number;
  max_attempts: number;
  result_text: string | null;
  error_text: string | null;
  transcript_html_path: string | null;
  transcript_filename: string | null;
  document_delivery_status: FieldyDeliveryStatus;
  document_delivery_error: string | null;
  delivery_status: FieldyDeliveryStatus;
  delivery_error: string | null;
  metadata_json: string;
  next_check_at: string | null;
}

export interface ClaimedFieldyJob {
  job: FieldyJobRow;
  runId: string;
  claimToken: string;
}

export interface FieldyJobDefaults {
  userId: string;
  telegramChatId: number;
  requestedModel: string;
  maxAttempts?: number;
}

function conversationMetadata(conversation: FieldyConversation, existingMetadata?: string) {
  let existing: Record<string, unknown> = {};
  try {
    existing = JSON.parse(existingMetadata || '{}');
  } catch {
    // Provider refreshes may safely replace malformed optional metadata.
  }
  return JSON.stringify({
    ...existing,
    speakers: conversation.speakers ?? [],
    keywords: conversation.keywords ?? [],
    type: conversation.type,
    providerSummary: conversation.summary ?? undefined,
  });
}

function refreshQueuedConversation(db: Database.Database, conversation: FieldyConversation) {
  const existing = getFieldyJob(db, conversation.id);
  if (!existing || existing.status !== 'queued') return;
  db.prepare(
    `UPDATE fieldy_jobs SET
    title = COALESCE(@title, title), start_time = @startTime, end_time = @endTime,
    provider_updated_at = @updatedAt, metadata_json = @metadataJson
    WHERE id = @id AND status = 'queued'`,
  ).run({
    id: existing.id,
    title: conversation.title ?? null,
    startTime: conversation.startTime,
    endTime: conversation.endTime,
    updatedAt: conversation.updatedAt,
    metadataJson: conversationMetadata(conversation, existing.metadata_json),
  });
}

function insertConversation(
  db: Database.Database,
  conversation: FieldyConversation,
  defaults: FieldyJobDefaults,
  status: Extract<FieldyJobStatus, 'observed' | 'queued'>,
  now: Date,
) {
  if (
    !conversation.id ||
    !conversation.startTime ||
    !conversation.endTime ||
    !conversation.updatedAt
  )
    return 0;
  const result = db
    .prepare(
      `
    INSERT OR IGNORE INTO fieldy_jobs (
      id, fieldy_conversation_id, user_id, telegram_chat_id, title,
      start_time, end_time, provider_updated_at, status, requested_model,
      created_at, max_attempts, delivery_status, metadata_json
    ) VALUES (
      @id, @conversationId, @userId, @telegramChatId, @title,
      @startTime, @endTime, @updatedAt, @status, @requestedModel,
      @createdAt, @maxAttempts, @deliveryStatus, @metadataJson
    )
  `,
    )
    .run({
      id: crypto.randomUUID(),
      conversationId: conversation.id,
      userId: defaults.userId,
      telegramChatId: defaults.telegramChatId,
      title: conversation.title ?? null,
      startTime: conversation.startTime,
      endTime: conversation.endTime,
      updatedAt: conversation.updatedAt,
      status,
      requestedModel: defaults.requestedModel,
      createdAt: now.toISOString(),
      maxAttempts: Math.max(1, defaults.maxAttempts ?? 2),
      deliveryStatus: status === 'observed' ? 'not_applicable' : 'pending',
      metadataJson: conversationMetadata(conversation),
    });
  if (result.changes === 0 && status === 'queued') refreshQueuedConversation(db, conversation);
  return result.changes;
}

export function isFieldyBootstrapped(db: Database.Database) {
  return Boolean(db.prepare("SELECT 1 FROM fieldy_sync_state WHERE key = 'bootstrapped'").get());
}

export function getFieldyLastPollAt(db: Database.Database) {
  const row = db
    .prepare("SELECT value FROM fieldy_sync_state WHERE key = 'last_successful_poll_at'")
    .get() as { value: string } | undefined;
  if (!row) return undefined;
  const value = new Date(row.value);
  return Number.isNaN(value.getTime()) ? undefined : value;
}

export function bootstrapFieldyConversations(
  db: Database.Database,
  conversations: FieldyConversation[],
  defaults: FieldyJobDefaults,
  now = new Date(),
) {
  const bootstrap = db.transaction(() => {
    let observed = 0;
    for (const conversation of conversations)
      observed += insertConversation(db, conversation, defaults, 'observed', now);
    db.prepare(
      `
      INSERT INTO fieldy_sync_state (key, value, updated_at)
      VALUES ('bootstrapped', 'true', @now)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `,
    ).run({ now: now.toISOString() });
    db.prepare(
      `
      INSERT INTO fieldy_sync_state (key, value, updated_at)
      VALUES ('last_successful_poll_at', @now, @now)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `,
    ).run({ now: now.toISOString() });
    return observed;
  });
  return bootstrap();
}

export function acceptFieldyConversations(
  db: Database.Database,
  conversations: FieldyConversation[],
  defaults: FieldyJobDefaults,
  now = new Date(),
) {
  const accept = db.transaction(() => {
    let accepted = 0;
    for (const conversation of conversations)
      accepted += insertConversation(db, conversation, defaults, 'queued', now);
    db.prepare(
      `
      INSERT INTO fieldy_sync_state (key, value, updated_at)
      VALUES ('last_successful_poll_at', @now, @now)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `,
    ).run({ now: now.toISOString() });
    return accepted;
  });
  return accept();
}

export function getFieldyJob(db: Database.Database, conversationId: string) {
  return db
    .prepare('SELECT * FROM fieldy_jobs WHERE fieldy_conversation_id = ?')
    .get(conversationId) as FieldyJobRow | undefined;
}

export function getFieldyJobById(db: Database.Database, id: string) {
  return db.prepare('SELECT * FROM fieldy_jobs WHERE id = ?').get(id) as FieldyJobRow | undefined;
}

export function claimNextFieldyJob(
  db: Database.Database,
  now = new Date(),
  options: { leaseSeconds?: number } = {},
): ClaimedFieldyJob | null {
  const nowIso = now.toISOString();
  const leaseSeconds = Math.max(60, options.leaseSeconds ?? 600);
  const expiresAt = new Date(now.getTime() + leaseSeconds * 1_000).toISOString();
  const claim = db.transaction(() => {
    const exhausted = db
      .prepare(
        `
      SELECT id FROM fieldy_jobs
      WHERE status IN ('claimed', 'running')
        AND claim_expires_at <= @now AND attempt_count >= max_attempts
    `,
      )
      .all({ now: nowIso }) as Array<{ id: string }>;
    for (const row of exhausted) {
      const error = 'Fieldy worker lease expired and the retry budget was exhausted.';
      db.prepare(
        `UPDATE fieldy_job_runs SET status = 'interrupted', finished_at = @now,
        error_text = COALESCE(error_text, @error) WHERE job_id = @id AND status IN ('claimed', 'running')`,
      ).run({ id: row.id, now: nowIso, error });
      db.prepare(
        `UPDATE fieldy_jobs SET status = 'failed', finished_at = @now, error_text = @error,
        claim_token = NULL, claim_expires_at = NULL, delivery_status = 'pending'
        WHERE id = @id AND status IN ('claimed', 'running')`,
      ).run({ id: row.id, now: nowIso, error });
    }

    const candidate = db
      .prepare(
        `
      SELECT * FROM fieldy_jobs
      WHERE (status = 'queued' AND (next_check_at IS NULL OR next_check_at <= @now)) OR (
        status IN ('claimed', 'running') AND claim_expires_at <= @now AND attempt_count < max_attempts
      )
      ORDER BY created_at ASC LIMIT 1
    `,
      )
      .get({ now: nowIso }) as FieldyJobRow | undefined;
    if (!candidate) return null;

    if (candidate.status !== 'queued') {
      db.prepare(
        `UPDATE fieldy_job_runs SET status = 'interrupted', finished_at = @now,
        error_text = COALESCE(error_text, 'Fieldy worker lease expired before completion')
        WHERE job_id = @id AND status IN ('claimed', 'running')`,
      ).run({ id: candidate.id, now: nowIso });
    }
    const claimToken = crypto.randomUUID();
    const result = db
      .prepare(
        `
      UPDATE fieldy_jobs SET status = 'claimed', claim_token = @claimToken,
        claim_expires_at = @expiresAt, started_at = COALESCE(started_at, @now),
        attempt_count = attempt_count + 1, next_check_at = NULL
      WHERE id = @id AND ((status = 'queued' AND (next_check_at IS NULL OR next_check_at <= @now)) OR (
        status IN ('claimed', 'running') AND claim_expires_at <= @now AND attempt_count < max_attempts
      ))
    `,
      )
      .run({ id: candidate.id, claimToken, expiresAt, now: nowIso });
    if (result.changes !== 1) return null;
    const job = getFieldyJobById(db, candidate.id)!;
    const runId = crypto.randomUUID();
    db.prepare(
      `INSERT INTO fieldy_job_runs (
      id, job_id, claim_token, attempt_number, status, started_at
    ) VALUES (@runId, @jobId, @claimToken, @attemptNumber, 'claimed', @now)`,
    ).run({ runId, jobId: job.id, claimToken, attemptNumber: job.attempt_count, now: nowIso });
    return { job, runId, claimToken };
  });
  return claim.immediate();
}

export function markFieldyJobRunning(db: Database.Database, claim: ClaimedFieldyJob) {
  const start = db.transaction(() => {
    const result = db
      .prepare(
        `UPDATE fieldy_jobs SET status = 'running'
      WHERE id = @id AND claim_token = @claimToken AND status = 'claimed'`,
      )
      .run({ id: claim.job.id, claimToken: claim.claimToken });
    if (result.changes !== 1) return false;
    db.prepare(
      `UPDATE fieldy_job_runs SET status = 'running'
      WHERE id = @runId AND claim_token = @claimToken AND status = 'claimed'`,
    ).run({ runId: claim.runId, claimToken: claim.claimToken });
    return true;
  });
  return start();
}

export function deferFieldyJob(
  db: Database.Database,
  claim: ClaimedFieldyJob,
  input: { nextCheckAt: Date; reason: string; readiness?: Record<string, unknown> },
  now = new Date(),
) {
  const defer = db.transaction(() => {
    const current = getFieldyJobById(db, claim.job.id);
    if (
      !current ||
      current.claim_token !== claim.claimToken ||
      !['claimed', 'running'].includes(current.status)
    ) {
      throw new Error('Fieldy job claim is no longer active.');
    }
    let metadata: Record<string, unknown> = {};
    try {
      metadata = JSON.parse(current.metadata_json || '{}');
    } catch {
      // Readiness metadata is optional.
    }
    const previous = metadata.transcriptReadiness as
      { checks?: number; firstCheckedAt?: string } | undefined;
    const checks = (previous?.checks ?? 0) + 1;
    const firstCheckedAt = previous?.firstCheckedAt ?? now.toISOString();
    const needsAttention = now.getTime() - new Date(firstCheckedAt).getTime() >= 24 * 3_600_000;
    const baseDelay = Math.max(10_000, input.nextCheckAt.getTime() - now.getTime());
    const nextCheckAt = new Date(
      now.getTime() + Math.min(3_600_000, baseDelay * 2 ** Math.min(6, Math.max(0, checks - 2))),
    );
    const metadataJson = JSON.stringify({
      ...metadata,
      transcriptReadiness: {
        checks,
        firstCheckedAt,
        reason: input.reason,
        checkedAt: now.toISOString(),
        ...(input.readiness ?? {}),
      },
    });
    db.prepare(
      `UPDATE fieldy_job_runs SET status = 'deferred', finished_at = @now,
      error_text = @reason, metadata_json = @metadataJson
      WHERE id = @runId AND claim_token = @claimToken AND status IN ('claimed', 'running')`,
    ).run({
      runId: claim.runId,
      claimToken: claim.claimToken,
      now: now.toISOString(),
      reason: input.reason,
      metadataJson,
    });
    const result = db
      .prepare(
        `UPDATE fieldy_jobs SET status = @status, started_at = NULL,
      finished_at = NULL, claim_token = NULL, claim_expires_at = NULL,
      attempt_count = MAX(0, attempt_count - 1), error_text = @errorText,
      next_check_at = @nextCheckAt, metadata_json = @metadataJson
      WHERE id = @id AND claim_token = @claimToken AND status IN ('claimed', 'running')`,
      )
      .run({
        id: current.id,
        claimToken: claim.claimToken,
        nextCheckAt: nextCheckAt.toISOString(),
        status: needsAttention ? 'needs_attention' : 'queued',
        errorText: needsAttention
          ? 'Transcript still unavailable after 24 hours of readiness checks. Use /fieldy retry <id> to check again.'
          : null,
        metadataJson,
      });
    if (result.changes !== 1) throw new Error('Fieldy job claim is no longer active.');
  });
  defer();
}

export function completeFieldyJob(
  db: Database.Database,
  claim: ClaimedFieldyJob,
  result: {
    title: string;
    resultText: string;
    transcriptHtmlPath: string;
    transcriptFilename: string;
  },
  now = new Date(),
) {
  const complete = db.transaction(() => {
    const nowIso = now.toISOString();
    const run = db
      .prepare(
        `UPDATE fieldy_job_runs SET status = 'succeeded', finished_at = @now,
      output_text = @resultText, error_text = NULL
      WHERE id = @runId AND claim_token = @claimToken AND status IN ('claimed', 'running')`,
      )
      .run({
        runId: claim.runId,
        claimToken: claim.claimToken,
        now: nowIso,
        resultText: result.resultText,
      });
    if (run.changes !== 1) throw new Error('Fieldy job run is no longer active.');
    const job = db
      .prepare(
        `UPDATE fieldy_jobs SET status = 'succeeded', finished_at = @now,
      title = @title, result_text = @resultText, error_text = NULL, metadata_json = @metadataJson,
      transcript_html_path = @transcriptHtmlPath, transcript_filename = @transcriptFilename,
      document_delivery_status = 'pending', document_delivery_error = NULL,
      claim_token = NULL, claim_expires_at = NULL, delivery_status = 'pending'
      WHERE id = @id AND claim_token = @claimToken AND status IN ('claimed', 'running')`,
      )
      .run({
        id: claim.job.id,
        claimToken: claim.claimToken,
        now: nowIso,
        title: result.title,
        metadataJson: claim.job.metadata_json,
        resultText: result.resultText,
        transcriptHtmlPath: result.transcriptHtmlPath,
        transcriptFilename: result.transcriptFilename,
      });
    if (job.changes !== 1) throw new Error('Fieldy job claim is no longer active.');
  });
  complete();
}

export function failFieldyJob(
  db: Database.Database,
  claim: ClaimedFieldyJob,
  errorText: string,
  now = new Date(),
) {
  const fail = db.transaction(() => {
    const current = getFieldyJobById(db, claim.job.id);
    if (
      !current ||
      current.claim_token !== claim.claimToken ||
      !['claimed', 'running'].includes(current.status)
    ) {
      throw new Error('Fieldy job claim is no longer active.');
    }
    const nowIso = now.toISOString();
    const retry = current.attempt_count < current.max_attempts;
    db.prepare(
      `UPDATE fieldy_job_runs SET status = 'failed', finished_at = @now, error_text = @errorText
      WHERE id = @runId AND claim_token = @claimToken AND status IN ('claimed', 'running')`,
    ).run({ runId: claim.runId, claimToken: claim.claimToken, now: nowIso, errorText });
    db.prepare(
      `UPDATE fieldy_jobs SET status = @status, finished_at = @finishedAt,
      error_text = @errorText, claim_token = NULL, claim_expires_at = NULL,
      document_delivery_status = @documentDeliveryStatus,
      delivery_status = 'pending' WHERE id = @id AND claim_token = @claimToken`,
    ).run({
      id: current.id,
      claimToken: claim.claimToken,
      status: retry ? 'queued' : 'failed',
      finishedAt: retry ? null : nowIso,
      errorText,
      documentDeliveryStatus: retry ? 'pending' : 'not_applicable',
    });
  });
  fail();
}

export function listPendingFieldyDeliveries(db: Database.Database, limit = 10) {
  return db
    .prepare(
      `SELECT * FROM fieldy_jobs WHERE status IN ('succeeded', 'failed', 'needs_attention')
    AND (delivery_status IN ('pending', 'failed')
      OR (status = 'succeeded' AND document_delivery_status IN ('pending', 'failed')))
    ORDER BY finished_at ASC LIMIT @limit`,
    )
    .all({ limit: Math.max(1, Math.min(limit, 100)) }) as FieldyJobRow[];
}

export function markFieldyDocumentDelivery(
  db: Database.Database,
  jobId: string,
  status: Extract<FieldyDeliveryStatus, 'queued' | 'sent' | 'failed' | 'not_applicable'>,
  errorText?: string,
) {
  const result = db
    .prepare(
      `UPDATE fieldy_jobs SET document_delivery_status = @status,
    document_delivery_error = @errorText WHERE id = @jobId AND status = 'succeeded'`,
    )
    .run({ jobId, status, errorText: errorText ?? null });
  return result.changes === 1;
}

export function markFieldyDelivery(
  db: Database.Database,
  jobId: string,
  status: Extract<FieldyDeliveryStatus, 'queued' | 'sent' | 'failed'>,
  errorText?: string,
) {
  const result = db
    .prepare(
      `UPDATE fieldy_jobs SET delivery_status = @status,
    delivery_error = @errorText WHERE id = @jobId AND status IN ('succeeded', 'failed', 'needs_attention')`,
    )
    .run({ jobId, status, errorText: errorText ?? null });
  return result.changes === 1;
}
