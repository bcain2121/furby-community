import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { AppStore, AppRun } from './store.js';
import { AppError } from './errors.js';
import type { CompanionBrowser, DesktopPauseHandle } from './browser.js';
import { browserActionSchema } from './browser-contracts.js';
import { assertAllowedBrowserOrigin, parseTrustedAsciiHttpsOrigin } from './browser-worker-protocol.js';
import { canPresentChatAction, companionActionThread } from './chat-action-scope.js';
import { BROWSER_HANDOFF_VISIBLE_RUN_INPUT } from '../runtime/app-assignment-intake.js';

const lifetime = 15 * 60_000;
const TRIAL_MARKER_NAME = 'browser-trial.json';
const TRIAL_MARKER_KIND = 'furby-browser-trial-v1';

export interface BrowserHandoffTrialOptions {
  /** Explicit paired device ID authorized for this isolated trial (or bound once before first browser run/claim). */
  designatedDeviceId?: string;
  /** Optional synthetic loopback CA PEM installed into isolated NSS DBs in tests. */
  syntheticCaCertPath?: string;
  /** Optional test-only allowlist of owned local HTTPS fixture origins (`https://127.0.0.1:<port>`). */
  allowLocalFixtureOrigins?: readonly string[];
}

export type BrowserHandoffReason = 'sign_in' | 'human_step';

export const browserHandoffNextStepSchema = z.enum(['open_cart', 'open_orders']);
export type BrowserHandoffNextStep = z.infer<typeof browserHandoffNextStepSchema>;

export type BrowserHandoffStopSelector =
  | { kind: 'thread'; threadId: string; targetRunIds: readonly string[] }
  | { kind: 'task'; taskId: string }
  | { kind: 'agent'; agentId: string }
  | { kind: 'run'; runId: string };

type Row = {
  id: string;
  thread_id: string;
  chat_id: string;
  agent_id: string;
  task_id: string | null;
  source_run_id: string;
  fence: number;
  session_id: string;
  origin: string;
  device_id: string;
  claimed: number;
  viewer_id: string | null;
  reason: BrowserHandoffReason;
  created_at: string;
  expires_at: number;
  resumed_run_id: string | null;
  returned_at: string | null;
  scope_id: string | null;
  next_step: string | null;
  page_id: string | null;
};

type Task = {
  id: string;
  thread_id: string;
  executor_id: string;
  delegator_id: string;
  latest_run_id: string | null;
};

function ensurePrivateDir(dir: string) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink()) {
    throw new AppError(500, 'Browser trial state path must be a real directory');
  }
  if ((st.mode & 0o077) !== 0) {
    throw new AppError(500, 'Browser trial state directory must have private 0700 permissions');
  }
}

export function prepareBrowserTrialRoot(root: string): { trialId: string } {
  const realRoot = fs.existsSync(root) ? fs.realpathSync(root) : path.resolve(root);
  if (fs.existsSync(realRoot)) {
    const rootStat = fs.lstatSync(realRoot);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || (rootStat.mode & 0o077) !== 0) {
      throw new AppError(500, 'Browser trial root must be a private 0700 directory');
    }
  } else {
    fs.mkdirSync(realRoot, { recursive: true, mode: 0o700 });
  }
  const dataDir = path.join(realRoot, '.data');
  for (const inherited of ['browser-profile', 'browser-cache']) {
    const p = path.join(dataDir, inherited);
    try {
      fs.lstatSync(p);
      throw new AppError(
        503,
        `Browser trial refuses inherited ${inherited} state; use a clean isolated trial root`,
      );
    } catch (err) {
      if (err instanceof AppError) throw err;
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
  }
  ensurePrivateDir(dataDir);
  const markerPath = path.join(dataDir, TRIAL_MARKER_NAME);
  const dbPath = path.join(dataDir, 'furby-assistant.db');
  if (fs.existsSync(markerPath)) {
    const markerStat = fs.lstatSync(markerPath);
    if (!markerStat.isFile() || markerStat.isSymbolicLink()) {
      throw new AppError(500, 'Browser trial marker is invalid');
    }
    const parsed = z
      .object({
        kind: z.literal(TRIAL_MARKER_KIND),
        trialId: z.uuid(),
        installationId: z.uuid().optional(),
      })
      .strict()
      .parse(JSON.parse(fs.readFileSync(markerPath, 'utf8')));
    return { trialId: parsed.trialId };
  }
  if (fs.existsSync(dbPath)) {
    throw new AppError(
      503,
      'Browser trial refuses to start against a pre-existing unmarked installation database',
    );
  }
  const trialId = crypto.randomUUID().toLowerCase();
  fs.writeFileSync(
    markerPath,
    JSON.stringify({ kind: TRIAL_MARKER_KIND, trialId }, null, 2),
    { mode: 0o600 },
  );
  return { trialId };
}

export function bindBrowserTrialInstallation(
  root: string,
  installationIdOrTrialId: string,
  maybeInstallationId?: string,
) {
  const installationId = maybeInstallationId ?? installationIdOrTrialId;
  const expectedTrialId = maybeInstallationId ? installationIdOrTrialId : undefined;
  const realRoot = fs.realpathSync(root);
  const markerPath = path.join(realRoot, '.data', TRIAL_MARKER_NAME);
  const parsed = z
    .object({
      kind: z.literal(TRIAL_MARKER_KIND),
      trialId: z.uuid(),
      installationId: z.uuid().optional(),
    })
    .strict()
    .parse(JSON.parse(fs.readFileSync(markerPath, 'utf8')));
  if (expectedTrialId && parsed.trialId !== expectedTrialId) {
    throw new AppError(503, 'Browser trial marker trialId mismatch');
  }
  if (parsed.installationId && parsed.installationId !== installationId) {
    throw new AppError(503, 'Browser trial marker is bound to another installation');
  }
  if (!parsed.installationId) {
    fs.writeFileSync(
      markerPath,
      JSON.stringify({ kind: TRIAL_MARKER_KIND, trialId: expectedTrialId, installationId }, null, 2),
      { mode: 0o600 },
    );
  }
}

