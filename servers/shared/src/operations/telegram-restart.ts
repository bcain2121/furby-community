import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { enqueueOutbound, textParts } from '../bot/outbox.js';

const sourceId = (id: number) => `telegram-restart:${id}`;
export function restartWorkActive(db: Database.Database) {
  return [
    'telegram_intake',
    'research_jobs',
    'fieldy_jobs',
    'scheduled_task_runs',
    'outbound_deliveries',
  ].some(
    (table) =>
      !!db
        .prepare(
          `SELECT 1 FROM ${table} WHERE status IN ('running','claimed','sending','cancel_requested') LIMIT 1`,
        )
        .get(),
  );
}

/** PM2 restarts the existing supervised application after its normal graceful shutdown. */
export class TelegramRestart {
  private pending = false;
  private readonly file: string;
  constructor(
    private readonly options: {
      root: string;
      owner: number;
      database: () => Database.Database;
      managed: () => boolean;
      busy: () => boolean;
      restart: () => void;
    },
  ) {
    this.file = path.join(options.root, '.data', 'restart-request.json');
  }

  async request(
    userId: number,
    chatId: number,
    updateId: number,
    acknowledge: () => Promise<unknown>,
  ) {
    if (userId !== this.options.owner || chatId !== userId)
      throw Error('Restart is owner-only in private chat.');
    if (!Number.isSafeInteger(updateId) || updateId < 0) throw Error('Invalid restart request.');
    if (!this.options.managed())
      throw Error(
        'Restart is unavailable: this process is not supervised by PM2 with autorestart enabled.',
      );
    if (this.pending || fs.existsSync(this.file)) throw Error('A restart is already pending.');
    const check = () => {
      const db = this.options.database();
      try {
        if (
          db
            .prepare(
              "SELECT 1 FROM outbound_deliveries WHERE source='system' AND source_id=? LIMIT 1",
            )
            .get(sourceId(updateId))
        )
          throw Error('That restart request was already handled.');
        if (this.options.busy() || restartWorkActive(db))
          throw Error(
            'Work is active. Wait for background work to finish, or use /stop for the current chat, then retry !restart.',
          );
      } finally {
        db.close();
      }
    };
    check();
    this.pending = true;
    let created = false;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const fd = fs.openSync(this.file, 'wx', 0o600);
      created = true;
      try {
        fs.writeFileSync(fd, JSON.stringify({ owner: userId, updateId }));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      await acknowledge();
      check(); // Background work may have started while Telegram acknowledged the command.
      this.options.restart();
    } catch (error) {
      if (created) fs.unlinkSync(this.file);
      this.pending = false;
      throw error;
    }
  }

  /** Queue only once polling has started; retain the marker if queueing fails. */
  announceStartup() {
    if (!fs.existsSync(this.file)) return;
    const stat = fs.lstatSync(this.file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024)
      throw Error('Invalid restart marker.');
    const marker = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    if (
      marker.owner !== this.options.owner ||
      !Number.isSafeInteger(marker.updateId) ||
      marker.updateId < 0
    )
      throw Error('Invalid restart marker.');
    const db = this.options.database();
    try {
      enqueueOutbound(db, {
        source: 'system',
        sourceId: sourceId(marker.updateId),
        stage: 'online',
        chatId: this.options.owner,
        parts: textParts(
          'Furby is back online. Configuration was reloaded; conversations and preferences are retained. Use !mcp status to check your servers. Any pending phone OAuth login must be started again.',
        ),
      });
    } finally {
      db.close();
    }
    fs.unlinkSync(this.file);
  }
}
