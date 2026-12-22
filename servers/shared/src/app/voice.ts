import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import type { AppStore } from './store.js';
import { AppError } from './errors.js';
import {
  VOICE_LIMITS,
  inspectVoiceWav,
  voiceUploadSchema,
  voiceSourceSchema,
} from './voice-contracts.js';
import type { PcmTranscriber } from '../audio/pcm-transcription.js';
import { VoiceMessages } from './voice-messages.js';
import { requireBackendGeneration } from '../operations/backend-state-compatibility.js';

type Row = {
  id: string;
  agent_id: string;
  thread_id: string;
  request_key: string;
  payload_hash: string;
  status: string;
  revision: number;
  bytes: number;
  duration_ms: number;
  sha256: string;
  transcript: string | null;
  provider: string | null;
  model: string | null;
  language: string;
  error: string | null;
  attempts: number;
  claim: string | null;
  lease_until: number | null;
  applied_run_id: string | null;
  created_at: string;
  updated_at: string;
};
const digest = (bytes: Buffer | string) => crypto.createHash('sha256').update(bytes).digest('hex');

/** Private input-preparation receipts, not a searchable agent transcript or an automatic message. */
export class VoiceInputs {
  private requestStatement?: Database.Statement;
  readonly directory: string;
  readonly messages: VoiceMessages;
  private pending = 0;
  constructor(
    private readonly store: AppStore,
    private readonly clock: () => number = Date.now,
  ) {
    this.directory = path.join(store.root, '.data', 'voice');
    if (fs.existsSync(this.directory) && fs.lstatSync(this.directory).isSymbolicLink())
      throw Error('Voice storage must not be symlinked');
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    fs.chmodSync(this.directory, 0o700);
    this.messages = new VoiceMessages(store, this);
  }
  row(id: string) {
    const row = this.store.db.prepare('SELECT * FROM app_voice_jobs WHERE id=?').get(id) as
      Row | undefined;
    if (!row) throw new AppError(404, 'Recording receipt not found');
    if (this.store.minionDeletions.isDeleted(row.agent_id))
      throw new AppError(410, 'This Minion recording was deleted and is no longer available');
    return row;
  }
  hasRequestKey(requestKey: string): boolean {
    this.requestStatement ??= this.store.db.prepare(
      'SELECT 1 FROM app_voice_jobs WHERE request_key=?',
    );
    return !!this.requestStatement.get(requestKey);
  }
  file(id: string) {
    if (!/^[a-f0-9-]{36}$/u.test(id) || fs.lstatSync(this.directory).isSymbolicLink())
      throw new AppError(404, 'Recording unavailable');
    return path.join(this.directory, id + '.wav');
  }
  get(id: string) {
    const r = this.row(id),
      message = this.messages.row(id);
    return {
      id: r.id,
      agentId: r.agent_id,
      threadId: r.thread_id,
      status: r.status,
      revision: r.revision,
      bytes: r.bytes,
      durationMs: r.duration_ms,
      sha256: r.sha256,
      transcript: r.transcript,
      provider: r.provider,
      model: r.model,
      language: r.language,
      error: r.error ?? message?.admission_error ?? null,
      attempts: r.attempts,
      appliedRunId: r.applied_run_id,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      mode: message ? ('message' as const) : ('review' as const),
      audioAvailable: !!message && r.status !== 'cancelled' && fs.existsSync(this.file(id)),
      stopCommandId: message?.stop_command_id ?? null,
    };
  }
  private event(id: string) {
    const r = this.row(id);
    this.store.event(
      'voice.updated',
      { id, status: r.status, revision: r.revision },
      r.agent_id,
      r.thread_id,
    );
  }
  async accept(
    threadId: string,
    input: unknown,
    bytes: Buffer,
    authorize: () => void,
    deviceId?: string,
  ) {
    const fields = voiceUploadSchema.parse(input);
    let durationMs: number;
    try {
      ({ durationMs } = inspectVoiceWav(bytes));
    } catch (error) {
      throw new AppError(415, (error as Error).message);
    }
    const message = fields.mode === 'message';
    if (message && !deviceId)
      throw new AppError(403, 'Voice messages require a paired owner phone');
    const sha256 = digest(bytes);
    const hash = digest(
      JSON.stringify(
        message
          ? {
              threadId,
              sha256,
              mode: 'message',
              ...(fields.replyToMessageId ? { replyToMessageId: fields.replyToMessageId } : {}),
            }
          : {
              threadId,
              sha256,
              ...(fields.replyToMessageId ? { replyToMessageId: fields.replyToMessageId } : {}),
            },
      ),
    );
    const previous = () => {
      const r = this.store.db
        .prepare('SELECT id,payload_hash FROM app_voice_jobs WHERE request_key=?')
        .get(fields.requestKey) as { id: string; payload_hash: string } | undefined;
      if (!r) return null;
      if (r.payload_hash !== hash)
        throw new AppError(409, 'Recording key was already used with different bytes or recipient');
      return { job: this.get(r.id), created: false };
    };
    const notCancelled = () => {
      if (
        this.store.db
          .prepare('SELECT 1 FROM app_voice_cancellations WHERE request_key=?')
          .get(fields.requestKey)
      )
        throw new AppError(409, 'This recording upload was discarded', 'voice_upload_cancelled');
    };
    authorize();
    notCancelled();
    const replay = previous();
    if (replay) return replay;
    if (message) requireBackendGeneration(this.store.root, this.store.installationId, 4);
    const thread = this.store.thread(threadId);
    if (this.store.agent(thread.agentId).status === 'archived')
      throw new AppError(409, 'Restore this identity before adding a recording');
    if (this.pending >= 2) throw new AppError(429, 'Recording uploads are busy');
    this.pending++;
    const id = crypto.randomUUID();
    const file = this.file(id);
    try {
      const handle = await fs.promises.open(file, 'wx', 0o600);
      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
      const accepted = this.store.db
        .transaction(() => {
          authorize();
          notCancelled();
          const existing = previous();
          if (existing) return existing;
          if (this.store.agent(thread.agentId).status === 'archived')
            throw new AppError(409, 'Restore this identity before adding a recording');
          if (fields.replyToMessageId)
            this.store.chatInteractions.assertReplyTarget(threadId, fields.replyToMessageId);
          const count = (
            this.store.db
              .prepare(
                "SELECT count(*) AS n FROM app_voice_jobs WHERE status IN ('queued','transcribing')",
              )
              .get() as { n: number }
          ).n;
          const receipts = (
            this.store.db.prepare('SELECT count(*) AS n FROM app_voice_jobs').get() as { n: number }
          ).n;
          const files = fs.readdirSync(this.directory);
          const size = files.reduce(
            (n, name) => n + fs.lstatSync(path.join(this.directory, name)).size,
            0,
          );
          if (count >= VOICE_LIMITS.queue)
            throw new AppError(429, 'The transcription queue is full');
          if (
            receipts >= VOICE_LIMITS.receipts ||
            files.length > 1024 ||
            size > VOICE_LIMITS.storedBytes
          )
            throw new AppError(
              409,
              'Recording storage needs owner review. Existing receipts are preserved.',
            );
          const now = new Date(this.clock()).toISOString();
          this.store.db
            .prepare(
              `INSERT INTO app_voice_jobs(id,agent_id,thread_id,request_key,payload_hash,status,revision,bytes,duration_ms,sha256,language,created_at,updated_at)
          VALUES(?,?,?,?,?,'queued',1,?,?,?,'en',?,?)`,
            )
            .run(
              id,
              thread.agentId,
              threadId,
              fields.requestKey,
              hash,
              bytes.length,
              durationMs,
              sha256,
              now,
              now,
            );
          if (message) this.messages.accept(id, deviceId!, fields.replyToMessageId);
          this.event(id);
          return { job: this.get(id), created: true };
        })
        .immediate();
      if (!accepted.created) await fs.promises.rm(file, { force: true });
      return accepted;
    } catch (error) {
      await fs.promises.rm(file, { force: true });
      throw error;
    } finally {
      this.pending--;
    }
  }
  recover() {
    return this.store.db
      .transaction(() => {
        const expired = this.store.db
          .prepare("SELECT id FROM app_voice_jobs WHERE status='transcribing' AND lease_until<=?")
          .all(this.clock()) as { id: string }[];
        for (const r of expired) {
          this.store.db
            .prepare(
              "UPDATE app_voice_jobs SET status='interrupted',revision=revision+1,error='Transcription interrupted. Review and retry explicitly.',claim=NULL,lease_until=NULL,updated_at=? WHERE id=?",
            )
            .run(new Date(this.clock()).toISOString(), r.id);
          this.event(r.id);
        }
        return expired.map((r) => r.id);
      })
      .immediate();
  }
  claim(worker: string, engine: ReturnType<PcmTranscriber['status']>) {
    return this.store.db
      .transaction(() => {
        this.recover();
        if (
          !engine.ready ||
          (
            this.store.db
              .prepare("SELECT count(*) AS n FROM app_voice_jobs WHERE status='transcribing'")
              .get() as { n: number }
          ).n
        )
          return null;
        const row = this.store.db
          .prepare("SELECT id FROM app_voice_jobs WHERE status='queued' ORDER BY rowid LIMIT 1")
          .get() as { id: string } | undefined;
        if (!row) return null;
        const claim = worker + ':' + crypto.randomUUID();
        this.store.db
          .prepare(
            "UPDATE app_voice_jobs SET status='transcribing',revision=revision+1,attempts=attempts+1,provider=?,model=?,claim=?,lease_until=?,updated_at=? WHERE id=?",
          )
          .run(
            engine.provider,
            engine.model,
            claim,
            this.clock() + VOICE_LIMITS.leaseMs,
            new Date(this.clock()).toISOString(),
            row.id,
          );
        this.event(row.id);
        return { id: row.id, claim };
      })
      .immediate();
  }
  heartbeat(id: string, claim: string) {
    return (
      this.store.db
        .prepare(
          "UPDATE app_voice_jobs SET lease_until=? WHERE id=? AND claim=? AND status='transcribing' AND lease_until>?",
        )
        .run(this.clock() + VOICE_LIMITS.leaseMs, id, claim, this.clock()).changes === 1
    );
  }
  assertClaim(id: string, claim: string) {
    const r = this.row(id);
    if (r.status !== 'transcribing' || r.claim !== claim || (r.lease_until ?? 0) <= this.clock())
      throw Error('Transcription ownership ended');
    return r;
  }
  async read(id: string, claim: string) {
    const r = this.assertClaim(id, claim);
    const file = await fs.promises.open(
      this.file(id),
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
    );
    try {
      const stat = await file.stat();
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        stat.size !== r.bytes ||
        stat.size > VOICE_LIMITS.uploadBytes
      )
        throw Error('Recording unavailable');
      const bytes = await file.readFile();
      if (digest(bytes) !== r.sha256) throw Error('Recording changed');
      inspectVoiceWav(bytes);
      this.assertClaim(id, claim);
      return bytes;
    } finally {
      await file.close();
    }
  }
  finish(id: string, claim: string, result: { text: string; provider: string; model: string }) {
    const text = result.text.trim();
    if (!text || text.length > VOICE_LIMITS.transcriptCharacters)
      throw Error('Transcript is empty or exceeds the limit');
    this.store.db
      .transaction(() => {
        this.assertClaim(id, claim);
        this.store.db
          .prepare(
            "UPDATE app_voice_jobs SET status='ready',revision=revision+1,transcript=?,provider=?,model=?,error=NULL,claim=NULL,lease_until=NULL,updated_at=? WHERE id=?",
          )
          .run(text, result.provider, result.model, new Date(this.clock()).toISOString(), id);
        this.messages.deliver(id);
        this.event(id);
      })
      .immediate();
    if (!this.messages.row(id))
      try {
        fs.unlinkSync(this.file(id));
      } catch {}
    return this.get(id);
  }
  fail(id: string, claim: string, interrupted = false) {
    this.store.db
      .transaction(() => {
        this.assertClaim(id, claim);
        this.store.db
          .prepare(
            'UPDATE app_voice_jobs SET status=?,revision=revision+1,error=?,claim=NULL,lease_until=NULL,updated_at=? WHERE id=?',
          )
          .run(
            interrupted ? 'interrupted' : 'failed',
            interrupted
              ? 'Transcription interrupted. Retry explicitly.'
              : 'Transcription did not finish. Retry or record again.',
            new Date(this.clock()).toISOString(),
            id,
          );
        this.event(id);
      })
      .immediate();
  }
  retry(id: string, revision: number) {
    return this.store.db
      .transaction(() => {
        const r = this.row(id);
        if (
          r.revision === revision &&
          r.status === 'ready' &&
          !r.applied_run_id &&
          this.messages.row(id)
        ) {
          this.messages.deliver(id);
          return this.get(id);
        }
        if (
          r.revision !== revision ||
          !['failed', 'interrupted'].includes(r.status) ||
          r.applied_run_id
        )
          throw new AppError(409, 'Recording state changed. Refresh before retrying');
        if (r.attempts >= VOICE_LIMITS.attempts)
          throw new AppError(
            409,
            'This recording reached three transcription attempts. Record again',
          );
        if (!fs.existsSync(this.file(id)))
          throw new AppError(409, 'The private recording is unavailable. Record again');
        if (
          (
            this.store.db
              .prepare(
                "SELECT count(*) AS n FROM app_voice_jobs WHERE status IN ('queued','transcribing')",
              )
              .get() as { n: number }
          ).n >= VOICE_LIMITS.queue
        )
          throw new AppError(429, 'The transcription queue is full');
        this.store.db
          .prepare(
            "UPDATE app_voice_jobs SET status='queued',revision=revision+1,error=NULL,updated_at=? WHERE id=?",
          )
          .run(new Date(this.clock()).toISOString(), id);
        this.event(id);
        return this.get(id);
      })
      .immediate();
  }
  cancel(id: string, revision: number) {
    const result = this.store.db
      .transaction(() => {
        const r = this.row(id);
        if (r.revision !== revision)
          throw new AppError(409, 'Recording state changed. Refresh before discarding');
        if (this.messages.row(id) && (r.applied_run_id || this.messages.row(id)?.stop_command_id))
          throw new AppError(
            409,
            'This voice message was already sent. Ask Furby to stop its work instead.',
          );
        this.store.db
          .prepare(
            "UPDATE app_voice_jobs SET status='cancelled',revision=revision+1,transcript=NULL,error=NULL,claim=NULL,lease_until=NULL,updated_at=? WHERE id=?",
          )
          .run(new Date(this.clock()).toISOString(), id);
        this.event(id);
        return this.get(id);
      })
      .immediate();
    try {
      fs.unlinkSync(this.file(id));
    } catch {}
    return result;
  }
  cancelUpload(threadId: string, requestKey: string) {
    return this.store.db
      .transaction(() => {
        this.store.thread(threadId);
        const old = this.store.db
          .prepare('SELECT thread_id FROM app_voice_cancellations WHERE request_key=?')
          .get(requestKey) as { thread_id: string } | undefined;
        const job = this.store.db
          .prepare('SELECT id,thread_id FROM app_voice_jobs WHERE request_key=?')
          .get(requestKey) as { id: string; thread_id: string } | undefined;
        if ((old && old.thread_id !== threadId) || (job && job.thread_id !== threadId))
          throw new AppError(409, 'This recording belongs to another conversation');
        if (!old) {
          if (
            (
              this.store.db.prepare('SELECT count(*) AS n FROM app_voice_cancellations').get() as {
                n: number;
              }
            ).n >= VOICE_LIMITS.cancellations
          )
            throw new AppError(409, 'Recording cancellation history needs owner review');
          this.store.db
            .prepare('INSERT INTO app_voice_cancellations VALUES(?,?,?)')
            .run(requestKey, threadId, new Date(this.clock()).toISOString());
        }
        if (job && this.row(job.id).status !== 'cancelled')
          this.cancel(job.id, this.row(job.id).revision);
        return { cancelled: true, jobId: job?.id ?? null };
      })
      .immediate();
  }
  recordSend(runId: string, input: unknown, text: string) {
    const source = voiceSourceSchema.parse(input);
    const r = this.row(source.id);
    const run = this.store.run(runId);
    if (run.origin !== 'owner' || r.thread_id !== run.threadId || r.agent_id !== run.agentId)
      throw new AppError(
        409,
        'This recording belongs to another conversation',
        'voice_target_conflict',
      );
    if (
      r.status !== 'ready' ||
      r.revision !== source.revision ||
      r.applied_run_id ||
      this.messages.row(r.id)?.stop_command_id
    )
      throw new AppError(
        409,
        'This recording has changed or was already sent. Refresh its review',
        'voice_review_conflict',
      );
    if (!text.trim()) throw new AppError(400, 'Review the transcript before sending');
    if (this.messages.row(r.id) && text !== r.transcript)
      throw new AppError(409, 'Voice message text must match its original transcription');
    this.store.db
      .prepare('INSERT INTO app_run_voice_refs VALUES(?,?,?,?)')
      .run(runId, r.id, source.revision, digest(text));
    this.store.db
      .prepare(
        'UPDATE app_voice_jobs SET applied_run_id=?,revision=revision+1,updated_at=? WHERE id=?',
      )
      .run(runId, new Date(this.clock()).toISOString(), r.id);
    this.event(r.id);
  }
  sourceForRun(runId: string) {
    const source = this.store.db
      .prepare(
        `SELECT j.id,r.source_revision AS revision,j.duration_ms AS durationMs,j.provider,j.model
    FROM app_run_voice_refs r JOIN app_voice_jobs j ON j.id=r.voice_id WHERE r.run_id=?`,
      )
      .get(runId) as
      | { id: string; revision: number; durationMs: number; provider: string; model: string }
      | undefined;
    return source
      ? {
          ...source,
          audioAvailable: !!this.messages.row(source.id) && fs.existsSync(this.file(source.id)),
        }
      : null;
  }
}

