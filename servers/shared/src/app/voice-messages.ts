import fs from 'node:fs';
import crypto from 'node:crypto';
import type { AppStore } from './store.js';
import type { VoiceInputs } from './voice.js';
import { AppError } from './errors.js';
import { inspectVoiceWav, VOICE_LIMITS } from './voice-contracts.js';

type MessageRow = {
  voice_id: string;
  device_id: string;
  admission_error: string | null;
  stop_command_id: string | null;
};
type Dispatch = {
  beforeAdmission: (threadId: string) => void;
  stop: (threadId: string, deviceId: string, text: string, key: string) => { id: string };
};

/** A released recording is owner input. Its transcription and keyed admission commit together;
 * a worker cannot manufacture this authority by finding arbitrary audio on disk. */
export class VoiceMessages {
  private dispatch?: Dispatch;
  constructor(
    private readonly store: AppStore,
    private readonly inputs: VoiceInputs,
  ) {
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS app_voice_reply_targets(voice_id TEXT PRIMARY KEY REFERENCES app_voice_jobs(id),reply_to_message_id TEXT NOT NULL REFERENCES app_messages(id));
    `);
  }
  configure(dispatch: Dispatch) {
    this.dispatch = dispatch;
  }
  row(id: string) {
    return this.store.db.prepare('SELECT * FROM app_voice_messages WHERE voice_id=?').get(id) as
      MessageRow | undefined;
  }
  accept(id: string, deviceId: string, replyToMessageId?: string) {
    if (this.store.device(deviceId).status !== 'active')
      throw new AppError(403, 'Pair this phone before sending a voice message');
    this.store.db.prepare('INSERT INTO app_voice_messages VALUES(?,?,NULL,NULL)').run(id, deviceId);
    if (replyToMessageId) {
      this.store.db
        .prepare('INSERT OR REPLACE INTO app_voice_reply_targets VALUES(?,?)')
        .run(id, replyToMessageId);
    }
  }
  deliver(id: string) {
    const message = this.row(id);
    if (!message) return;
    const r = this.inputs.row(id);
    if (r.status !== 'ready' || r.applied_run_id || message.stop_command_id) return;
    try {
      this.store.db.transaction(() => {
        if (!r.transcript) throw new AppError(409, 'Recording has no transcript');
        this.dispatch?.beforeAdmission(r.thread_id);
        if (
          /^\/?(?:stop|stop now|stop that|stop working|please stop|stop please|cancel|cancel that)[.!?]*$/u.test(
            r.transcript.trim().toLowerCase().replace(/\s+/gu, ' '),
          )
        ) {
          if (!this.dispatch) throw new AppError(503, 'Stop handling is unavailable');
          const receipt = this.dispatch.stop(
            r.thread_id,
            message.device_id,
            r.transcript,
            r.request_key,
          );
          this.store.db
            .prepare(
              'UPDATE app_voice_messages SET stop_command_id=?,admission_error=NULL WHERE voice_id=?',
            )
            .run(receipt.id, id);
        } else {
          const replyRow = this.store.db
            .prepare('SELECT reply_to_message_id FROM app_voice_reply_targets WHERE voice_id=?')
            .get(id) as { reply_to_message_id: string } | undefined;
          const replyToMessageId =
            replyRow && !this.store.chatInteractions.isDeletedMessage(replyRow.reply_to_message_id)
              ? replyRow.reply_to_message_id
              : undefined;
          this.store.admit(r.thread_id, r.transcript, r.request_key, {
            voiceSource: { id, revision: r.revision },
            ...(replyToMessageId ? { replyToMessageId } : {}),
          });
          this.store.db
            .prepare('UPDATE app_voice_messages SET admission_error=NULL WHERE voice_id=?')
            .run(id);
        }
      })();
    } catch {
      this.store.db
        .prepare('UPDATE app_voice_messages SET admission_error=? WHERE voice_id=?')
        .run(
          'Recording saved. Furby could not begin this message. Retry when this recipient is active and the queue has room.',
          id,
        );
    }
    this.store.event(
      'voice.updated',
      { id, status: this.inputs.row(id).status, revision: this.inputs.row(id).revision },
      r.agent_id,
      r.thread_id,
    );
  }
  page(threadId: string, before?: string) {
    this.store.thread(threadId);
    let cursor: number | null = null;
    if (before) {
      const row = this.store.db
        .prepare('SELECT rowid AS n FROM app_voice_jobs WHERE id=? AND thread_id=?')
        .get(before, threadId) as { n: number } | undefined;
      if (!row) throw new AppError(400, 'Voice message cursor belongs to another conversation');
      cursor = row.n;
    }
    const rows = this.store.db
      .prepare(
        'SELECT j.id FROM app_voice_jobs j JOIN app_voice_messages m ON m.voice_id=j.id WHERE j.thread_id=? AND (? IS NULL OR j.rowid<?) ORDER BY j.rowid DESC LIMIT 41',
      )
      .all(threadId, cursor, cursor) as { id: string }[];
    return {
      messages: rows
        .slice(0, 40)
        .reverse()
        .map((row) => this.inputs.get(row.id)),
      nextBefore: rows.length > 40 ? rows[39].id : null,
    };
  }
  async audio(id: string, authorize: () => void) {
    authorize();
    const row = this.inputs.row(id);
    if (!this.row(id) || row.status === 'cancelled')
      throw new AppError(404, 'This voice message has no retained audio');
    const handle = await fs.promises.open(
      this.inputs.file(id),
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
    );
    try {
      const stat = await handle.stat();
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        stat.size !== row.bytes ||
        stat.size > VOICE_LIMITS.uploadBytes
      )
        throw new AppError(404, 'The original recording is unavailable');
      const bytes = await handle.readFile();
      if (crypto.createHash('sha256').update(bytes).digest('hex') !== row.sha256)
        throw new AppError(409, 'The original recording changed');
      inspectVoiceWav(bytes);
      authorize();
      if (this.inputs.row(id).status === 'cancelled')
        throw new AppError(404, 'This recording was discarded');
      return bytes;
    } finally {
      await handle.close();
    }
  }
}
