import { projectReceipt } from './sent-evidence.js';
import type { z } from 'zod';
import type { AppStore } from './store.js';
import type { GmailDrafts } from './gmail-drafts.js';
import { AppError } from './errors.js';
import { MESSAGE_DRAFT_LIMITS, prepareMessageDraftSchema, reviseMessageDraftSchema } from './message-draft-contracts.js';
import { gmailActionSchema } from './gmail-draft-contracts.js';

type EmailDraft = ReturnType<GmailDrafts['get']>;
type EmailSummary = ReturnType<GmailDrafts['page']>['drafts'][number];
/** An adapter reads canonical provider records. The common layer never copies message bodies or grants. */
interface DraftAdapter {
  readonly service: 'gmail' | 'message';
  readonly format: 'email' | 'chat';
  get(id: string, revision?: number): EmailDraft;
  page(agentId?: string, before?: string): ReturnType<GmailDrafts['page']>;
  createFromRun(
    runId: string,
    callId: string,
    content: z.input<typeof prepareMessageDraftSchema>['content'],
  ): ReturnType<GmailDrafts['createFromRun']>;
  forRun(runId: string, id: string): ReturnType<GmailDrafts['forRun']>;
}
class GmailDraftAdapter implements DraftAdapter {
  constructor(
    readonly service: 'gmail' | 'message',
    readonly format: 'email' | 'chat',
    private readonly drafts: GmailDrafts,
  ) {}
  get(id: string, revision?: number) {
    return this.drafts.get(id, revision);
  }
  page(agentId?: string, before?: string) {
    return this.drafts.page(agentId, before);
  }
  createFromRun(
    runId: string,
    callId: string,
    content: z.input<typeof prepareMessageDraftSchema>['content'],
  ) {
    return this.drafts.createFromRun(runId, callId, content);
  }
  forRun(runId: string, id: string) {
    return this.drafts.forRun(runId, id);
  }
}

