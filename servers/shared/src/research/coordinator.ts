import type Database from 'better-sqlite3';
import { config } from '../config/env.js';
import { appUserIdForTelegram, ensureTelegramUser } from '../db/database.js';
import type { ResearchDispatcher, ResearchEnqueueRequest } from '../runtime/research-tools.js';
import type { PreferenceStore } from '../storage/preferences.js';
import { listResearchJobs } from './jobs.js';
import type { ResearchJobService } from './service.js';

export class TelegramResearchCoordinator implements ResearchDispatcher {
  constructor(
    private readonly service: ResearchJobService,
    private readonly preferences: PreferenceStore,
    private readonly databaseFactory: () => Database.Database,
  ) {}

  enqueueResearch(input: ResearchEnqueueRequest) {
    const toolMode = this.preferences.getToolMode(input.telegramUserId) ?? config.toolMode;
    if (toolMode !== 'coding') {
      throw new Error('Deep Research is unavailable in safe mode. Switch to coding mode first.');
    }
    const db = this.databaseFactory();
    let userId: string;
    try {
      userId = ensureTelegramUser(db, input.telegramUserId);
    } finally {
      db.close();
    }
    return this.service.enqueue({
      userId,
      telegramChatId: input.telegramUserId,
      query: input.query,
      depth: input.depth,
      requestedModel: this.preferences.getModel(input.telegramUserId) ?? config.defaultModel,
      requestedToolMode: toolMode,
      maxAttempts: 2,
      metadata: {
        maxTasks: input.maxTasks,
        maxPasses: input.maxPasses,
      },
    });
  }

  listResearch(telegramUserId: number, limit = 20) {
    const db = this.databaseFactory();
    try {
      return listResearchJobs(db, appUserIdForTelegram(telegramUserId), limit);
    } finally {
      db.close();
    }
  }

  cancelResearch(telegramUserId: number, idPrefix: string) {
    const matches = this.listResearch(telegramUserId, 100).filter(
      (job) => job.id === idPrefix || job.id.startsWith(idPrefix),
    );
    if (matches.length > 1) throw new Error(`Research job prefix ${idPrefix} is ambiguous.`);
    if (matches.length === 0) return undefined;
    return this.service.cancel(matches[0].id, appUserIdForTelegram(telegramUserId));
  }
}
