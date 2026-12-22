import { workerModule, workerNodeArgs } from '../runtime/worker-module.js';
import crypto from 'node:crypto';
import {
  exactMatch,
  matchesSent,
  projectReceipt,
  providerId,
  savedHeaders,
} from './sent-evidence.js';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fork, type ChildProcess } from 'node:child_process';
import { z } from 'zod';
import type { AppRun, AppStore } from './store.js';
import { stableOperationId } from './access.js';
import { AppError } from './errors.js';
import { GmailDrafts } from './gmail-drafts.js';
import { googleCliAccountRevision } from '../integrations/google-cli.js';
import {
  GMAIL_ACTION_LIMITS,
  type gmailRevisionRequestSchema,
  type gmailActionRequestSchema,
} from './gmail-draft-contracts.js';
import {
  gmailOriginalHeadersHash,
  gmailReviewedHeadersHash,
  type GmailContent,
  type GmailPacket,
} from './gmail-message.js';
import { messageDraftReceiptInputSchema } from './message-draft-contracts.js';

const dispatchKey = (id: string) => stableOperationId('message-agent-dispatch:' + id);
const now = () => new Date().toISOString();
const hash = (value: unknown) =>
  crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const receiptSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('accepted'),
    messageId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
    threadId: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,128}$/)
      .nullable(),
    providerHeaders: z
      .object({ messageId: z.string().max(512), date: z.string().max(128) })
      .strict()
      .optional(),
  }),
  z.object({
    status: z.enum(['failed', 'uncertain']),
    reason: z.enum([
      'provider-rejected',
      'provider-outcome-unknown',
      'message-not-observed',
      'message-mismatch',
      'multiple-matches',
      'verification-window-exceeded',
    ]),
    providerStatus: z.number().int().min(100).max(599).optional(),
  }),
]);
type Packet = Omit<GmailPacket, 'raw'>;
interface Review {
  id: string;
  draft_id: string;
  revision: number;
  device_id: string;
  owner_id: string;
  account_revision: string;
  packet_json: string;
  expires_at: number;
  request_key: string;
  payload_hash: string;
  created_at: string;
}
interface Action {
  id: string;
  draft_id: string;
  review_id: string;
  revision: number;
  device_id: string;
  status: string;
  account: string;
  account_revision: string;
  packet_json: string;
  message_id: string | null;
  thread_id: string | null;
  reason: string | null;
  confirmed_at: string | null;
  checked_at: string | null;
  check_reason: string | null;
  request_key: string;
  payload_hash: string;
  created_at: string;
  updated_at: string;
}
interface Check {
  id: string;
  action_id: string;
  device_id: string;
  status: string;
  reason: string | null;
  provider_headers_json: string | null;
  request_key: string;
  payload_hash: string;
  created_at: string;
  updated_at: string;
}
interface Live {
  child: ChildProcess;
  exited: Promise<void>;
  kind: 'send' | 'check';
  actionId: string;
  deviceId: string;
  account: string;
  accountRevision: string;
  ready: boolean;
  timer: NodeJS.Timeout;
  deadline: NodeJS.Timeout;
}
/** Private operator/test configuration. None of these endpoints or paths are request fields. */
export interface GmailComposioRuntime {
  connectedAccount(account: string): string | null;
  refresh(signal?: AbortSignal): Promise<void>;
  send(
    connectedAccountId: string,
    content: GmailContent,
    signal: AbortSignal,
    beforeExecute: () => void,
  ): Promise<{ messageId: string; threadId: string | null }>;
  verify(
    connectedAccountId: string,
    messageId: string,
    signal: AbortSignal,
    beforeExecute: () => void,
  ): Promise<unknown>;
}
export interface GmailActionOptions {
  home?: string;
  tokenUrl?: string;
  messageBase?: string;
  workerPath?: string;
  timeoutMs?: number;
  available?: () => boolean;
}
export class GmailActions {
  private readonly live = new Map<string, Live>();
  private readonly children = new Set<Promise<void>>();
  private readonly composioControllers = new Map<string, AbortController>();
  private composioRuntime?: GmailComposioRuntime;
  private agentHandoff?: (
    draft: ReturnType<GmailDrafts['get']>,
    actionId: string,
  ) => string | undefined;
  private stopAgent?: (runId: string) => void;
  private readonly dispatches = new Map<string, string>();
  private closed = false;
  configureRuntime(options: {
    composio?: GmailComposioRuntime;
    onAgentApproved?: (
      draft: ReturnType<GmailDrafts['get']>,
      actionId: string,
    ) => string | undefined;
    stopAgent?: (runId: string) => void;
  }) {
    this.composioRuntime = options.composio;
    this.agentHandoff = options.onAgentApproved;
    this.stopAgent = options.stopAgent;
  }
  constructor(
    private readonly store: AppStore,
    private readonly drafts: GmailDrafts,
    private readonly options: GmailActionOptions = {},
  ) {
    store.db.exec(`
    CREATE TABLE IF NOT EXISTS app_gmail_reviews(id TEXT PRIMARY KEY,draft_id TEXT NOT NULL REFERENCES app_gmail_drafts(id),revision INTEGER NOT NULL,device_id TEXT NOT NULL REFERENCES app_devices(id),owner_id TEXT NOT NULL,account_revision TEXT NOT NULL,packet_json TEXT NOT NULL,expires_at INTEGER NOT NULL,request_key TEXT NOT NULL UNIQUE,payload_hash TEXT NOT NULL,created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS app_gmail_actions(id TEXT PRIMARY KEY,draft_id TEXT NOT NULL REFERENCES app_gmail_drafts(id),review_id TEXT NOT NULL REFERENCES app_gmail_reviews(id),revision INTEGER NOT NULL,device_id TEXT NOT NULL REFERENCES app_devices(id),status TEXT NOT NULL,account TEXT NOT NULL,account_revision TEXT NOT NULL,packet_json TEXT NOT NULL,message_id TEXT,thread_id TEXT,reason TEXT,confirmed_at TEXT,checked_at TEXT,check_reason TEXT,request_key TEXT NOT NULL UNIQUE,payload_hash TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(draft_id,revision));
    CREATE TABLE IF NOT EXISTS app_gmail_checks(id TEXT PRIMARY KEY,action_id TEXT NOT NULL REFERENCES app_gmail_actions(id),device_id TEXT NOT NULL REFERENCES app_devices(id),status TEXT NOT NULL,reason TEXT,request_key TEXT NOT NULL UNIQUE,payload_hash TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,provider_headers_json TEXT);`);
    // request_key is unique and persisted with the dispatch run. Never execute a
    // queued handoff after restart, including ones stopped by an older build.
    store.db
      .transaction(() => {
        const queued = store.db.prepare(
          "SELECT id FROM app_runs WHERE request_key=? AND status='queued'",
        );
        for (const action of store.db.prepare('SELECT id FROM app_gmail_actions').all() as {
          id: string;
        }[]) {
          const run = queued.get(dispatchKey(action.id)) as { id: string } | undefined;
          if (run)
            store.transition(run.id, 'cancelled', {
              error:
                'Message delivery interrupted. Check the saved receipt before taking further action.',
            });
        }
      })
      .immediate();
    store.onDispatchTransition = (run, status) => this.dispatchTransition(run, status);
    if (
      !(store.db.pragma('table_info(app_gmail_checks)') as { name: string }[]).some(
        (column) => column.name === 'provider_headers_json',
      )
    )
      store.db.exec('ALTER TABLE app_gmail_checks ADD COLUMN provider_headers_json TEXT');
    store.db
      .prepare(
        "UPDATE app_gmail_actions SET status=CASE WHEN status='preparing' THEN 'failed' ELSE 'uncertain' END,reason=CASE WHEN status='preparing' THEN 'preparation-interrupted' ELSE 'server-restart' END,updated_at=? WHERE status IN ('preparing','dispatching')",
      )
      .run(now());
    store.db
      .prepare(
        "UPDATE app_gmail_drafts SET status='pending' WHERE status='locked' AND action_id IN (SELECT id FROM app_gmail_actions WHERE status='failed')",
      )
      .run();
    store.db
      .prepare(
        "UPDATE app_gmail_checks SET status='uncertain',reason='server-restart',updated_at=? WHERE status IN ('preparing','reading')",
      )
      .run(now());
  }
  busy() {
    return this.children.size > 0 || this.live.size > 0 || this.composioControllers.size > 0;
  }
  private available(delivery: 'connector' | 'agent' = 'connector') {
    if (this.closed || (delivery === 'connector' && this.options.available?.() === false))
      throw new AppError(
        409,
        'Finish Google account setup before reviewing or executing a Gmail action',
      );
  }
  private composioRevision(account: string, connectedId: string) {
    return hash({ provider: 'composio-gmail', account: account.toLowerCase(), connectedId });
  }
  private agentRevision(agentId: string, channel: string) {
    return hash({ provider: 'agent-message', agentId, channel: channel.toLowerCase() });
  }
  private async refreshIfNeeded(draft: ReturnType<GmailDrafts['get']>) {
    if (draft.content.delivery === 'agent') return;
    if (this.composioRuntime && !this.composioRuntime.connectedAccount(draft.content.account))
      await this.composioRuntime.refresh().catch(() => {});
  }
  private resolveExecutionRoute(draft: ReturnType<GmailDrafts['get']>): {
    mode: 'agent' | 'composio' | 'google-cli';
    accountRevision: string;
    connectedAccountId?: string;
  } {
    if (draft.content.delivery === 'agent') {
      if (this.store.agent(draft.source.agentId).status !== 'active')
        throw new AppError(409, 'Resume the preparing identity before approving this message');
      return {
        mode: 'agent',
        accountRevision: this.agentRevision(draft.source.agentId, draft.content.channel),
      };
    }
    const composioId = this.composioRuntime?.connectedAccount(draft.content.account) ?? null;
    if (composioId) {
      if (draft.content.attachmentVersionIds.length === 0) {
        return {
          mode: 'composio',
          accountRevision: this.composioRevision(draft.content.account, composioId),
          connectedAccountId: composioId,
        };
      }
      // Fall back to Google CLI only if attachments are attached and Google CLI is signed in.
      try {
        return {
          mode: 'google-cli',
          accountRevision: googleCliAccountRevision(
            draft.content.account,
            this.options.home ?? os.homedir(),
          ),
        };
      } catch {
        throw new AppError(
          422,
          'Composio Gmail send currently supports plain-text messages without attachments',
        );
      }
    }
    try {
      return {
        mode: 'google-cli',
        accountRevision: googleCliAccountRevision(
          draft.content.account,
          this.options.home ?? os.homedir(),
        ),
      };
    } catch {
      throw new AppError(
        422,
        'Connect this exact Gmail account in Integrations before reviewing an action',
      );
    }
  }
  private accountRevision(account: string) {
    try {
      return googleCliAccountRevision(account, this.options.home ?? os.homedir());
    } catch {
      throw new AppError(422, 'Sign in to this exact Gmail account before reviewing an action');
    }
  }
  private device(id: string) {
    if (this.store.device(id).status !== 'active')
      throw new AppError(401, 'This phone no longer has access');
  }
  private bound(
    table: 'app_gmail_reviews' | 'app_gmail_actions' | 'app_gmail_checks',
    limit: number,
  ) {
    if (
      (this.store.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n >=
      limit
    )
      throw new AppError(429, 'Gmail action receipt limit reached; existing history is retained');
  }
  private reviewRow(id: string) {
    const row = this.store.db.prepare('SELECT * FROM app_gmail_reviews WHERE id=?').get(id) as
      Review | undefined;
    if (!row) throw new AppError(404, 'Gmail review was not found');
    this.drafts.row(row.draft_id);
    return row;
  }
  review(id: string, deviceId: string) {
    const row = this.reviewRow(id);
    if (row.device_id !== deviceId || row.owner_id !== this.store.ownerId)
      throw new AppError(403, 'Review this message from the phone that prepared its approval');
    const packet: Packet = JSON.parse(row.packet_json);
    const draft = this.drafts.get(row.draft_id, row.revision);
    return {
      id,
      draft,
      packetHash: packet.sha256,
      accountRevision: row.account_revision,
      expiresAt: row.expires_at,
      executor:
        draft.content.delivery === 'agent'
          ? ('owner-approved-message' as const)
          : ('owner-approved-gmail' as const),
      recipientPolicy: 'owner-approved-recipients' as const,
      createdAt: row.created_at,
    };
  }
  async prepare(
    id: string,
    deviceId: string,
    input: z.infer<typeof gmailRevisionRequestSchema>,
    authorize: () => void,
  ) {
    authorize();
    this.device(deviceId);
    const payloadHash = hash({ id, deviceId, revision: input.revision });
    const prior = () => {
      const row = this.store.db
        .prepare('SELECT id,payload_hash FROM app_gmail_reviews WHERE request_key=?')
        .get(input.requestKey) as { id: string; payload_hash: string } | undefined;
      if (row && row.payload_hash !== payloadHash)
        throw new AppError(409, 'This review key was used for another message revision');
      return row;
    };
    const old = prior();
    if (old) return this.review(old.id, deviceId);
    const draft = this.drafts.get(id);
    this.available(draft.content.delivery);
    if (draft.status !== 'pending' || draft.revision !== input.revision)
      throw new AppError(
        409,
        'Draft changed or is no longer pending. Review its current saved revision',
      );
    if (
      this.store.db
        .prepare('SELECT 1 FROM app_gmail_actions WHERE draft_id=? AND revision=?')
        .get(id, input.revision)
    )
      throw new AppError(
        409,
        'Edit and save a new revision before reviewing a failed message again',
      );
    await this.refreshIfNeeded(draft);
    const route = this.resolveExecutionRoute(draft);
    const accountRevision = route.accountRevision;
    const reviewId = crypto.randomUUID();
    const at = now();
    const packet = await this.drafts.packet(id, input.revision, reviewId, at, authorize);
    const { raw, ...metadata } = packet;
    return this.store.db
      .transaction(() => {
        this.available(draft.content.delivery);
        authorize();
        this.device(deviceId);
        const previous = prior();
        if (previous) return this.review(previous.id, deviceId);
        const current = this.drafts.row(id);
        if (
          current.status !== 'pending' ||
          current.revision !== input.revision ||
          this.resolveExecutionRoute(this.drafts.get(id, input.revision)).accountRevision !==
            accountRevision
        )
          throw new AppError(409, 'Draft or account changed during review preparation');
        this.bound('app_gmail_reviews', GMAIL_ACTION_LIMITS.reviews);
        this.store.db
          .prepare('INSERT INTO app_gmail_reviews VALUES(?,?,?,?,?,?,?,?,?,?,?)')
          .run(
            reviewId,
            id,
            input.revision,
            deviceId,
            this.store.ownerId,
            accountRevision,
            JSON.stringify(metadata),
            Date.now() + GMAIL_ACTION_LIMITS.reviewSeconds * 1000,
            input.requestKey,
            payloadHash,
            at,
          );
        return this.review(reviewId, deviceId);
      })
      .immediate();
  }
  private row(id: string) {
    const row = this.store.db.prepare('SELECT * FROM app_gmail_actions WHERE id=?').get(id) as
      Action | undefined;
    if (!row) throw new AppError(404, 'Gmail action was not found');
    this.drafts.row(row.draft_id);
    return row;
  }
  action(id: string) {
    const row = this.row(id);
    return projectReceipt(this.store, {
      id: row.id,
      draftId: row.draft_id,
      reviewId: row.review_id,
      revision: row.revision,
      status: row.status,
      account: row.account,
      messageId: row.message_id,
      threadId: row.thread_id,
      reason: row.reason,
      confirmedAt: row.confirmed_at,
      checkedAt: row.checked_at,
      checkReason: row.check_reason,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    });
  }
  page(draftId: string, before?: string) {
    this.drafts.row(draftId);
    let cursor: number | undefined;
    if (before) {
      const row = this.store.db
        .prepare('SELECT rowid AS n,draft_id FROM app_gmail_actions WHERE id=?')
        .get(before) as { n: number; draft_id: string } | undefined;
      if (!row || row.draft_id !== draftId)
        throw new AppError(400, 'Action cursor belongs to a different draft');
      cursor = row.n;
    }
    const rows = this.store.db
      .prepare(
        'SELECT id FROM app_gmail_actions WHERE draft_id=? AND (? IS NULL OR rowid<?) ORDER BY rowid DESC LIMIT ?',
      )
      .all(draftId, cursor ?? null, cursor ?? null, GMAIL_ACTION_LIMITS.page + 1) as {
      id: string;
    }[];
    return {
      actions: rows.slice(0, GMAIL_ACTION_LIMITS.page).map((row) => this.action(row.id)),
      nextBefore:
        rows.length > GMAIL_ACTION_LIMITS.page ? rows[GMAIL_ACTION_LIMITS.page - 1].id : null,
    };
  }
  check(id: string) {
    const row = this.store.db.prepare('SELECT * FROM app_gmail_checks WHERE id=?').get(id) as
      Check | undefined;
    if (!row) throw new AppError(404, 'Gmail verification receipt was not found');
    this.row(row.action_id);
    return {
      id: row.id,
      actionId: row.action_id,
      status: row.status,
      reason: row.reason === exactMatch ? null : row.reason,
      providerHeaders: savedHeaders(row.provider_headers_json),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
  private validate(review: Review, deviceId: string) {
    const draft = this.drafts.get(review.draft_id, review.revision);
    this.available(draft.content.delivery);
    this.device(deviceId);
    this.review(review.id, deviceId);
    const current = this.drafts.row(review.draft_id);
    const route = this.resolveExecutionRoute(draft);
    if (
      review.expires_at <= Date.now() ||
      current.status !== 'pending' ||
      current.revision !== review.revision ||
      this.store.db
        .prepare('SELECT 1 FROM app_gmail_actions WHERE draft_id=? AND revision=?')
        .get(review.draft_id, review.revision) ||
      route.accountRevision !== review.account_revision
    )
      throw new AppError(
        409,
        'This exact approval is stale. Refresh the draft and review it again',
      );
    return { draft, route };
  }
  async approve(
    reviewId: string,
    deviceId: string,
    input: z.infer<typeof gmailActionRequestSchema>,
    authorize: () => void,
  ) {
    authorize();
    this.device(deviceId);
    const payloadHash = hash({ reviewId, deviceId });
    const prior = () => {
      const row = this.store.db
        .prepare('SELECT id,payload_hash FROM app_gmail_actions WHERE request_key=?')
        .get(input.requestKey) as { id: string; payload_hash: string } | undefined;
      if (row && row.payload_hash !== payloadHash)
        throw new AppError(409, 'This approval key was used for another review');
      return row;
    };
    const old = prior();
    if (old) return this.action(old.id);
    const review = this.reviewRow(reviewId);
    const initialDraft = this.drafts.get(review.draft_id, review.revision);
    await this.refreshIfNeeded(initialDraft);
    this.validate(review, deviceId);
    const packet = await this.drafts.packet(
      review.draft_id,
      review.revision,
      review.id,
      review.created_at,
      authorize,
    );
    if (packet.sha256 !== (JSON.parse(review.packet_json) as Packet).sha256)
      throw new AppError(409, 'Reviewed message or attachment bytes changed');
    const id = crypto.randomUUID();
    const at = now();
    let executionRoute: ReturnType<GmailActions['resolveExecutionRoute']> | undefined;
    let approvedDraft: ReturnType<GmailDrafts['get']> | undefined;
    const replay = this.store.db
      .transaction(() => {
        authorize();
        const old = prior();
        if (old) return old.id;
        const validated = this.validate(review, deviceId);
        executionRoute = validated.route;
        approvedDraft = validated.draft;
        if (validated.route.mode === 'google-cli' && this.busy())
          throw new AppError(409, 'Wait for the current Gmail worker to finish');
        this.bound('app_gmail_actions', GMAIL_ACTION_LIMITS.actions);
        if (
          !this.store.db
            .prepare(
              "UPDATE app_gmail_drafts SET status='locked',action_id=?,updated_at=? WHERE id=? AND revision=? AND status='pending'",
            )
            .run(id, at, review.draft_id, review.revision).changes
        )
          throw new AppError(409, 'Another phone already approved or changed this draft');
        const initialStatus = validated.route.mode === 'agent' ? 'dispatching' : 'preparing';
        const initialReason = validated.route.mode === 'agent' ? 'awaiting-agent-send' : null;
        this.store.db
          .prepare(
            'INSERT INTO app_gmail_actions(id,draft_id,review_id,revision,device_id,status,account,account_revision,packet_json,reason,request_key,payload_hash,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
          )
          .run(
            id,
            review.draft_id,
            review.id,
            review.revision,
            deviceId,
            initialStatus,
            packet.account,
            review.account_revision,
            review.packet_json,
            initialReason,
            input.requestKey,
            payloadHash,
            at,
            at,
          );
        if (validated.route.mode === 'agent') {
          // Admission, the approval lock and the no-retry proof commit together.
          const runId = this.agentHandoff?.(validated.draft, id);
          const run = runId ? this.store.run(runId) : null;
          if (
            !this.stopAgent ||
            !run ||
            run.requestKey !== dispatchKey(id) ||
            run.status !== 'queued' ||
            run.agentId !== validated.draft.source.agentId
          )
            throw new AppError(409, 'Message handoff unavailable. No send was admitted.');
          this.store.runRecovery.observe(run.id, 'unknown');
          this.dispatches.set(run.requestKey, id);
          this.store.event('gmail.action', {
            id,
            draftId: review.draft_id,
            status: 'dispatching',
          });
        }
        return null;
      })
      .immediate();
    if (replay) return this.action(replay);
    if (executionRoute?.mode === 'agent') return this.action(id);
    if (executionRoute?.mode === 'composio' && executionRoute.connectedAccountId && approvedDraft) {
      this.startComposioSend(
        id,
        approvedDraft,
        executionRoute.connectedAccountId,
        review.account_revision,
      );
      return this.action(id);
    }
    this.start(id, 'send', this.row(id), deviceId, review.account_revision, packet);
    return this.action(id);
  }
  verify(
    id: string,
    deviceId: string,
    input: z.infer<typeof gmailActionRequestSchema>,
    authorize: () => void,
  ) {
    this.available();
    authorize();
    this.device(deviceId);
    const payloadHash = hash({ id, deviceId });
    const prior = this.store.db
      .prepare('SELECT id,payload_hash FROM app_gmail_checks WHERE request_key=?')
      .get(input.requestKey) as { id: string; payload_hash: string } | undefined;
    if (prior) {
      if (prior.payload_hash !== payloadHash)
        throw new AppError(409, 'This verification key was used for another action');
      return this.check(prior.id);
    }
    const action = this.row(id);
    const verifiedDraft = this.drafts.get(action.draft_id, action.revision);
    if (verifiedDraft.content.delivery === 'agent')
      throw new AppError(422, 'Agent-delivered messages report receipts directly on this card');
    if (['preparing', 'dispatching'].includes(action.status) || this.busy())
      throw new AppError(409, 'Wait for the current Gmail worker before verifying');
    const composioId = this.composioRuntime?.connectedAccount(action.account) ?? null;
    if (
      composioId &&
      action.account_revision === this.composioRevision(action.account, composioId)
    ) {
      const checkId = crypto.randomUUID();
      const at = now();
      this.store.db
        .transaction(() => {
          this.bound('app_gmail_checks', GMAIL_ACTION_LIMITS.checks);
          this.store.db
            .prepare(
              'INSERT INTO app_gmail_checks(id,action_id,device_id,status,reason,request_key,payload_hash,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
            )
            .run(checkId, id, deviceId, 'reading', null, input.requestKey, payloadHash, at, at);
        })
        .immediate();
      this.startComposioVerify(checkId, action, composioId);
      return this.check(checkId);
    }
    const accountRevision = this.accountRevision(action.account);
    if (accountRevision !== action.account_revision)
      throw new AppError(409, 'Original approved Gmail account connection changed');
    const checkId = crypto.randomUUID();
    const at = now();
    const metadata = JSON.parse(action.packet_json) as Packet;
    const review = this.reviewRow(action.review_id);
    if (metadata.operationId !== review.id)
      throw new AppError(409, 'The original reviewed operation does not match its receipt');
    // Older receipts retain their original frozen MIME/hash. Derive additional verification data from that same immutable revision.
    const content = this.drafts.get(action.draft_id, action.revision).content;
    if (
      !metadata.reviewedHeadersSha256 &&
      gmailOriginalHeadersHash(content, metadata.operationId, review.created_at) !==
        metadata.headersSha256
    )
      throw new AppError(409, 'The original reviewed headers cannot be reconstructed exactly');
    const packet = {
      ...metadata,
      reviewedAt: review.created_at,
      reviewedHeadersSha256:
        metadata.reviewedHeadersSha256 ?? gmailReviewedHeadersHash(content, metadata.operationId),
    };
    this.store.db
      .transaction(() => {
        this.bound('app_gmail_checks', GMAIL_ACTION_LIMITS.checks);
        this.store.db
          .prepare(
            'INSERT INTO app_gmail_checks(id,action_id,device_id,status,reason,request_key,payload_hash,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)',
          )
          .run(checkId, id, deviceId, 'preparing', null, input.requestKey, payloadHash, at, at);
      })
      .immediate();
    this.start(checkId, 'check', action, deviceId, accountRevision, packet);
    return this.check(checkId);
  }
  private start(
    id: string,
    kind: 'send' | 'check',
    action: Action,
    deviceId: string,
    accountRevision: string,
    packet: GmailPacket | Packet,
  ) {
    try {
      const child = fork(
        this.options.workerPath ??
          workerModule('../scripts/gmail-action-worker.ts', import.meta.url),
        [],
        {
          cwd: path.resolve(fileURLToPath(new URL('../..', import.meta.url))),
          execArgv: workerNodeArgs(
            this.options.workerPath ??
              workerModule('../scripts/gmail-action-worker.ts', import.meta.url),
            ['--max-old-space-size=256'],
          ),
          detached: process.platform !== 'win32',
          stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        },
      );
      const exited = new Promise<void>((resolve) => child.once('close', () => resolve()));
      this.children.add(exited);
      void exited.then(() => this.children.delete(exited));
      const live: Live = {
        child,
        exited,
        kind,
        actionId: action.id,
        deviceId,
        account: action.account,
        accountRevision,
        ready: false,
        timer: setInterval(() => {
          try {
            this.available();
            this.device(deviceId);
            if (this.accountRevision(action.account) !== accountRevision) throw Error();
          } catch {
            this.finish(id, undefined, 'authority-changed');
          }
        }, 200),
        deadline: setTimeout(
          () => this.finish(id, undefined, 'worker-deadline'),
          this.options.timeoutMs ?? GMAIL_ACTION_LIMITS.workerSeconds * 1000,
        ),
      };
      live.timer.unref();
      live.deadline.unref();
      this.live.set(id, live);
      child.on('message', (raw: any) => {
        if (this.live.get(id) !== live) return;
        try {
          if (raw?.type === 'ready') {
            if (live.ready) throw Error();
            this.available();
            this.device(deviceId);
            if (this.accountRevision(action.account) !== accountRevision) throw Error();
            if (kind === 'send' && this.reviewRow(action.review_id).expires_at <= Date.now())
              throw Error();
            live.ready = true;
            // This durable boundary precedes the only message-send IPC. A crash after it is uncertain, never a retry.
            const changed =
              kind === 'send'
                ? this.store.db
                    .prepare(
                      "UPDATE app_gmail_actions SET status='dispatching',updated_at=? WHERE id=? AND status='preparing'",
                    )
                    .run(now(), id)
                : this.store.db
                    .prepare(
                      "UPDATE app_gmail_checks SET status='reading',updated_at=? WHERE id=? AND status='preparing'",
                    )
                    .run(now(), id);
            if (!changed.changes) throw Error();
            child.send({ type: 'execute' }, (error) => {
              if (error) this.finish(id, undefined, 'worker-stopped');
            });
          } else if (raw?.type === 'result') {
            if (!live.ready) throw Error();
            this.finish(id, receiptSchema.parse(raw.result));
          } else if (raw?.type === 'preparation-failed')
            this.finish(id, undefined, 'preparation-failed');
          else throw Error();
        } catch {
          this.finish(id, undefined, 'worker-stopped');
        }
      });
      child.once('error', () => this.finish(id, undefined, 'worker-stopped'));
      child.once('exit', () => {
        if (this.live.get(id) === live) this.finish(id, undefined, 'worker-stopped');
      });
      child.send(
        {
          type: 'prepare',
          kind,
          account: action.account,
          accountRevision,
          packet,
          providerMessageId: kind === 'check' ? action.message_id : null,
          options: {
            home: this.options.home ?? os.homedir(),
            ...(this.options.tokenUrl ? { tokenUrl: this.options.tokenUrl } : {}),
            ...(this.options.messageBase ? { messageBase: this.options.messageBase } : {}),
          },
        },
        (error) => {
          if (error) this.finish(id, undefined, 'worker-stopped');
        },
      );
    } catch {
      if (this.live.has(id)) this.finish(id, undefined, 'preparation-failed');
      else if (kind === 'send') {
        this.store.db
          .prepare(
            "UPDATE app_gmail_actions SET status='failed',reason='preparation-failed',updated_at=? WHERE id=? AND status='preparing'",
          )
          .run(now(), id);
        this.store.db
          .prepare(
            "UPDATE app_gmail_drafts SET status='pending',updated_at=? WHERE id=? AND action_id=? AND status='locked'",
          )
          .run(now(), action.draft_id, id);
      } else
        this.store.db
          .prepare(
            "UPDATE app_gmail_checks SET status='failed',reason='preparation-failed',updated_at=? WHERE id=?",
          )
          .run(now(), id);
    }
  }
  private finish(id: string, result?: z.infer<typeof receiptSchema>, reason = 'worker-stopped') {
    const live = this.live.get(id);
    if (!live) return;
    this.live.delete(id);
    clearInterval(live.timer);
    clearTimeout(live.deadline);
    if (live.kind === 'send') {
      const row = this.row(live.actionId);
      const status = result?.status ?? (row.status === 'preparing' ? 'failed' : 'uncertain');
      this.store.db
        .prepare(
          'UPDATE app_gmail_actions SET status=?,message_id=?,thread_id=?,reason=?,updated_at=? WHERE id=?',
        )
        .run(
          status,
          result?.status === 'accepted' ? result.messageId : null,
          result?.status === 'accepted' ? result.threadId : null,
          result?.status === 'accepted' ? null : (result?.reason ?? reason),
          now(),
          row.id,
        );
      if (status === 'failed')
        this.store.db
          .prepare(
            "UPDATE app_gmail_drafts SET status='pending',updated_at=? WHERE id=? AND action_id=? AND status='locked'",
          )
          .run(now(), row.draft_id, row.id);
    } else {
      const row = this.row(live.actionId);
      const accepted =
        result?.status === 'accepted' &&
        providerId(result.messageId) &&
        (!row.message_id || row.message_id === result.messageId) &&
        (!row.thread_id || row.thread_id === result.threadId) &&
        !!savedHeaders(JSON.stringify(result.providerHeaders ?? null));
      const checkReason = accepted
        ? null
        : result?.status === 'accepted'
          ? 'message-mismatch'
          : (result?.reason ?? reason);
      this.store.db
        .prepare(
          'UPDATE app_gmail_checks SET status=?,reason=?,provider_headers_json=?,updated_at=? WHERE id=?',
        )
        .run(
          result ? 'completed' : 'uncertain',
          checkReason,
          accepted && result.providerHeaders ? JSON.stringify(result.providerHeaders) : null,
          now(),
          id,
        );
      this.store.db
        .prepare(
          'UPDATE app_gmail_actions SET status=?,message_id=?,thread_id=?,confirmed_at=?,checked_at=?,check_reason=?,updated_at=? WHERE id=?',
        )
        .run(
          accepted ? 'confirmed' : row.status,
          accepted ? result.messageId : row.message_id,
          accepted ? result.threadId : row.thread_id,
          accepted ? (this.action(row.id).confirmedAt ?? now()) : row.confirmed_at,
          now(),
          checkReason,
          now(),
          row.id,
        );
      if (accepted)
        this.store.db
          .prepare(
            "UPDATE app_gmail_drafts SET status='locked',updated_at=? WHERE id=? AND revision=? AND action_id=? AND status='pending'",
          )
          .run(now(), row.draft_id, row.revision, row.id);
    }
    const updated = this.action(live.actionId);
    this.store.event('gmail.action', {
      id: updated.id,
      draftId: updated.draftId,
      status: updated.status,
    });
    const kill = (signal: NodeJS.Signals) => {
      try {
        if (process.platform !== 'win32' && live.child.pid) process.kill(-live.child.pid, signal);
        else live.child.kill(signal);
      } catch {}
    };
    kill('SIGTERM');
    const force = setTimeout(() => kill('SIGKILL'), 1000);
    force.unref();
    void live.exited.then(() => clearTimeout(force));
  }
  private startComposioSend(
    actionId: string,
    draft: ReturnType<GmailDrafts['get']>,
    connectedAccountId: string,
    expectedRevision: string,
  ) {
    const controller = new AbortController();
    this.composioControllers.set(actionId, controller);
    const task = (async () => {
      try {
        const runtime = this.composioRuntime;
        if (
          !runtime ||
          this.closed ||
          runtime.connectedAccount(draft.content.account) !== connectedAccountId ||
          this.composioRevision(draft.content.account, connectedAccountId) !== expectedRevision
        )
          throw Error();
        const row = this.row(actionId);
        this.device(row.device_id);
        if (this.reviewRow(row.review_id).expires_at <= Date.now()) throw Error();
        if (
          !this.store.db
            .prepare(
              "UPDATE app_gmail_actions SET status='dispatching',updated_at=? WHERE id=? AND status='preparing'",
            )
            .run(now(), actionId).changes
        )
          return;
        const sent = await runtime.send(
          connectedAccountId,
          draft.content,
          controller.signal,
          () => {
            this.available();
            this.device(row.device_id);
            if (
              controller.signal.aborted ||
              this.row(actionId).status !== 'dispatching' ||
              runtime.connectedAccount(draft.content.account) !== connectedAccountId ||
              this.reviewRow(row.review_id).expires_at <= Date.now()
            )
              throw Error();
          },
        );
        if (
          controller.signal.aborted ||
          !providerId(sent.messageId) ||
          runtime.connectedAccount(draft.content.account) !== connectedAccountId
        )
          throw Error();
        if (
          this.store.db
            .prepare(
              "UPDATE app_gmail_actions SET status='accepted',message_id=?,thread_id=?,reason=NULL,updated_at=? WHERE id=? AND status='dispatching'",
            )
            .run(sent.messageId, sent.threadId, now(), actionId).changes
        )
          this.store.event('gmail.action', { id: actionId, draftId: draft.id, status: 'accepted' });
      } catch {
        this.stopConnector(actionId, 'provider-outcome-unknown');
      } finally {
        this.composioControllers.delete(actionId);
      }
    })();
    this.children.add(task);
    void task.then(
      () => this.children.delete(task),
      () => this.children.delete(task),
    );
  }
  private stopConnector(id: string, reason: string) {
    this.store.db.transaction(() => {
      const row = this.row(id);
      if (!['dispatching', 'preparing'].includes(row.status)) return;
      const status = row.status === 'preparing' ? 'failed' : 'uncertain';
      this.store.db
        .prepare('UPDATE app_gmail_actions SET status=?,reason=?,updated_at=? WHERE id=?')
        .run(status, reason, now(), id);
      if (status === 'failed')
        this.store.db
          .prepare(
            "UPDATE app_gmail_drafts SET status='pending',updated_at=? WHERE action_id=? AND status='locked'",
          )
          .run(now(), id);
      this.store.event('gmail.action', { id, draftId: row.draft_id, status });
    })();
  }
  private settleRead(checkId: string, action: Action, reason: string | null, complete: boolean) {
    this.store.db.transaction(() => {
      const ts = now(),
        previous = this.action(action.id);
      if (
        !this.store.db
          .prepare(
            "UPDATE app_gmail_checks SET status=?,reason=?,updated_at=? WHERE id=? AND status='reading'",
          )
          .run(complete ? 'completed' : 'uncertain', reason ?? exactMatch, ts, checkId).changes
      )
        return;
      const status = reason ? previous.status : 'confirmed';
      this.store.db
        .prepare(
          'UPDATE app_gmail_actions SET status=?,confirmed_at=?,checked_at=?,check_reason=?,updated_at=? WHERE id=?',
        )
        .run(status, previous.confirmedAt ?? (reason ? null : ts), ts, reason, ts, action.id);
      this.store.event('gmail.action', { id: action.id, draftId: action.draft_id, status });
    })();
  }
  private startComposioVerify(checkId: string, action: Action, connectedAccountId: string) {
    const controller = new AbortController();
    this.composioControllers.set(checkId, controller);
    const task = (async () => {
      try {
        const runtime = this.composioRuntime;
        if (!runtime || !providerId(action.message_id))
          return this.settleRead(checkId, action, 'message-not-observed', true);
        const content = this.drafts.get(action.draft_id, action.revision).content;
        const found = await runtime.verify(
          connectedAccountId,
          action.message_id,
          controller.signal,
          () => {
            this.available();
            this.device(this.checkDevice(checkId));
            if (
              controller.signal.aborted ||
              runtime.connectedAccount(action.account) !== connectedAccountId
            )
              throw Error();
          },
        );
        if (
          controller.signal.aborted ||
          this.closed ||
          runtime.connectedAccount(action.account) !== connectedAccountId
        )
          throw Error();
        this.device(this.checkDevice(checkId));
        this.settleRead(
          checkId,
          action,
          matchesSent(found, action.message_id, content, action.thread_id)
            ? null
            : 'message-mismatch',
          true,
        );
      } catch {
        this.settleRead(checkId, action, 'provider-outcome-unknown', false);
      } finally {
        this.composioControllers.delete(checkId);
      }
    })();
    this.children.add(task);
    void task.then(
      () => this.children.delete(task),
      () => this.children.delete(task),
    );
  }
  private checkDevice(id: string) {
    return (
      this.store.db.prepare('SELECT device_id FROM app_gmail_checks WHERE id=?').get(id) as {
        device_id: string;
      }
    ).device_id;
  }
  private dispatchTransition(run: AppRun, next: string) {
    const id = this.dispatches.get(run.requestKey);
    if (
      !id ||
      !['cancelled', 'cancel_requested', 'completed', 'failed', 'interrupted'].includes(next)
    )
      return;
    const ts = now();
    const before = run.status === 'queued' && next === 'cancelled';
    const status = before ? 'failed' : 'uncertain';
    const reason = before
      ? 'stopped-before-execution'
      : next.startsWith('cancel')
        ? 'stop-requested-after-start'
        : 'agent-receipt-missing';
    const changed = this.store.db
      .prepare(
        "UPDATE app_gmail_actions SET status=?,reason=?,updated_at=? WHERE id=? AND status='dispatching'",
      )
      .run(status, reason, ts, id);
    if (!changed.changes) return;
    const row = this.row(id);
    if (before)
      this.store.db
        .prepare(
          "UPDATE app_gmail_drafts SET status='pending',updated_at=? WHERE id=? AND action_id=? AND status='locked'",
        )
        .run(ts, row.draft_id, id);
    this.store.event('gmail.action', { id, draftId: row.draft_id, status });
  }
  completeAgentAction(runId: string, raw: unknown) {
    const input = messageDraftReceiptInputSchema.parse(raw);
    this.store.claims.assertWorker(runId);
    const run = this.store.run(runId);
    if (run.status !== 'running' || this.store.agent(run.agentId).status !== 'active')
      throw new AppError(403, 'This run cannot record a message receipt');
    return this.store.db
      .transaction(() => {
        const row = this.row(input.actionId);
        if (
          run.requestKey !== dispatchKey(row.id) ||
          this.dispatches.get(run.requestKey) !== row.id
        )
          throw new AppError(403, 'Only the approved dispatch run may report this receipt');
        const draft = this.drafts.get(row.draft_id, row.revision);
        if (draft.content.delivery !== 'agent')
          throw new AppError(403, 'Connector-dispatched drafts record their own provider receipts');
        const actor = this.store.agent(run.agentId);
        const owner = this.store.agent(draft.source.agentId);
        if (actor.id !== owner.id && !(actor.role === 'companion' && owner.parentId === actor.id))
          throw new AppError(404, 'Message action was not found');
        if (row.status === input.status) return this.action(row.id);
        if (row.status !== 'dispatching')
          throw new AppError(409, 'This message action is not awaiting an agent receipt');
        const ts = now();
        if (input.status === 'accepted') {
          const messageId = input.externalId ?? null;
          this.store.db
            .prepare(
              "UPDATE app_gmail_actions SET status='accepted',message_id=?,reason=?,confirmed_at=NULL,updated_at=? WHERE id=?",
            )
            .run(messageId, input.note ?? null, ts, row.id);
        } else {
          // A model reporting failure is not proof that an external write never happened.
          this.store.db
            .prepare(
              "UPDATE app_gmail_actions SET status='uncertain',reason=?,updated_at=? WHERE id=?",
            )
            .run(input.note ?? 'agent-outcome-unknown', ts, row.id);
        }
        this.store.event('gmail.action', {
          id: row.id,
          draftId: row.draft_id,
          status: input.status === 'accepted' ? 'accepted' : 'uncertain',
        });
        return this.action(row.id);
      })
      .immediate();
  }
  cancel(id: string) {
    const row = this.row(id);
    const draft = this.drafts.get(row.draft_id, row.revision);
    if (draft.content.delivery === 'agent' && row.status === 'dispatching') {
      const run = this.store.db
        .prepare('SELECT id FROM app_runs WHERE request_key=?')
        .get(dispatchKey(id)) as { id: string } | undefined;
      if (run && this.stopAgent) this.stopAgent(run.id);
      // If no execution can be located, never interpret that as proof of no send.
      if (this.row(id).status === 'dispatching') this.stopConnector(id, 'agent-outcome-unknown');
      return this.action(id);
    }
    const c = this.composioControllers.get(id);
    if (c) {
      this.stopConnector(id, 'owner-stopped');
      c.abort();
    }
    this.finish(id, undefined, 'owner-stopped');
    return this.action(id);
  }
  cancelCheck(id: string) {
    const check = this.check(id),
      c = this.composioControllers.get(id);
    if (c) {
      this.settleRead(id, this.row(check.actionId), 'owner-stopped', false);
      c.abort();
    }
    this.finish(id, undefined, 'owner-stopped');
    return this.check(id);
  }
  async close() {
    this.closed = true;
    this.dispatches.clear();
    for (const c of this.composioControllers.values()) c.abort();
    for (const id of [...this.live.keys()]) this.finish(id, undefined, 'server-stopped');
    await Promise.allSettled([...this.children]);
  }
}
