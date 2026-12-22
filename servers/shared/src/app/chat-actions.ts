import { z } from 'zod';
import type { AppStore } from './store.js';
import type { ComposioIntegrations } from './composio.js';
import type { AppConnections } from './connections.js';
import { AppError } from './errors.js';
import { canPresentChatAction, companionActionThread } from './chat-action-scope.js';

const cursorSchema = z
  .object({ thread: z.uuid(), at: z.iso.datetime(), key: z.string().max(100) })
  .strict();
const triggerHandoffPresentedAt = `COALESCE((SELECT MAX(p.created_at) FROM app_chat_card_posts p
  WHERE p.kind='trigger-handoff-draft' AND p.reference_id=h.id AND p.thread_id=h.companion_thread_id),h.created_at)`;

const draftPresentedAt = `COALESCE((SELECT MAX(p.created_at, COALESCE(
    (SELECT MAX(m.created_at) FROM app_messages m WHERE p.request_key LIKE 'draft-present:%'
      AND m.run_id=substr(p.request_key,15,36) AND m.thread_id=p.thread_id AND m.role='assistant'), p.created_at))
  FROM app_chat_card_posts p WHERE p.kind='message-draft' AND p.thread_id=@thread AND p.reference_id=s.id
  ORDER BY p.rowid DESC LIMIT 1),s.created_at)`;