export function hasBrowserHandoffLedger(db: AppStore['db']): boolean {
  const row = db
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name IN ('app_browser_handoffs', 'app_browser_trial_custody') LIMIT 1",
    )
    .get();
  return Boolean(row);
}

export class BrowserHandoffs {
  private readonly moving = new Set<string>();
  private readonly pictureWindows = new Map<
    string,
    { viewer: string; origin: string; frameIds: string[] }
  >();
  private readonly pictureEpochs = new Map<string, number>();
  private readonly lastParkedViewers = new Map<string, { deviceId: string; viewerId: string }>();

  constructor(
    private readonly store: AppStore,
    private readonly browser: CompanionBrowser,
    private readonly trialId: string,
    private readonly now: () => number = Date.now,
    initialDesignatedDeviceId?: string,
    public readonly exposed: boolean = true,
    public readonly liveTrial: boolean = false,
  ) {
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS app_browser_trial_custody (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        trial_id TEXT NOT NULL,
        device_id TEXT NOT NULL REFERENCES app_devices(id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS app_browser_handoffs (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        task_id TEXT,
        source_run_id TEXT NOT NULL UNIQUE,
        fence INTEGER NOT NULL,
        session_id TEXT NOT NULL,
        origin TEXT NOT NULL,
        device_id TEXT NOT NULL,
        claimed INTEGER NOT NULL DEFAULT 0,
        viewer_id TEXT,
        reason TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        resumed_run_id TEXT,
        returned_at TEXT,
        scope_id TEXT,
        next_step TEXT,
        page_id TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS app_browser_handoffs_chat ON app_browser_handoffs(chat_id, created_at);
      CREATE TABLE IF NOT EXISTS app_browser_handoff_stops (
        id TEXT PRIMARY KEY REFERENCES app_browser_handoffs(id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS app_browser_stop_receipts (
        stop_key TEXT PRIMARY KEY,
        handoff_ids_json TEXT NOT NULL
      ) STRICT;
    `);
    const cols = store.db
      .prepare('PRAGMA table_info(app_browser_handoffs)')
      .all() as { name: string }[];
    if (!cols.some((c) => c.name === 'returned_at')) {
      store.db.exec('ALTER TABLE app_browser_handoffs ADD COLUMN returned_at TEXT');
    }
    if (!cols.some((c) => c.name === 'scope_id')) {
      store.db.exec('ALTER TABLE app_browser_handoffs ADD COLUMN scope_id TEXT');
    }
    if (!cols.some((c) => c.name === 'next_step')) {
      store.db.exec('ALTER TABLE app_browser_handoffs ADD COLUMN next_step TEXT');
    }
    if (!cols.some((c) => c.name === 'page_id')) {
      store.db.exec('ALTER TABLE app_browser_handoffs ADD COLUMN page_id TEXT');
    }
    if (initialDesignatedDeviceId !== undefined) {
      this.designateDevice(initialDesignatedDeviceId);
    }
  }

  designateDevice(rawDeviceId: string): string {
    const parsed = z.uuid().safeParse(rawDeviceId);
    if (!parsed.success) {
      throw new AppError(400, 'Supply a valid paired device ID for the browser trial');
    }
    const deviceId = parsed.data;
    const dev = this.store.device(deviceId);
    if (dev.status !== 'active' || dev.expiresAt <= this.now()) {
      throw new AppError(403, 'Designate an active, non-expired paired owner device');
    }

    return this.store.db
      .transaction(() => {
        const existing = this.store.db
          .prepare('SELECT trial_id, device_id FROM app_browser_trial_custody WHERE singleton = 1')
          .get() as { trial_id: string; device_id: string } | undefined;
        if (existing) {
          if (existing.trial_id !== this.trialId || existing.device_id !== deviceId) {
            throw new AppError(
              409,
              'Browser trial is already bound to a different paired device',
              'browser_owned_elsewhere',
            );
          }
          return existing.device_id;
        }
        const status = this.browser.status();
        const priorHandoff = this.store.db
          .prepare('SELECT 1 FROM app_browser_handoffs LIMIT 1')
          .get();
        if (status.running || status.starting || priorHandoff) {
          throw new AppError(
            409,
            'Bind the designated paired device before starting the trial browser',
          );
        }
        this.store.db
          .prepare(
            'INSERT INTO app_browser_trial_custody (singleton, trial_id, device_id) VALUES (1, ?, ?)',
          )
          .run(this.trialId, deviceId);
        return deviceId;
      })
      .immediate();
  }

  /** Verifies host isolation/grant anchor binding without restricting which active paired device acts. */
  assertDesignatedDevice(): string {
    if (!this.exposed) {
      this.browser.close();
      throw new AppError(
        409,
        'Browser handoffs are disabled on this server',
        'browser_handoffs_disabled',
      );
    }
    const custody = this.store.db
      .prepare('SELECT trial_id, device_id FROM app_browser_trial_custody WHERE singleton = 1')
      .get() as { trial_id: string; device_id: string } | undefined;
    if (!custody || custody.trial_id !== this.trialId) {
      this.browser.close();
      throw new AppError(
        403,
        'Designate one active paired device for this browser trial before opening the browser',
        'browser_device_unbound',
      );
    }
    let dev: { id: string; status: string; expiresAt: number };
    try {
      dev = this.store.device(custody.device_id);
    } catch {
      this.browser.close();
      throw new AppError(
        403,
        'The designated paired device is no longer active',
        'browser_device_revoked',
      );
    }
    if (dev.status !== 'active' || dev.expiresAt <= this.now()) {
      this.browser.close();
      throw new AppError(
        403,
        'The designated paired device lost access; browser session closed',
        'browser_device_revoked',
      );
    }
    return custody.device_id;
  }

  isActivePairedDevice(deviceId: string): boolean {
    if (!deviceId || typeof deviceId !== 'string') return false;
    try {
      const dev = this.store.device(deviceId);
      return dev.status === 'active' && dev.expiresAt > this.now();
    } catch {
      return false;
    }
  }

  assertActivePairedDevice(deviceId: string): string {
    this.assertDesignatedDevice();
    if (!this.isActivePairedDevice(deviceId)) {
      throw new AppError(401, 'Pair this device or renew its access');
    }
    return deviceId;
  }

  private bumpPictureEpoch(id: string): number {
    const next = (this.pictureEpochs.get(id) ?? 0) + 1;
    this.pictureEpochs.set(id, next);
    return next;
  }

  private clearPictures(id?: string) {
    if (id !== undefined) {
      this.pictureWindows.delete(id);
      this.bumpPictureEpoch(id);
      return;
    }
    for (const key of [...this.pictureWindows.keys()]) {
      this.bumpPictureEpoch(key);
    }
    this.pictureWindows.clear();
  }

  private get(id: string): Row {
    const row = this.store.db.prepare('SELECT * FROM app_browser_handoffs WHERE id=?').get(id) as
      | Row
      | undefined;
    if (!row) throw new AppError(404, 'Browser handoff not found');
    return row;
  }

  private forChat(chat: string, id: string): Row {
    const row = this.get(id);
    if (row.chat_id !== chat && !canPresentChatAction(this.store, chat, row.thread_id, row.agent_id)) {
      throw new AppError(404, 'Browser handoff is in another conversation');
    }
    return row;
  }

  private task(id: string | null) {
    return id
      ? (this.store.db
          .prepare(
            'SELECT id,thread_id,executor_id,delegator_id,latest_run_id FROM app_tasks WHERE id=?',
          )
          .get(id) as Task | undefined)
      : undefined;
  }

  private fence(thread: string) {
    return (
      this.store.db
        .prepare('SELECT generation FROM app_thread_fences WHERE thread_id=?')
        .get(thread) as { generation: number } | undefined
    )?.generation;
  }

  private bumpFenceInTransaction(threadId: string) {
    this.store.db
      .prepare(
        'INSERT INTO app_thread_fences VALUES (?, 1) ON CONFLICT(thread_id) DO UPDATE SET generation = generation + 1',
      )
      .run(threadId);
  }

  private isLatest(row: Row) {
    if (row.task_id) {
      const task = this.task(row.task_id);
      return (
        !!task &&
        task.thread_id === row.thread_id &&
        task.executor_id === row.agent_id &&
        task.latest_run_id === row.source_run_id
      );
    }
    const next = this.store.db
      .prepare('SELECT id FROM app_runs WHERE thread_id=? ORDER BY rowid DESC LIMIT 1')
      .get(row.thread_id) as { id: string } | undefined;
    return next?.id === row.source_run_id;
  }

  private stopped(row: Row) {
    return !!this.store.db
      .prepare('SELECT 1 FROM app_browser_handoff_stops WHERE id=?')
      .get(row.id);
  }

  private sameRun(row: Row) {
    if (this.stopped(row)) return false;
    const run = this.store.run(row.source_run_id);
    return (
      run.threadId === row.thread_id &&
      run.agentId === row.agent_id &&
      (run.taskId ?? null) === row.task_id &&
      this.fence(row.thread_id) === row.fence &&
      this.isLatest(row) &&
      this.store.agent(row.agent_id).status === 'active' &&
      !this.store.watchAnalysis.forThread(row.thread_id) &&
      !this.store.peers.isPeerThread(row.thread_id) &&
      (run.status === 'completed' || run.status === 'running')
    );
  }

  private active(chat: string, id: string, settled = true) {
    const row = this.forChat(chat, id);
    if (row.resumed_run_id || !this.sameRun(row))
      throw new AppError(409, 'The original task changed', 'browser_task_changed');
    if (row.expires_at <= this.now())
      throw new AppError(
        409,
        'This handoff expired; the task was not resumed',
        'browser_handoff_expired',
      );
    if (!this.browser.hasActiveHandoff(id, row.session_id))
      throw new AppError(
        409,
        'The task browser closed; the task was not resumed',
        'browser_session_lost',
      );
    if (settled && this.store.run(row.source_run_id).status !== 'completed')
      throw new AppError(
        409,
        'Furby is still finishing the previous step',
        'browser_finishing',
      );
    return row;
  }

  isResumedContinuationRun(runId: string): boolean {
    return Boolean(
      this.store.db
        .prepare('SELECT 1 FROM app_browser_handoffs WHERE resumed_run_id=? LIMIT 1')
        .get(runId),
    );
  }

  // Read only the exact admission. A missing worker binding is not evidence of cancellation.
  desktopAdmission(chat: string, id: string, session: string | null, page: string) {
    const row = this.forChat(chat, id);
    if (!session || row.session_id !== session || row.page_id !== page || !row.resumed_run_id)
      throw new AppError(409, 'Desktop admission changed');
    const run = this.store.run(row.resumed_run_id);
    if (run.threadId !== row.thread_id || run.agentId !== row.agent_id ||
        (run.status !== 'cancelled' && !(run.status === 'queued' && this.browser.isDesktopHeldContinuation(run.id))))
      throw new AppError(409, 'Desktop admission cannot be safely cancelled');
    return run;
  }

  isDesktopHeldContinuation(runId: string): boolean {
    return this.browser.isDesktopHeldContinuation(runId);
  }

  assertResumedRun(runId: string) {
    const row = this.store.db
      .prepare('SELECT id, session_id FROM app_browser_handoffs WHERE resumed_run_id=?')
      .get(runId) as { id: string; session_id: string } | undefined;
    if (!row) return;
    if (!this.exposed) {
      throw new AppError(
        409,
        'Browser handoff continuation cannot run while handoffs are disabled',
        'browser_session_lost',
      );
    }
    this.assertDesignatedDevice();
    if (!this.browser.hasContinuation(runId, row.session_id)) {
      throw new AppError(
        409,
        'The browser session for this continuation was lost',
        'browser_session_lost',
      );
    }
  }

  sweepInactiveHandoffs() {
    const openRows = this.store.db
      .prepare('SELECT * FROM app_browser_handoffs WHERE resumed_run_id IS NULL ORDER BY rowid ASC')
      .all() as Row[];
    for (const row of openRows) {
      assertAllowedBrowserOrigin(row.origin, this.browser.allowedLocalFixtureOrigins);
      const liveHandoff = this.sameRun(row) && row.expires_at > this.now();
      if (!liveHandoff) {
        if (this.browser.cancelHandoff(row.id)) {
          this.clearPictures(row.id);
        }
      }
    }
  }

  private assertThreadNotBlockedByHandoff(threadId: string) {
    this.sweepInactiveHandoffs();
    const threadRows = this.store.db
      .prepare(
        'SELECT * FROM app_browser_handoffs WHERE thread_id=? AND resumed_run_id IS NULL ORDER BY rowid ASC',
      )
      .all(threadId) as Row[];
    for (const row of threadRows) {
      if (this.sameRun(row) && row.expires_at > this.now()) {
        throw new AppError(
          409,
          row.claimed
            ? 'An unreturned owner browser session on this tab blocks further agent access'
            : 'The owner has browser control on this tab',
        );
      }
    }
  }

  private notify(row: Row) {
    const targets = new Set<string>([row.chat_id, row.thread_id]);
    const compChat = companionActionThread(this.store, row.agent_id);
    if (compChat) targets.add(compChat);
    for (const t of targets) {
      this.store.event('chat.updated', { cardId: row.id }, row.agent_id, t);
    }
  }

  pendingTask(taskId: string, runId: string) {
    return !!this.store.db
      .prepare(
        `SELECT 1 FROM app_browser_handoffs h
         WHERE task_id=? AND source_run_id=? AND resumed_run_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM app_browser_handoff_stops c WHERE c.id=h.id)`,
      )
      .get(taskId, runId);
  }

  stoppedTask(taskId: string, runId: string) {
    return !!this.store.db
      .prepare(
        `SELECT 1 FROM app_browser_handoffs h
         JOIN app_browser_handoff_stops c ON c.id=h.id
         WHERE h.task_id=? AND h.source_run_id=? AND h.resumed_run_id IS NULL`,
      )
      .get(taskId, runId);
  }

  replayedStopHandoffIds(stopKey: string): string[] {
    const receipt = this.store.db
      .prepare('SELECT handoff_ids_json FROM app_browser_stop_receipts WHERE stop_key=?')
      .get(stopKey) as { handoff_ids_json: string } | undefined;
    if (!receipt) return [];
    return JSON.parse(receipt.handoff_ids_json) as string[];
  }

  recordAtomicStopInTransaction(stopKey: string, selector: BrowserHandoffStopSelector): string[] {
    const existing = this.store.db
      .prepare('SELECT handoff_ids_json FROM app_browser_stop_receipts WHERE stop_key=?')
      .get(stopKey) as { handoff_ids_json: string } | undefined;
    if (existing) {
      return JSON.parse(existing.handoff_ids_json) as string[];
    }

    let candidates: Row[];
    if (selector.kind === 'task') {
      candidates = this.store.db
        .prepare(
          `SELECT * FROM app_browser_handoffs h WHERE h.task_id=?
           AND h.resumed_run_id IS NULL AND NOT EXISTS (SELECT 1 FROM app_browser_handoff_stops c WHERE c.id=h.id)`,
        )
        .all(selector.taskId) as Row[];
    } else if (selector.kind === 'agent') {
      candidates = this.store.db
        .prepare(
          `SELECT * FROM app_browser_handoffs h WHERE h.agent_id=?
           AND h.resumed_run_id IS NULL AND NOT EXISTS (SELECT 1 FROM app_browser_handoff_stops c WHERE c.id=h.id)`,
        )
        .all(selector.agentId) as Row[];
    } else if (selector.kind === 'run') {
      candidates = this.store.db
        .prepare(
          `SELECT * FROM app_browser_handoffs h WHERE h.source_run_id=?
           AND h.resumed_run_id IS NULL AND NOT EXISTS (SELECT 1 FROM app_browser_handoff_stops c WHERE c.id=h.id)`,
        )
        .all(selector.runId) as Row[];
    } else if (selector.targetRunIds.length > 0) {
      const placeholders = selector.targetRunIds.map(() => '?').join(',');
      candidates = this.store.db
        .prepare(
          `SELECT * FROM app_browser_handoffs h
           WHERE h.thread_id=? AND h.source_run_id IN (${placeholders})
           AND h.resumed_run_id IS NULL AND NOT EXISTS (SELECT 1 FROM app_browser_handoff_stops c WHERE c.id=h.id)`,
        )
        .all(selector.threadId, ...selector.targetRunIds) as Row[];
    } else {
      // Stop with no active target: never sweep sibling jobs by agent or chat identity.
      // Select only an unambiguous exact source job on this thread (or single task originated from this thread), or decline.
      const openRows = this.store.db
        .prepare(
          `SELECT * FROM app_browser_handoffs h
           WHERE h.resumed_run_id IS NULL AND NOT EXISTS (SELECT 1 FROM app_browser_handoff_stops c WHERE c.id=h.id)`,
        )
        .all() as Row[];
      const now = this.now();
      const liveRows = openRows.filter((row) => this.sameRun(row) && row.expires_at > now);
      const exactThreadMatches = liveRows.filter((row) => row.thread_id === selector.threadId);
      const originatedTaskMatches = liveRows.filter((row) => {
        if (row.thread_id === selector.threadId || !row.task_id) return false;
        const t = this.store.db
          .prepare('SELECT source_thread_id FROM app_tasks WHERE id=?')
          .get(row.task_id) as { source_thread_id: string } | undefined;
        return t?.source_thread_id === selector.threadId;
      });
      const matchingJobs = [...exactThreadMatches, ...originatedTaskMatches];
      if (matchingJobs.length > 1) {
        throw new AppError(
          409,
          'Multiple browser handoffs are active; stop the specific task or run instead',
          'browser_stop_ambiguous',
        );
      }
      candidates = matchingJobs;
    }

    const stoppedIds: string[] = [];
    const fencedThreads = new Set<string>();
    for (const row of candidates) {
      this.store.db
        .prepare('INSERT OR IGNORE INTO app_browser_handoff_stops (id) VALUES (?)')
        .run(row.id);
      this.store.db
        .prepare('UPDATE app_browser_handoffs SET viewer_id=NULL WHERE id=?')
        .run(row.id);
      if (!fencedThreads.has(row.thread_id)) {
        fencedThreads.add(row.thread_id);
        this.bumpFenceInTransaction(row.thread_id);
      }
      this.notify(row);
      stoppedIds.push(row.id);
    }

    this.store.db
      .prepare('INSERT INTO app_browser_stop_receipts (stop_key, handoff_ids_json) VALUES (?, ?)')
      .run(stopKey, JSON.stringify(stoppedIds));
    return stoppedIds;
  }

  finalizeStoppedHandoffs(handoffIds: readonly string[]) {
    for (const id of handoffIds) {
      this.lastParkedViewers.delete(id);
      if (this.browser.cancelHandoff(id)) {
        this.clearPictures(id);
      }
    }
  }

  cancelTask(taskId: string) {
    const task = this.task(taskId);
    const ids = this.store.db
      .transaction(() =>
        this.recordAtomicStopInTransaction(`task-stop:${taskId}:${crypto.randomUUID()}`, {
          kind: 'task',
          taskId,
        }),
      )
      .immediate();
    this.finalizeStoppedHandoffs(ids);
    if (task) {
      this.browser.closeThreadTab(task.thread_id);
    }
  }

  releaseInactiveHandoff(id: string) {
    let row: Row;
    try {
      row = this.get(id);
    } catch {
      this.browser.cancelHandoff(id);
      this.clearPictures(id);
      return;
    }
    if (row.resumed_run_id !== null || !this.sameRun(row) || row.expires_at <= this.now()) {
      if (this.browser.cancelHandoff(row.id)) {
        this.clearPictures(row.id);
      }
    }
  }

  view(chat: string, id: string, device: string) {
    const row = this.forChat(chat, id);
    let hostReady = false;
    try {
      this.assertDesignatedDevice();
      hostReady = true;
    } catch {
      hostReady = false;
    }

    const liveHeldByAnotherPairedDevice =
      !row.resumed_run_id &&
      this.sameRun(row) &&
      row.expires_at > this.now() &&
      this.browser.hasActiveHandoff(id, row.session_id) &&
      row.viewer_id !== null &&
      row.device_id !== '' &&
      row.device_id !== device &&
      this.isActivePairedDevice(row.device_id);

    if (!hostReady || !this.isActivePairedDevice(device) || liveHeldByAnotherPairedDevice) {
      return {
        id,
        threadId: row.thread_id,
        chatId: row.chat_id,
        taskId: row.task_id,
        agentId: row.agent_id,
        host: '',
        reason: row.reason,
        state: 'elsewhere',
        createdAt: row.created_at,
      };
    }

    const state = row.resumed_run_id
      ? 'resumed'
      : !this.sameRun(row)
        ? 'ended'
        : row.expires_at <= this.now()
          ? 'expired'
          : !this.browser.hasActiveHandoff(id, row.session_id)
            ? 'browser_lost'
            : this.store.run(row.source_run_id).status !== 'completed'
              ? 'finishing'
              : row.viewer_id
                ? 'controlling'
                : row.claimed
                  ? 'paused'
                  : 'waiting';
    const nextStep =
      row.reason === 'human_step' &&
      (row.next_step === 'open_cart' || row.next_step === 'open_orders')
        ? row.next_step
        : undefined;
    return {
      id,
      threadId: row.thread_id,
      chatId: row.chat_id,
      taskId: row.task_id,
      agentId: row.agent_id,
      host: new URL(row.origin).hostname,
      reason: row.reason,
      ...(nextStep ? { nextStep } : {}),
      ...(row.page_id ? { pageId: row.page_id } : {}),
      state,
      createdAt: row.created_at,
      ...(state === 'resumed' && row.returned_at ? { returnedAt: row.returned_at } : {}),
    };
  }

  list(chat: string, device: string) {
    this.store.thread(chat);
    const rows = this.store.db
      .prepare('SELECT id, chat_id, thread_id, agent_id FROM app_browser_handoffs ORDER BY created_at DESC LIMIT 40')
      .all() as Pick<Row, 'id' | 'chat_id' | 'thread_id' | 'agent_id'>[];
    return rows
      .filter((r) => r.chat_id === chat || canPresentChatAction(this.store, chat, r.thread_id, r.agent_id))
      .slice(0, 20)
      .map((row) => this.view(chat, row.id, device));
  }

  async request(run: AppRun, reason: BrowserHandoffReason, nextStep?: BrowserHandoffNextStep) {
    if (reason !== 'sign_in' && reason !== 'human_step') {
      throw new AppError(400, 'Unsupported browser handoff reason');
    }
    let normalizedNextStep: BrowserHandoffNextStep | null = null;
    if (nextStep !== undefined) {
      const parsedNextStep = browserHandoffNextStepSchema.safeParse(nextStep);
      if (!parsedNextStep.success) {
        throw new AppError(400, 'Unsupported browser handoff nextStep');
      }
      if (reason !== 'human_step') {
        throw new AppError(400, 'Browser handoff nextStep is only allowed for human_step');
      }
      normalizedNextStep = parsedNextStep.data;
    }
    this.assertDesignatedDevice();
    const agent = this.store.agent(run.agentId),
      thread = this.store.thread(run.threadId);
    const task = this.task(run.taskId ?? null);
    const runFence = this.fence(run.threadId);
    if (
      !this.browser.mayUseForRun(run) ||
      (agent.role !== 'companion' && agent.role !== 'minion') ||
      agent.status !== 'active' ||
      runFence === undefined ||
      !(
        (thread.kind === 'main' && run.origin === 'owner') ||
        (thread.kind === 'task' && run.origin === 'task' && task?.executor_id === agent.id)
      ) ||
      !this.store.claims.row(run.id)
    )
      throw new AppError(403, 'This task cannot request browser control');

    const validate = () => {
      this.assertDesignatedDevice();
      this.store.claims.assertWorker(run.id);
      if (this.fence(run.threadId) !== runFence || this.store.run(run.id).status !== 'running')
        throw new AppError(409, 'The requesting browser task ended');
    };
    validate();
    const existing = this.store.db
      .prepare('SELECT id, reason, next_step FROM app_browser_handoffs WHERE source_run_id=?')
      .get(run.id) as
      | { id: string; reason: BrowserHandoffReason; next_step: string | null }
      | undefined;
    if (existing) {
      if (existing.reason !== reason || (existing.next_step ?? null) !== normalizedNextStep) {
        throw new AppError(409, 'A browser handoff card is already waiting for this step');
      }
      return existing.id;
    }

    this.assertThreadNotBlockedByHandoff(run.threadId);
    this.browser.assertDesktopAutomationAllowed();

    const id = crypto.randomUUID();
    await this.browser.pinForHandoff(
      run,
      id,
      undefined,
      undefined,
      (session, pageId, rawOrigin) => {
        const origin = assertAllowedBrowserOrigin(
          rawOrigin,
          this.browser.allowedLocalFixtureOrigins,
        );
        this.store.db
          .transaction(() => {
            validate();
            this.assertThreadNotBlockedByHandoff(run.threadId);
            const now = this.now();
            this.store.db
              .prepare(
                `INSERT INTO app_browser_handoffs (
                   id, thread_id, chat_id, agent_id, task_id, source_run_id,
                   fence, session_id, origin, device_id, claimed, reason, created_at, expires_at, scope_id, next_step, page_id
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
              )
              .run(
                id,
                run.threadId,
                agent.mainThreadId,
                agent.id,
                run.taskId ?? null,
                run.id,
                runFence,
                session,
                origin,
                '',
                reason,
                new Date(now).toISOString(),
                now + lifetime,
                pageId,
                normalizedNextStep,
                pageId,
              );
            this.notify(this.get(id));
          })
          .immediate();
      },
    );
    return id;
  }

