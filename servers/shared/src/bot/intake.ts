import type Database from 'better-sqlite3';

/** Transport intake returns after durable acceptance, not after model execution. */
export class TelegramIntake {
  private active = new Set<Promise<void>>();
  private stopping = false;
  constructor(
    private readonly databaseFactory: () => Database.Database,
    private readonly limit = 32,
  ) {}

  get pending() {
    return this.active.size;
  }

  accept(
    updateId: number,
    chatId: number,
    run: () => Promise<void>,
    onError: (error: unknown) => Promise<void>,
  ) {
    if (this.stopping || this.active.size >= this.limit) return 'busy' as const;
    const db = this.databaseFactory();
    try {
      const inserted = db
        .prepare(
          `INSERT OR IGNORE INTO telegram_intake(update_id, chat_id, status, accepted_at)
        VALUES (?, ?, 'running', ?)`,
        )
        .run(updateId, chatId, new Date().toISOString());
      if (!inserted.changes) return 'duplicate' as const;
    } finally {
      db.close();
    }
    const finish = (status: string) => {
      const db = this.databaseFactory();
      try {
        db.prepare(
          'UPDATE telegram_intake SET status = ?, finished_at = ? WHERE update_id = ?',
        ).run(status, new Date().toISOString(), updateId);
      } finally {
        db.close();
      }
    };
    const operation = Promise.resolve()
      .then(run)
      .then(
        () => finish('handled'),
        async (error) => {
          finish('failed');
          await onError(error);
        },
      )
      .catch((error) =>
        console.error('[intake] completion failed', error instanceof Error ? error.name : 'Error'),
      )
      .finally(() => this.active.delete(operation));
    this.active.add(operation);
    return 'accepted' as const;
  }

  stop() {
    this.stopping = true;
  }
  async waitForIdle() {
    await Promise.allSettled([...this.active]);
  }
}