export class MessageDrafts {
  private readonly adapters = new Map<string, DraftAdapter>();
  private receiptHandler?: (runId: string, raw: unknown) => unknown;
  setReceiptHandler(handler: (runId: string, raw: unknown) => unknown) {
    this.receiptHandler = handler;
  }
  completeAgentReceipt(runId: string, raw: unknown) {
    if (!this.receiptHandler)
      throw new AppError(503, 'Message action receipts are unavailable in this context');
    return this.receiptHandler(runId, raw);
  }
  constructor(private readonly store: AppStore) {
    const gmail = new GmailDraftAdapter('gmail', 'email', store.gmailDrafts);
    const universal = new GmailDraftAdapter('message', 'chat', store.gmailDrafts);
    this.adapters.set(gmail.service, gmail);
    this.adapters.set(universal.service, universal);
  }
  adapter(service: string) {
    const adapter = this.adapters.get(service);
    if (!adapter)
      throw new AppError(422, 'This message service has no implemented draft and approval adapter');
    return adapter;
  }
  catalog() {
    return {
      services: [
        {
          id: 'gmail' as const,
          label: 'Gmail',
          format: 'email' as const,
          operations: [
            'prepare',
            'edit',
            'review',
            'approve',
            'dismiss',
            'receipt',
            'verify',
          ] as const,
          recipientPolicy: 'owner-approved-recipients' as const,
        },
        {
          id: 'message' as const,
          label: 'Message Card',
          format: 'chat' as const,
          operations: ['prepare', 'edit', 'review', 'approve', 'dismiss', 'receipt'] as const,
          recipientPolicy: 'owner-approved-recipients' as const,
        },
      ],
      limits: MESSAGE_DRAFT_LIMITS,
    };
  }
  private action(id: string | null) {
    if (!id) return null;
    const row = this.store.db
      .prepare(
        `SELECT id,draft_id AS draftId,review_id AS reviewId,revision,status,account,message_id AS messageId,thread_id AS threadId,reason,confirmed_at AS confirmedAt,checked_at AS checkedAt,check_reason AS checkReason,created_at AS createdAt,updated_at AS updatedAt FROM app_gmail_actions WHERE id=?`,
      )
      .get(id);
    return row ? projectReceipt(this.store,gmailActionSchema.parse(row)) : null;
  }
  project(value: EmailDraft) {
    const service = value.content.delivery === 'agent' ? ('message' as const) : ('gmail' as const);
    const format = value.content.format ?? (service === 'gmail' ? ('email' as const) : ('chat' as const));
    return {
      ...value,
      service,
      format,
      action: this.action(value.actionId),
    };
  }
  private summary(value: EmailSummary) {
    const full = this.store.gmailDrafts.get(value.id);
    const service = full.content.delivery === 'agent' ? ('message' as const) : ('gmail' as const);
    const format = full.content.format ?? (service === 'gmail' ? ('email' as const) : ('chat' as const));
    return {
      ...value,
      service,
      format,
      action: this.action(value.actionId),
    };
  }
  get(service: string, id: string, revision?: number) {
    return this.project(this.adapter(service).get(id, revision));
  }
  page(agentId?: string, before?: string) {
    const page = this.adapter('gmail').page(agentId, before);
    return { ...page, drafts: page.drafts.map((value) => this.summary(value)) };
  }
  accepted(value: ReturnType<GmailDrafts['createForOwner']>) {
    return { ...value, draft: this.project(value.draft) };
  }
  prepareFromRun(runId: string, callId: string, input: z.input<typeof prepareMessageDraftSchema>) {
    const rawChannel =
      typeof input === 'object' &&
      input &&
      typeof (input as any).content === 'object' &&
      (input as any).content
        ? (input as any).content.channel
        : undefined;
    const rawService =
      typeof input === 'object' && input && typeof (input as any).service === 'string'
        ? String((input as any).service).trim().toLowerCase()
        : undefined;
    const merged =
      rawService && rawService !== 'gmail' && rawService !== 'message' && !rawChannel
        ? {
            ...(input as Record<string, unknown>),
            content: {
              ...((input as any).content as Record<string, unknown>),
              channel: rawService,
            },
          }
        : input;
    const parsed = prepareMessageDraftSchema.parse(merged);
    const targetAdapter = parsed.service === 'gmail' && parsed.content.delivery !== 'agent' ? 'gmail' : 'message';
    return this.accepted(this.adapter(targetAdapter).createFromRun(runId, callId, parsed.content));
  }
  reviseFromRun(runId: string, callId: string, raw: unknown) {
    const { id, revision, body, subject } = reviseMessageDraftSchema.parse(raw);
    return this.accepted(this.store.gmailDrafts.reviseTextFromRun(runId, callId, id, revision, body, subject));
  }
  forRun(runId: string, service: string, id: string) {
    const targetAdapter = service === 'gmail' ? 'gmail' : 'message';
    const { actionReceipt, ...draft } = this.adapter(targetAdapter).forRun(runId, id);
    return { ...this.project(draft), actionReceipt };
  }
  conversation(threadId: string, before?: string) {
    const thread = this.store.thread(threadId);
    const owner = this.store.agent(thread.agentId);
    const scope =
      thread.kind === 'main' ? (owner.role === 'companion' ? 'companion' : 'identity') : 'thread';
    const where =
      scope === 'thread'
        ? 'd.thread_id=@thread'
        : scope === 'identity'
          ? 'd.agent_id=@agent'
          : '(d.agent_id=@agent OR a.parent_id=@agent)';
    const args = { thread: threadId, agent: owner.id, before: null as number | null };
    if (before) {
      const row = this.store.db
        .prepare(
          `SELECT d.rowid AS n FROM app_gmail_drafts d JOIN app_agents a ON a.id=d.agent_id WHERE d.id=@id AND ${where}`,
        )
        .get({ ...args, id: before }) as { n: number } | undefined;
      if (!row) throw new AppError(400, 'Draft page belongs to a different conversation scope');
      args.before = row.n;
    }
    const rows = this.store.db
      .prepare(
        `SELECT d.id FROM app_gmail_drafts d JOIN app_agents a ON a.id=d.agent_id WHERE NOT EXISTS (SELECT 1 FROM app_deleted_minions x WHERE x.agent_id=d.agent_id) AND ${where} AND (@before IS NULL OR d.rowid<@before) ORDER BY d.rowid DESC LIMIT ${MESSAGE_DRAFT_LIMITS.conversationPage + 1}`,
      )
      .all(args) as { id: string }[];
    return {
      threadId,
      scope,
      drafts: rows
        .slice(0, MESSAGE_DRAFT_LIMITS.conversationPage)
        .map((row) => this.get('gmail', row.id)),
      nextBefore:
        rows.length > MESSAGE_DRAFT_LIMITS.conversationPage
          ? rows[MESSAGE_DRAFT_LIMITS.conversationPage - 1].id
          : null,
    };
  }
}