  async claim(chat: string, id: string, device: string, authorize: () => void = () => {}) {
    authorize();
    this.assertActivePairedDevice(device);
    const row = this.active(chat, id);
    if (this.moving.has(id)) throw new AppError(409, 'A control change is finishing');
    if (
      row.viewer_id !== null &&
      row.device_id !== '' &&
      row.device_id !== device &&
      this.isActivePairedDevice(row.device_id)
    ) {
      throw new AppError(
        403,
        'Another paired device is currently controlling this browser tab',
        'browser_owned_elsewhere',
      );
    }

    this.browser.assertDesktopAutomationAllowed();

    const viewerId = crypto.randomUUID();
    this.moving.add(id);
    this.clearPictures(id);
    let leaseAcked = false;

    try {
      await this.browser.claimHandoff(id, row.session_id, device, viewerId, () => {
        authorize();
        this.assertActivePairedDevice(device);
        const cur = this.active(chat, id);
        if (
          cur.session_id !== row.session_id ||
          (cur.viewer_id !== null &&
            cur.device_id !== '' &&
            cur.device_id !== device &&
            this.isActivePairedDevice(cur.device_id))
        ) {
          throw new AppError(409, 'The browser handoff changed');
        }
      });
      leaseAcked = true;

      return this.store.db
        .transaction(() => {
          authorize();
          this.assertActivePairedDevice(device);
          const cur = this.active(chat, id);
          if (
            cur.session_id !== row.session_id ||
            (cur.viewer_id !== null &&
              cur.device_id !== '' &&
              cur.device_id !== device &&
              this.isActivePairedDevice(cur.device_id))
          ) {
            throw new AppError(409, 'The browser handoff changed');
          }
          this.lastParkedViewers.delete(id);
          this.store.db
            .prepare('UPDATE app_browser_handoffs SET claimed=1, device_id=?, viewer_id=? WHERE id=?')
            .run(device, viewerId, id);
          this.clearPictures(id);
          this.notify(this.get(id));
          return { viewerId };
        })
        .immediate();
    } catch (err) {
      this.clearPictures(id);
      if (leaseAcked && this.browser.hasActiveHandoff(id, row.session_id)) {
        // Ensure any worker-acked lease that failed post-commit DB checks closes only this tab
        try {
          const cur = this.get(id);
          if (cur.viewer_id !== viewerId) {
            this.browser.cancelHandoff(id);
          }
        } catch {
          this.browser.cancelHandoff(id);
        }
      }
      throw err;
    } finally {
      this.moving.delete(id);
    }
  }