export class VoiceWorker {
  private readonly id = crypto.randomUUID();
  private timer?: NodeJS.Timeout;
  private work?: Promise<void>;
  private running?: {
    id: string;
    claim: string;
    abort: AbortController;
    heartbeat: NodeJS.Timeout;
  };
  private stopped = false;
  constructor(
    private readonly inputs: VoiceInputs,
    readonly engine: PcmTranscriber,
  ) {}
  start() {
    this.inputs.recover();
    this.timer = setInterval(() => this.tick(), 1000);
    this.tick();
  }
  tick() {
    if (this.stopped || this.work) return;
    this.inputs.recover();
    const claim = this.inputs.claim(this.id, this.engine.status());
    if (!claim) return;
    const abort = new AbortController();
    const heartbeat = setInterval(() => {
      if (!this.inputs.heartbeat(claim.id, claim.claim)) abort.abort();
    }, VOICE_LIMITS.heartbeatMs);
    this.running = { id: claim.id, claim: claim.claim, abort, heartbeat };
    this.work = (async () => {
      try {
        await this.inputs.read(claim.id, claim.claim);
        const result = await this.engine.transcribe(
          this.inputs.file(claim.id),
          this.inputs.directory,
          abort.signal,
        );
        if (abort.signal.aborted || this.stopped) throw Error('Transcription stopped');
        this.inputs.finish(claim.id, claim.claim, result);
      } catch {
        try {
          this.inputs.fail(claim.id, claim.claim, this.stopped);
        } catch {}
      } finally {
        clearInterval(heartbeat);
        this.running = undefined;
        this.work = undefined;
      }
    })();
  }
  cancel(id: string) {
    if (this.running?.id === id) this.running.abort.abort();
  }
  async stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.running) {
      clearInterval(this.running.heartbeat);
      try {
        this.inputs.fail(this.running.id, this.running.claim, true);
      } catch {}
      this.running.abort.abort();
    }
    if (this.work) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        this.work,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 2500);
        }),
      ]);
      if (timer) clearTimeout(timer);
    }
  }
}