type Row = {
  id: string;
  kind:
    | 'post'
    | 'message-draft'
    | 'rule-draft'
    | 'key-setup'
    | 'integration'
    | 'connection-setup'
    | 'composio-action'
    | 'custom-card'
    | 'trigger-handoff-draft'
    | 'capability-request'
    | 'browser-handoff';
  created_at: string;
  sort_key: string;
};
/** Owner UI projection over canonical records. No new executable chat-post kinds are persisted. */
export class ChatActions {
  constructor(
    private store: AppStore,
    private integrations?: ComposioIntegrations,
    private connections?: AppConnections,
  ) {}
  resolve(
    kind: string,
    id: string,
    preferred?: string,
    deviceId?: string,
    includeKinds: readonly string[] = [],
  ) {
    if (
      (kind === 'trigger-handoff-draft' || kind === 'capability-request' || kind === 'browser-handoff') &&
      !includeKinds.includes(kind)
    )
      throw new AppError(404, 'Saved action is unavailable without client opt-in');
    z.uuid().parse(id);
    if (kind === 'browser-handoff') {
      if (!preferred || !deviceId || !this.store.browserHandoffs?.exposed) throw new AppError(404, 'Browser handoff is unavailable');
      const value = this.store.browserHandoffs.view(preferred, id, deviceId);
      return { threadId: preferred, source: { kind, id }, card: {
        id: `resolved:${kind}:${id}`, threadId: preferred, kind, referenceId: id, createdAt: value.createdAt, value,
      } };
    }
    let sourceAgent: string,
      sourceThread: string,
      createdAt: string,
      value: unknown,
      cardKind: string,
      referenceId = id;
    if (kind === 'composio-action') {
      if (!this.integrations) throw new AppError(422, 'Composio is unavailable');
      const action = this.integrations.actions.get(id);
      sourceAgent = action.sourceAgentId;
      sourceThread = action.sourceThreadId;
      createdAt = action.createdAt;
      value = action;
      cardKind = 'composio-action';
    } else if (kind === 'custom-card') {
      const row = this.store.db
        .prepare('SELECT agent_id,thread_id,created_at FROM app_custom_cards WHERE id=?')
        .get(id) as { agent_id: string; thread_id: string; created_at: string } | undefined;
      if (!row) throw new AppError(404, 'Saved card was not found');
      this.store.agent(row.agent_id);
      sourceAgent = row.agent_id;
      sourceThread = row.thread_id;
      createdAt = row.created_at;
      cardKind = 'custom-card';
    } else if (kind === 'choice') {
      const row = this.store.db
        .prepare('SELECT agent_id,thread_id,created_at FROM app_chat_questions WHERE id=?')
        .get(id) as { agent_id: string; thread_id: string; created_at: string } | undefined;
      if (!row) throw new AppError(404, 'Saved question was not found');
      this.store.agent(row.agent_id);
      sourceAgent = row.agent_id;
      sourceThread = row.thread_id;
      createdAt = row.created_at;
      cardKind = 'choice';
    } else if (kind === 'gmail-draft') {
      const draft = this.store.messageDrafts.get('gmail', id);
      sourceAgent = draft.source.agentId;
      sourceThread = draft.source.threadId;
      createdAt = draft.createdAt;
      value = draft;
      cardKind = 'message-draft';
    } else if (kind === 'watch' || kind === 'schedule') {
      const rule = kind === 'watch' ? this.store.watches.get(id) : this.store.schedules.get(id);
      sourceAgent = rule.fields.executorId;
      sourceThread = this.store.agent(sourceAgent).mainThreadId;
      createdAt = rule.createdAt;
      cardKind = 'rule-draft';
      const row = this.store.db
        .prepare(
          'SELECT id FROM app_rule_drafts WHERE ' +
            (kind === 'watch' ? 'watch_id' : 'schedule_id') +
            '=? ORDER BY rowid DESC LIMIT 1',
        )
        .get(id) as { id: string } | undefined;
      if (row) {
        const proposal = this.store.ruleDrafts.get(row.id);
        value = proposal;
        sourceAgent = proposal.sourceAgentId;
        sourceThread = proposal.sourceThreadId;
      } else
        value = {
          id,
          kind,
          ruleId: id,
          title: rule.fields.title,
          executorId: rule.fields.executorId,
          status: rule.status,
          revision: rule.revision,
          preparedRevision: rule.revision,
          sourceAgentId: sourceAgent,
          sourceThreadId: sourceThread,
          sourceRunId: null,
          createdAt,
        };
    } else if (kind === 'directory') {
      const row = this.store.db
        .prepare('SELECT thread_id,agent_id,created_at FROM app_directory_requests WHERE id=?')
        .get(id) as { thread_id: string; agent_id: string; created_at: string } | undefined;
      if (!row) throw new AppError(404, 'Permission request was not found');
      sourceAgent = row.agent_id;
      sourceThread = row.thread_id;
      createdAt = row.created_at;
      cardKind = 'directory';
    } else if (kind === 'key-setup') {
      const row = this.store.db
        .prepare('SELECT thread_id,requested_by,created_at FROM app_environment_setups WHERE id=?')
        .get(id) as { thread_id: string; requested_by: string; created_at: string } | undefined;
      if (!row) throw new AppError(404, 'Key setup was not found');
      sourceAgent = row.requested_by;
      sourceThread = row.thread_id;
      createdAt = row.created_at;
      cardKind = 'key-setup';
    } else if (kind === 'notice-group') {
      if (!deviceId) throw new AppError(401, 'Pair this device to inspect saved updates');
      const batch = this.store.noticeDeliveries.get(deviceId, id, 3),
        owner = this.store.agents().find((a) => a.role === 'companion')!;
      sourceAgent = owner.id;
      sourceThread = owner.mainThreadId;
      createdAt = batch.createdAt;
      cardKind = 'notice-group';
      value = { batch };
    } else if (kind === 'trigger-handoff-draft') {
      const handoff = this.store.triggerHandoffs.get(id),
        executor = this.store.agent(handoff.executorId);
      sourceAgent = executor.id;
      sourceThread = executor.mainThreadId;
      createdAt = (this.store.db
        .prepare(`SELECT ${triggerHandoffPresentedAt} AS at FROM app_trigger_handoffs h WHERE h.id=?`)
        .get(id) as { at: string }).at;
      cardKind = 'trigger-handoff-draft';
      value = handoff;
    } else if (kind === 'capability-request') {
      if (!this.store.taskCapabilities)
        throw new AppError(404, 'Task capability request was not found');
      const req = this.store.taskCapabilities.get(id) as {
        agentId: string;
        threadId: string;
        companionThreadId: string;
        createdAt: string;
      };
      sourceAgent = req.agentId;
      sourceThread = req.threadId;
      createdAt = req.createdAt;
      cardKind = 'capability-request';
      value = req;
    } else if (kind === 'run') {
      const run = this.store.run(id);
      sourceAgent = run.agentId;
      sourceThread = run.threadId;
      createdAt = run.createdAt;
      cardKind = 'run-result';
      value = { ...run, outputs: this.store.artifacts.forMessage(id, sourceThread, run.taskId) };
    } else throw new AppError(400, 'Unsupported chat action reference');
    const keyTarget =
      kind === 'key-setup' && preferred
        ? (() => {
            try {
              this.store.environment.setupForChat(preferred, id);
              return true;
            } catch {
              return false;
            }
          })()
        : false;
    const target =
      preferred &&
      (keyTarget || canPresentChatAction(this.store, preferred, sourceThread, sourceAgent))
        ? preferred
        : (companionActionThread(this.store, sourceAgent) ?? sourceThread);
    if (!keyTarget && !canPresentChatAction(this.store, target, sourceThread, sourceAgent))
      throw new AppError(404, 'Source is outside this conversation');
    if (kind === 'gmail-draft') {
      createdAt = (this.store.db.prepare(`SELECT ${draftPresentedAt} AS at FROM app_gmail_drafts s WHERE s.id=@id`)
        .get({ id, thread: target }) as { at: string }).at;
    }
    if (kind === 'choice') value = this.store.chatInteractions.choiceForChat(target, id);
    if (kind === 'custom-card') value = this.store.customCards.forChat(target, id);
    if (kind === 'directory') value = this.store.directoryGate.getForChat(target, id);
    if (kind === 'key-setup') value = this.store.environment.setupForChat(target, id);
    return {
      threadId: target,
      source: { kind, id },
      card: {
        id: 'resolved:' + kind + ':' + id,
        threadId: target,
        kind: cardKind,
        referenceId,
        createdAt,
        value,
      },
    };
  }
  page(threadId: string, before?: string, includeKinds: readonly string[] = [], deviceId?: string) {
    const thread = this.store.thread(threadId),
      agent = this.store.agent(thread.agentId);
    let cursor: z.infer<typeof cursorSchema> | undefined;
    if (before)
      try {
        cursor = cursorSchema.parse(JSON.parse(Buffer.from(before, 'base64url').toString()));
        if (cursor.thread !== threadId) throw Error();
      } catch {
        throw new AppError(400, 'Action cursor belongs to another conversation');
      }
    const eligible =
      '(t.id=@thread OR (@main=1 AND (t.agent_id=@agent OR (@companion=1 AND a.parent_id=@agent))))';
    const branches = [
      "SELECT p.id,'post' AS kind,p.created_at,'post:'||p.id AS sort_key FROM app_chat_card_posts p JOIN app_threads t ON t.id=p.thread_id JOIN app_agents a ON a.id=t.agent_id WHERE p.kind NOT IN ('trigger-handoff-draft','message-draft') AND " +
        eligible,
      "SELECT s.id,'key-setup' AS kind,s.created_at,'key-setup:'||s.id AS sort_key FROM app_environment_setups s JOIN app_threads t ON t.id=s.thread_id JOIN app_agents a ON a.id=t.agent_id WHERE (" +
        eligible +
        ' OR (@main=1 AND s.agent_id=@agent))',
      "SELECT s.id,'custom-card' AS kind,s.created_at,'custom-card:'||s.id AS sort_key FROM app_custom_cards s JOIN app_threads t ON t.id=s.thread_id JOIN app_agents a ON a.id=t.agent_id WHERE " +
        eligible,
      `SELECT s.id,'message-draft' AS kind,${draftPresentedAt} AS created_at,'message-draft:'||s.id AS sort_key
        FROM app_gmail_drafts s JOIN app_threads t ON t.id=s.thread_id JOIN app_agents a ON a.id=t.agent_id
        WHERE NOT EXISTS (SELECT 1 FROM app_deleted_minions d WHERE d.agent_id=s.agent_id) AND ` + eligible,
      "SELECT s.id,'rule-draft' AS kind,s.created_at,'rule-draft:'||s.id AS sort_key FROM app_rule_drafts s JOIN app_threads t ON t.id=s.thread_id JOIN app_agents a ON a.id=t.agent_id WHERE " +
        eligible +
        ' AND NOT EXISTS(SELECT 1 FROM app_rule_drafts newer WHERE newer.kind=s.kind AND COALESCE(newer.watch_id,newer.schedule_id)=COALESCE(s.watch_id,s.schedule_id) AND newer.rowid>s.rowid)',
    ];
    if (this.integrations)
      branches.push(
        "SELECT s.id,'composio-action' AS kind,COALESCE((SELECT p.posted_at FROM app_composio_action_posts p WHERE p.action_id=s.id AND p.thread_id=@thread),s.created_at) AS created_at,'composio-action:'||s.id AS sort_key FROM app_composio_actions s JOIN app_threads t ON t.id=s.source_thread JOIN app_agents a ON a.id=t.agent_id WHERE (s.authorization='owner-review' OR EXISTS(SELECT 1 FROM app_composio_action_posts p WHERE p.action_id=s.id AND p.thread_id=@thread)) AND " +
          eligible,
      );
    if (typeof this.integrations?.actionableContextSql === 'function')
      branches.push(
        "SELECT o.id,'integration' AS kind,o.created_at,'integration:'||o.id AS sort_key FROM app_integration_chat_operations c JOIN app_integration_operations o ON o.id=c.operation_id JOIN app_threads t ON t.id=c.thread_id JOIN app_agents a ON a.id=t.agent_id WHERE c.context_id=c.operation_id AND " +
          this.integrations.actionableContextSql('c.context_id') +
          ' AND ' +
          eligible,
      );
    if (this.connections)
      branches.push(
        "SELECT s.id,'connection-setup' AS kind,s.created_at,'connection-setup:'||s.id AS sort_key FROM app_chat_connection_requests s JOIN app_threads t ON t.id=s.thread_id JOIN app_agents a ON a.id=t.agent_id WHERE " +
          eligible,
      );
    if (includeKinds.includes('trigger-handoff-draft'))
      branches.push(
        `SELECT h.id,'trigger-handoff-draft' AS kind,${triggerHandoffPresentedAt} AS created_at,
          'trigger-handoff-draft:'||h.id AS sort_key FROM app_trigger_handoffs h
          WHERE h.companion_thread_id=@thread AND NOT EXISTS(SELECT 1 FROM app_deleted_minions d WHERE d.agent_id=h.executor_id)`,
      );
    if (
      includeKinds.includes('capability-request') &&
      this.store.db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='app_task_capability_requests'")
        .get()
    )
      branches.push(
        "SELECT r.id,'capability-request' AS kind,r.created_at,'capability-request:'||r.id AS sort_key FROM app_task_capability_requests r WHERE r.companion_thread_id=@thread AND NOT EXISTS(SELECT 1 FROM app_deleted_minions d WHERE d.agent_id=r.agent_id)",
      );
    if (deviceId && includeKinds.includes('browser-handoff') && this.store.browserHandoffs?.exposed)
      branches.push(
        "SELECT h.id,'browser-handoff' AS kind,h.created_at,'browser-handoff:'||h.id AS sort_key FROM app_browser_handoffs h JOIN app_threads t ON t.id=h.thread_id JOIN app_agents a ON a.id=t.agent_id WHERE " +
          eligible,
      );
    const rows = this.store.db
      .prepare(
        'SELECT * FROM (' +
          branches.join(' UNION ALL ') +
          ') WHERE (@at IS NULL OR created_at<@at OR (created_at=@at AND sort_key<@key)) ORDER BY created_at DESC,sort_key DESC LIMIT 21',
      )
      .all({
        thread: threadId,
        agent: agent.id,
        main: thread.kind === 'main' ? 1 : 0,
        companion: agent.role === 'companion' ? 1 : 0,
        at: cursor?.at ?? null,
        key: cursor?.key ?? null,
      }) as Row[];
    const projected = rows.slice(0, 20).map((row) => {
      try {
        if (row.kind === 'post') return [this.store.chatInteractions.postForChat(threadId, row.id)];
        const value =
          row.kind === 'browser-handoff'
            ? this.store.browserHandoffs!.view(threadId, row.id, deviceId!)
            : row.kind === 'composio-action'
            ? this.integrations!.actions.forChat(threadId, row.id)
            : row.kind === 'key-setup'
              ? this.store.environment.setupForChat(threadId, row.id)
              : row.kind === 'custom-card'
                ? this.store.customCards.forChat(threadId, row.id)
                : row.kind === 'message-draft'
                  ? this.store.messageDrafts.get('gmail', row.id)
                  : row.kind === 'rule-draft'
                    ? this.store.ruleDrafts.get(row.id)
                    : row.kind === 'connection-setup'
                      ? this.connections!.chatRequests.get(threadId, row.id)
                      : row.kind === 'trigger-handoff-draft'
                        ? this.store.triggerHandoffs.get(row.id)
                        : row.kind === 'capability-request'
                          ? this.store.taskCapabilities!.get(row.id)
                          : this.integrations!.forChat(threadId, row.id);
        return [
          {
            id: row.sort_key,
            threadId,
            kind: row.kind,
            referenceId: row.id,
            createdAt: row.created_at,
            value,
          },
        ];
      } catch (e) {
        if (e instanceof AppError && [403, 404, 409, 410].includes(e.status)) return [];
        throw e;
      }
    });
    const cards: {
      id: string;
      threadId: string;
      kind: string;
      referenceId: string;
      createdAt: string;
      value: unknown;
    }[] = [];
    let bytes = 1024,
      consumed = 0;
    for (const group of projected) {
      const size = Buffer.byteLength(JSON.stringify(group));
      if (bytes + size > 4 * 1024 * 1024 && cards.length) break;
      cards.push(...group);
      bytes += size;
      consumed++;
    }
    const last = rows[consumed - 1];
    return {
      threadId,
      cards,
      recentReactions: this.store.chatInteractions.recentReactions(),
      nextBefore:
        rows.length > consumed && last
          ? Buffer.from(
              JSON.stringify({ thread: threadId, at: last.created_at, key: last.sort_key }),
            ).toString('base64url')
          : null,
    };
  }
}