  async park(chat: string, id: string, device: string, viewer: string, authorize: () => void) {
    authorize();
    this.assertActivePairedDevice(device);
    const row = this.forChat(chat, id);
    if (this.moving.has(id)) throw new AppError(409, 'A control change is finishing');
    if (row.viewer_id === null) {
      const lastParked = this.lastParkedViewers.get(id);
      if (!lastParked || lastParked.deviceId !== device || lastParked.viewerId !== viewer) {
        throw new AppError(409, 'This viewer is not current');
      }
      const activeRow = this.active(chat, id, false);
      this.browser.assertDesktopAutomationAllowed();
      this.browser.assertParkedHandoff(id, activeRow.session_id, device);
      this.clearPictures(id);
      return this.view(chat, id, device);
    }
    if (row.device_id !== device) {
      throw new AppError(
        403,
        'Another paired device is currently controlling this browser tab',
        'browser_owned_elsewhere',
      );
    }
    if (row.viewer_id !== viewer) throw new AppError(409, 'This viewer is not current');

    const activeRow = this.active(chat, id, false);
    this.browser.assertDesktopAutomationAllowed();
    this.moving.add(id);
    this.clearPictures(id);

    try {
      await this.browser.parkHandoff(id, activeRow.session_id, device, viewer, () => {
        authorize();
        this.assertActivePairedDevice(device);
        const cur = this.active(chat, id, false);
        if (
          cur.session_id !== activeRow.session_id ||
          cur.viewer_id !== viewer ||
          cur.device_id !== device
        ) {
          throw new AppError(409, 'This viewer is not current');
        }
      });

      return this.store.db
        .transaction(() => {
          authorize();
          this.assertActivePairedDevice(device);
          const cur = this.active(chat, id, false);
          if (
            cur.session_id !== activeRow.session_id ||
            cur.viewer_id !== viewer ||
            cur.device_id !== device
          ) {
            throw new AppError(409, 'This viewer is not current');
          }
          this.browser.assertParkedHandoff(id, activeRow.session_id, device);
          this.store.db
            .prepare('UPDATE app_browser_handoffs SET viewer_id=NULL WHERE id=? AND viewer_id=?')
            .run(id, viewer);
          this.lastParkedViewers.set(id, { deviceId: device, viewerId: viewer });
          this.clearPictures(id);
          const updated = this.get(id);
          this.notify(updated);
          return this.view(chat, id, device);
        })
        .immediate();
    } catch (err) {
      this.clearPictures(id);
      if (err instanceof AppError && [401, 403, 404, 409, 503].includes(err.status)) {
        throw err;
      }
      const cleanExit = await this.browser.teardownUnconfirmedHandoffSession(activeRow.session_id);
      if (!cleanExit) {
        throw new AppError(
          503,
          'Camoufox did not confirm leaving owner control or a clean shutdown; browser session was terminated.',
          'browser_shutdown_unconfirmed',
        );
      }
      throw new AppError(
        409,
        'The browser closed before confirming return to chat; start a new browser step',
        'browser_lost',
      );
    } finally {
      this.moving.delete(id);
    }
  }

