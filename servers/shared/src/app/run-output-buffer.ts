import type { AppRun, AppStore } from './store.js';

/** Partial provider text is provisional until this bounded batch commits with its replay event. */
export class RunOutputBuffer {
  private text = '';
  private pending = '';
  private timer?: NodeJS.Timeout;
  private closed = false;
  constructor(
    private readonly store: AppStore,
    private readonly run: AppRun,
    private readonly limit: number,
    private readonly failed: (error: unknown) => void,
  ) {}
  get output() {
    return this.text;
  }
  append(value: string) {
    if (this.closed || !value) return;
    this.store.claims.assertWorker(this.run.id);
    if (!this.store.acceptsStreamText(this.run.id)) return;
    const remaining = this.limit - this.text.length;
    const accepted = value.slice(0, remaining);
    this.text += accepted;
    this.pending += accepted;
    if (value.length > remaining) throw Error('Response exceeded the output limit');
    if (this.pending.length >= 16384) this.flush();
    else if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        try {
          this.flush();
        } catch (error) {
          this.failed(error);
        }
      }, 300);
      this.timer.unref();
    }
  }
  pause() {
    clearTimeout(this.timer);
    this.timer = undefined;
  }
  flush(terminal = false) {
    this.pause();
    if (!this.pending || this.closed) return;
    const text = this.pending,
      output = this.text;
    this.store.db.transaction(() => {
      this.store.claims.assertWorker(this.run.id);
      const status = this.store.run(this.run.id).status;
      if (status !== 'running' && !(terminal && status === 'cancel_requested'))
        throw Error('This run is no longer accepting streamed output');
      if (this.store.chatInteractions.reactionOnly(this.run.id)) {
        this.text = '';
        return;
      }
      this.store.db.prepare('UPDATE app_runs SET output=? WHERE id=?').run(output, this.run.id);
      this.store.event('run.delta', { text }, this.run.agentId, this.run.threadId, this.run.id);
    })();
    this.pending = '';
  }
  discard() {
    this.pause();
    this.closed = true;
    this.pending = '';
  }
}