  private viewer(chat: string, id: string, device: string, viewer: string) {
    this.assertActivePairedDevice(device);
    const row = this.active(chat, id);
    if (this.moving.has(id)) throw new AppError(409, 'A control change is finishing');
    if (!row.claimed || !row.viewer_id) {
      throw new AppError(409, 'Reopen the browser from the chat card to continue');
    }
    if (row.device_id !== device) {
      throw new AppError(
        403,
        'Another paired device is currently controlling this browser tab',
        'browser_owned_elsewhere',
      );
    }
    if (row.viewer_id !== viewer) {
      throw new AppError(409, 'Reopen the browser from the chat card to continue');
    }
    return row;
  }

  get liveViewportTrial() {
    return this.liveTrial && this.browser.hasFixtureViewport;
  }

  /** Transport changes fence every old offer, including captures still in flight. */
  resetLivePictures(id: string, viewer: string) {
    const current = this.pictureWindows.get(id);
    if (!current || current.viewer === viewer) this.clearPictures(id);
  }

  assertLiveViewer(chat: string, id: string, device: string, viewer: string) {
    if (!this.liveTrial) throw new AppError(404, 'Live viewer unavailable');
    this.viewer(chat, id, device, viewer);
  }

  async frame(
    chat: string,
    id: string,
    device: string,
    viewer: string,
    authorize: () => void,
  ): Promise<{ bytes: Buffer; frameId: string; origin: string }> {
    const row = this.viewer(chat, id, device, viewer);
    this.browser.assertDesktopAutomationAllowed();
    const startEpoch = this.pictureEpochs.get(id) ?? 0;
    const check = () => {
      authorize();
      this.viewer(chat, id, device, viewer);
    };
    const result = await this.browser.handoffAction(
      id,
      row.session_id,
      { operation: 'frame' },
      check,
      undefined,
      undefined,
      viewer,
    );
    check();
    if (!result.jpeg || !result.frameId || !result.origin) {
      this.clearPictures(id);
      throw new AppError(503, 'No HTTPS browser frame is ready');
    }
    let trustedOrigin: string;
    try {
      trustedOrigin = assertAllowedBrowserOrigin(
        result.origin,
        this.browser.allowedLocalFixtureOrigins,
      );
    } catch {
      throw new AppError(503, 'Browser page does not have a verified HTTPS origin');
    }
    const bytes = Buffer.from(result.jpeg, 'base64');
    if (bytes.length === 0 || bytes.length > 524288) {
      throw new AppError(503, 'Browser frame exceeds the viewer limit');
    }
    if ((this.pictureEpochs.get(id) ?? 0) !== startEpoch) {
      throw new AppError(
        409,
        'The browser picture changed; refresh it first.',
        'browser_frame_changed',
      );
    }
    const priorWindow = this.pictureWindows.get(id);
    if (priorWindow?.viewer === viewer && priorWindow.origin === trustedOrigin) {
      this.pictureWindows.set(id, {
        viewer,
        origin: trustedOrigin,
        frameIds: [...priorWindow.frameIds, result.frameId].slice(-8),
      });
    } else {
      this.pictureWindows.set(id, {
        viewer,
        origin: trustedOrigin,
        frameIds: [result.frameId],
      });
    }
    return { bytes, frameId: result.frameId, origin: trustedOrigin };
  }

  // A paired viewer echoes an origin, not a navigation URL. Reject noncanonical
  // input before consuming a picture or sending anything to the worker.
  private viewerOrigin(raw: string): string {
    try {
      return assertAllowedBrowserOrigin(
        parseTrustedAsciiHttpsOrigin(raw),
        this.browser.allowedLocalFixtureOrigins,
      );
    } catch {
      throw new AppError(400, 'Supply a canonical ASCII HTTPS origin');
    }
  }

  async input(
    chat: string,
    id: string,
    device: string,
    viewer: string,
    raw: unknown,
    authorize: () => void,
    frameId: string,
    rawOrigin: string,
    fixtureViewport = false,
  ) {
    const row = this.viewer(chat, id, device, viewer);
    this.browser.assertDesktopAutomationAllowed();
    const action = browserActionSchema.parse(raw);
    if (fixtureViewport && (!this.liveViewportTrial || action.operation !== 'scroll' ||
        !this.browser.allowedLocalFixtureOrigins.has(rawOrigin))) throw new AppError(403, 'Not a fixture viewport');
    if (
      action.operation === 'inspect' ||
      action.operation === 'navigate' ||
      action.operation === 'frame'
    ) {
      throw new AppError(400, 'Use the current browser picture');
    }
    const trustedOrigin = this.viewerOrigin(rawOrigin);
    const win = this.pictureWindows.get(id);
    if (
      !win ||
      win.viewer !== viewer ||
      win.origin !== trustedOrigin ||
      !win.frameIds.includes(frameId)
    ) {
      this.clearPictures(id);
      throw new AppError(409, 'Wait for the current browser picture', 'browser_frame_changed');
    }
    this.clearPictures(id);
    const check = () => {
      authorize();
      this.viewer(chat, id, device, viewer);
    };
    const result = await this.browser.handoffAction(
      id,
      row.session_id,
      action,
      check,
      frameId,
      trustedOrigin,
      viewer,
      fixtureViewport,
    );
    check();
    return result;
  }

  async check(
    chat: string,
    id: string,
    device: string,
    viewer: string,
    authorize: () => void,
    frameId: string,
    rawOrigin: string,
  ): Promise<{ valid: boolean }> {
    authorize();
    const row = this.viewer(chat, id, device, viewer);
    this.browser.assertDesktopAutomationAllowed();
    const trustedOrigin = this.viewerOrigin(rawOrigin);
    const startEpoch = this.pictureEpochs.get(id) ?? 0;
    const inServerWindow = () => {
      const win = this.pictureWindows.get(id);
      return Boolean(
        win &&
          win.viewer === viewer &&
          win.origin === trustedOrigin &&
          win.frameIds.includes(frameId),
      );
    };
    const verifyCustody = () => {
      authorize();
      this.viewer(chat, id, device, viewer);
    };
    if (!inServerWindow()) {
      verifyCustody();
      return { valid: false };
    }
    const workerResult = await this.browser.handoffCheckFrame(
      id,
      row.session_id,
      frameId,
      trustedOrigin,
      verifyCustody,
      viewer,
    );
    verifyCustody();
    if ((this.pictureEpochs.get(id) ?? 0) !== startEpoch || !inServerWindow()) {
      return { valid: false };
    }
    return { valid: workerResult.valid };
  }

  async resume(
    chat: string,
    id: string,
    device: string,
    authorize: () => void,
    desktop?: DesktopPauseHandle,
    releaseDesktopAfterCommit = false,
  ) {
    if (releaseDesktopAfterCommit && desktop === undefined) {
      throw new AppError(400, 'Desktop pause release requires a desktop pause handle');
    }
    authorize();
    this.assertActivePairedDevice(device);
    const saved = this.forChat(chat, id);
    if (desktop !== undefined) {
      this.browser.assertDesktopParkedReturn(desktop, saved.session_id);
    } else {
      this.browser.assertDesktopAutomationAllowed();
    }
    if (saved.resumed_run_id) {
      if (releaseDesktopAfterCommit) {
        throw new AppError(409, 'Browser handoff was already resumed');
      }
      return { runId: saved.resumed_run_id, created: false };
    }
    if (!saved.claimed) throw new AppError(409, 'Take control of the browser before resuming');
    if (this.moving.has(id)) throw new AppError(409, 'A control change is finishing');
    const row = this.active(chat, id);
    if (row.viewer_id) throw new AppError(409, 'Return to chat before resuming');
    if (desktop !== undefined) {
      this.browser.assertDesktopParkedReturn(desktop, row.session_id);
    } else {
      this.browser.assertDesktopAutomationAllowed();
    }
    this.moving.add(id);
    try {
      return await this.browser.returnHandoff(
        id,
        row.session_id,
        row.origin,
        () => {
          authorize();
          this.assertActivePairedDevice(device);
          this.active(chat, id);
        },
        (returnedOrigin, bindContinuation) =>
          this.store.db
            .transaction(() => {
              if (desktop !== undefined) {
                this.browser.assertDesktopParkedReturn(desktop, row.session_id);
              } else {
                this.browser.assertDesktopAutomationAllowed();
              }
              authorize();
              this.assertActivePairedDevice(device);
              const currentSaved = this.forChat(chat, id);
              if (currentSaved.resumed_run_id) {
                if (releaseDesktopAfterCommit) {
                  throw new AppError(409, 'Browser handoff was already resumed');
                }
                return { runId: currentSaved.resumed_run_id, created: false };
              }
              const ready = this.active(chat, id);
              if (!ready.claimed || ready.viewer_id) {
                throw new AppError(409, 'Browser ownership changed');
              }
              this.lastParkedViewers.delete(id);
              const task = this.task(row.task_id);
              const admitted = this.store.admit(
                row.thread_id,
                BROWSER_HANDOFF_VISIBLE_RUN_INPUT,
                `browser-handoff:${id}`,
                task
                  ? {
                      origin: 'task',
                      taskId: task.id,
                      senderAgentId: task.delegator_id,
                      taskContinuationSource: row.source_run_id,
                      internalBrowserHandoffId: id,
                    }
                  : {
                      internalBrowserHandoffId: id,
                    },
              );
              const returnedAt = new Date(this.now()).toISOString();
              this.store.db
                .prepare(
                  'UPDATE app_browser_handoffs SET resumed_run_id=?, origin=?, returned_at=COALESCE(returned_at, ?) WHERE id=?',
                )
                .run(admitted.run.id, returnedOrigin, returnedAt, id);
              bindContinuation(admitted.run.id);
              this.notify(this.get(id));
              if (releaseDesktopAfterCommit) {
                if (desktop === undefined) {
                  throw new AppError(400, 'Desktop pause release requires a desktop pause handle');
                }
                const outcome: unknown = authorize();
                if (outcome !== undefined) {
                  if (outcome instanceof Promise) void outcome.catch(() => {});
                  throw new AppError(403, 'Desktop authorization was not confirmed synchronously');
                }
                this.assertActivePairedDevice(device);
                this.browser.assertDesktopParkedReturn(desktop, row.session_id);
                const nowMs = this.now();
                if (!Number.isFinite(nowMs) || !(nowMs < ready.expires_at)) {
                  throw new AppError(
                    409,
                    'This handoff expired; the task was not resumed',
                    'browser_handoff_expired',
                  );
                }
              }
              return { runId: admitted.run.id, created: admitted.created };
            })
            .immediate(),
        desktop,
        releaseDesktopAfterCommit
          ? () => {
              authorize();
              this.assertActivePairedDevice(device);
            }
          : undefined,
      );
    } catch (error) {
      this.releaseInactiveHandoff(id);
      throw error;
    } finally {
      this.moving.delete(id);
    }
  }
}
