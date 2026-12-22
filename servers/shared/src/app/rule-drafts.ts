import crypto from 'node:crypto';
import { z } from 'zod';
import type { AppStore } from './store.js';
import { AppError } from './errors.js';
import { watchDigest } from './watch-definitions.js';
import { stableOperationId } from './access.js';
import {
  prepareWatchRuleSchema,
  prepareScheduledWorkSchema,
  ruleDraftSchema,
  ruleDraftPageSchema,
  ruleDraftAcceptedSchema,
  RULE_DRAFT_LIMITS,
  manageCheckSchema,
  manageScheduleSchema,
} from './rule-draft-contracts.js';
import type { WatchRules } from './watch-rules.js';
import type { AppSchedules } from './schedules.js';
import type { GmailWatchAccount } from './composio-gmail-watch-reader.js';
import { modelDescriptorSchema, type AppModelDescriptor } from './model-policy-contracts.js';

interface Row {
  id: string;
  kind: 'watch' | 'schedule';
  watch_id: string | null;
  schedule_id: string | null;
  run_id: string;
  thread_id: string;
  agent_id: string;
  call_id: string;
  payload_hash: string;
  prepared_revision: number;
  created_at: string;
}
interface Catalog {
  models: () => Promise<AppModelDescriptor[]>;
  gmail: () => { accounts: GmailWatchAccount[]; problem: string | null };
  watchEnabled: () => boolean;
  timeZone: string;
  rules?: WatchRules;
  schedules?: Pick<AppSchedules, 'control'>;
}
/** A tool receipt points at one canonical inactive definition. It is never a review, device or activation. */
export class RuleDrafts {
  private catalog?: Catalog;
  constructor(readonly store: AppStore) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS app_rule_drafts(
    id TEXT PRIMARY KEY,kind TEXT NOT NULL CHECK(kind IN ('watch','schedule')),watch_id TEXT REFERENCES app_watches(id),schedule_id TEXT REFERENCES app_schedules(id),
    run_id TEXT NOT NULL REFERENCES app_runs(id),thread_id TEXT NOT NULL REFERENCES app_threads(id),agent_id TEXT NOT NULL REFERENCES app_agents(id),
    call_id TEXT NOT NULL,payload_hash TEXT NOT NULL,prepared_revision INTEGER NOT NULL,created_at TEXT NOT NULL,UNIQUE(run_id,call_id),
    CHECK((kind='watch' AND watch_id IS NOT NULL AND schedule_id IS NULL) OR (kind='schedule' AND schedule_id IS NOT NULL AND watch_id IS NULL)));
    CREATE INDEX IF NOT EXISTS rule_draft_thread ON app_rule_drafts(thread_id);`);
  }
  configure(catalog: Catalog) {
    this.catalog = catalog;
  }
  private actor(runId: string) {
    this.store.claims.assertWorker(runId);
    const run = this.store.run(runId),
      thread = this.store.thread(run.threadId),
      agent = this.store.agent(run.agentId),
      main = this.store.agents().find((a) => a.role === 'companion')!;
    if (
      run.status !== 'running' ||
      run.origin !== 'owner' ||
      thread.kind !== 'main' ||
      thread.agentId !== agent.id ||
      agent.status !== 'active' ||
      main.status !== 'active' ||
      this.store.peers.workForRun(runId) ||
      this.store.watchAnalysis.forRun(runId)
    )
      throw new AppError(403, 'Prepare recurring work only in an active owner main conversation');
    return { run, agent, main };
  }
  private executor(runId: string, id: string) {
    const { agent, main } = this.actor(runId),
      executor = this.store.agent(id);
    if (
      executor.status === 'archived' ||
      (executor.id !== agent.id && (agent.id !== main.id || executor.parentId !== main.id))
    )
      throw new AppError(
        403,
        'Prepare work only for yourself, or a child Minion if you are the Companion',
      );
    return executor;
  }
  async setup(runId: string) {
    const { agent, main } = this.actor(runId),
      catalog = this.catalog;
    if (!catalog) throw new AppError(503, 'Work setup metadata is unavailable');
    const models = await catalog.models();
    this.actor(runId);
    const identities = this.store
      .agents()
      .filter((a) => a.id === agent.id || (agent.id === main.id && a.parentId === main.id))
      .map(({ id, name, role, status, model, thinking }) => ({
        id,
        name,
        role,
        status,
        model,
        thinking,
      }));
    const gmail = agent.id === main.id ? catalog.gmail() : null;
    this.actor(runId);
    const watchPages = identities.map((a) => this.store.watches.page({ agentId: a.id })),
      schedulePages = identities.map((a) => this.store.schedules.page({ agentId: a.id }));
    const watches = watchPages.flatMap((page) => page.watches),
      schedules = schedulePages.flatMap((page) => page.schedules);
    return {
      observedAt: new Date(this.store.watches.clock()).toISOString(),
      timeZone: catalog.timeZone,
      identities,
      models: models.slice(0, 128).map((model) => modelDescriptorSchema.parse(model)),
      modelsTruncated: models.length > 128,
      gmail: gmail
        ? {
            accounts: gmail.accounts
              .slice(0, 32)
              .map(({ email, configured, watchProvider, watchOperations }) => ({
                email: z.email().parse(email),
                configured: z.boolean().parse(configured),
                watchProvider: watchProvider ?? 'google-cli',
                watchOperations: watchOperations ?? ['record', 'analyze', 'prepare'],
              })),
            problem: gmail.problem
              ? 'Inspect Gmail setup to resolve its current configuration problem'
              : null,
            visibility: 'companion-only',
          }
        : {
            accounts: [],
            problem:
              'Ask the owner for the exact source account; a Minion cannot inspect installation account metadata',
            visibility: 'withheld',
          },
      watchIntakeEnabled: catalog.watchEnabled(),
      activation: 'exact-owner-review-required',
      watches: watches.slice(0, 32).map((w) => ({
        id: w.id,
        title: w.fields.title,
        executorId: w.fields.executorId,
        status: w.status,
        revision: w.revision,
        operation: w.fields.operation,
        source: w.fields.source,
        cadenceMinutes: w.fields.cadenceMinutes,
      })),
      watchesTruncated: watches.length > 32 || watchPages.some((page) => page.nextBefore !== null),
      schedules: schedules.slice(0, 32),
      schedulesTruncated:
        schedules.length > 32 || schedulePages.some((page) => page.nextBefore !== null),
      watchSourceFormat:
        'Use source.account as the exact listed email, source.labelId (INBOX), and source.includeBody. There is no provider field: watchProvider identifies the configured route. Composio and Google CLI both support record, analyze and prepare (inline-editable reply cards). A paused retained Minion can receive an inactive proposal without being resumed. Archived checks cannot be edited or resumed. Prepare a replacement without watchId or revision; retained nonarchived checks are still reused.',
      limitations: [
        'Use the listed watchProvider and watchOperations; do not claim Composio watches are unsupported or substitute a different provider',
        'New or changed source permissions require the owner inline review; an unchanged approved paused check can resume from chat',
        'Source and timing reviews stay in the app; account configuration is not proof of live access',
        'Use exact owner-supplied account, source and timing; ask for missing information instead of inventing it',
      ],
    };
  }
  private view(row: Row) {
    const rule =
      row.kind === 'watch'
        ? this.store.watches.get(row.watch_id!)
        : this.store.schedules.get(row.schedule_id!);
    return ruleDraftSchema.parse({
      id: row.id,
      kind: row.kind,
      ruleId: rule.id,
      title: rule.fields.title,
      executorId: rule.fields.executorId,
      status: rule.status,
      revision: rule.revision,
      preparedRevision: row.prepared_revision,
      sourceAgentId: row.agent_id,
      sourceThreadId: row.thread_id,
      sourceRunId: row.run_id,
      createdAt: row.created_at,
    });
  }
  prepare(runId: string, callId: string, kind: 'watch' | 'schedule', raw: unknown) {
    const watchInput = kind === 'watch' ? prepareWatchRuleSchema.parse(raw) : undefined;
    const fields = watchInput ? watchInput.fields : prepareScheduledWorkSchema.parse(raw).fields;
    z.string().min(1).max(500).parse(callId);
    const hash = watchDigest({
      kind,
      fields,
      ...(watchInput?.watchId
        ? { watchId: watchInput.watchId, revision: watchInput.revision }
        : {}),
    });
    return this.store.db
      .transaction(() => {
        const { run, agent } = this.actor(runId);
        this.executor(runId, fields.executorId);
        const prior = this.store.db
          .prepare('SELECT * FROM app_rule_drafts WHERE run_id=? AND call_id=?')
          .get(runId, callId) as Row | undefined;
        if (prior) {
          if (prior.payload_hash !== hash)
            throw new AppError(
              409,
              'This preparation call already belongs to different exact content',
            );
          const proposal = this.view(prior);
          this.executor(runId, proposal.executorId);
          return ruleDraftAcceptedSchema.parse({ proposal, replayed: true, activated: false });
        }
        if (
          (
            this.store.db.prepare('SELECT count(*) AS n FROM app_rule_drafts').get() as {
              n: number;
            }
          ).n >= RULE_DRAFT_LIMITS.receipts
        )
          throw new AppError(429, 'Work preparation history needs owner review');
        let rule;
        if (watchInput) {
          const all = this.store.watches.matching(watchInput.fields),
            live = all.filter((w) => w.status !== 'paused');
          const candidates = live.length ? live : all;
          if (!watchInput.watchId && candidates.length > 1)
            throw new AppError(
              409,
              'Multiple checks already monitor this source. Inspect and choose the existing check ID; no additional check was created',
            );
          const existing = watchInput.watchId
            ? this.store.watches.get(watchInput.watchId)
            : candidates[0];
          if (existing) {
            this.executor(runId, existing.fields.executorId);
            if (existing.status === 'archived')
              throw new AppError(
                409,
                'This check is archived and cannot be edited. To prepare an inactive replacement, omit watchId and revision; the archived check stays unchanged.',
              );
            if (watchInput.watchId && existing.revision !== watchInput.revision)
              throw new AppError(
                409,
                'Check changed. Inspect its current revision before updating',
              );
            rule =
              watchDigest(existing.fields) === watchDigest(watchInput.fields)
                ? existing
                : this.store.watches.editInactive(
                    existing.id,
                    existing.revision,
                    watchInput.fields,
                  );
          } else rule = this.store.watches.createInactive(watchInput.fields);
        } else
          rule = this.store.schedules.create(
            {
              fields: prepareScheduledWorkSchema.parse(raw).fields,
              requestKey: stableOperationId('rule-draft:' + runId + ':' + callId),
            },
            () => {
              this.actor(runId);
            },
          ).schedule;
        const id = crypto.randomUUID(),
          at = new Date(this.store.watches.clock()).toISOString();
        this.store.db
          .prepare('INSERT INTO app_rule_drafts VALUES(?,?,?,?,?,?,?,?,?,?,?)')
          .run(
            id,
            kind,
            kind === 'watch' ? rule.id : null,
            kind === 'schedule' ? rule.id : null,
            run.id,
            run.threadId,
            agent.id,
            callId,
            hash,
            rule.revision,
            at,
          );
        const proposal = this.view(
          this.store.db.prepare('SELECT * FROM app_rule_drafts WHERE id=?').get(id) as Row,
        );
        this.store.event(
          'rule-draft.created',
          { id, kind, ruleId: rule.id, threadId: run.threadId },
          agent.id,
          run.threadId,
          run.id,
        );
        if (kind === 'watch') this.store.watches.event(rule.id);
        return ruleDraftAcceptedSchema.parse({ proposal, replayed: false, activated: false });
      })
      .immediate();
  }
  manage(runId: string, callId: string, raw: unknown) {
    const input = manageCheckSchema.parse(raw);
    z.string().min(1).max(500).parse(callId);
    const target = this.store.watches.get(input.id);
    this.executor(runId, target.fields.executorId);
    if (input.action === 'inspect') return { watch: target, replayed: false };
    if (input.action === 'update')
      return this.prepare(runId, callId, 'watch', {
        watchId: input.id,
        revision: input.revision,
        fields: input.fields,
      });
    return this.store.db
      .transaction(() => {
        this.executor(runId, this.store.watches.get(input.id).fields.executorId);
        const key = `check:${runId}:${callId}`,
          hash = watchDigest(input);
        const prior = this.store.db
          .prepare('SELECT payload_hash,target_id FROM app_mutations WHERE request_key=?')
          .get(key) as { payload_hash: string; target_id: string } | undefined;
        if (prior) {
          if (prior.payload_hash !== hash || prior.target_id !== input.id)
            throw new AppError(
              409,
              'This check control call already belongs to different exact content',
            );
          return { watch: this.store.watches.get(prior.target_id), replayed: true };
        }
        const rules = this.catalog?.rules;
        if (!rules) throw new AppError(503, 'Check controls are unavailable');
        const watch = rules.controlFromRun(
          input.id,
          input.action as 'pause' | 'resume' | 'stop' | 'revoke' | 'archive',
          input.revision!,
          () => {
            this.executor(runId, this.store.watches.get(input.id).fields.executorId);
          },
        );
        this.store.db.prepare('INSERT INTO app_mutations VALUES(?,?,?)').run(key, hash, input.id);
        return { watch, replayed: false };
      })
      .immediate();
  }
  /** Existing schedules stay canonical; resume posts their inline review card without granting execution. */
  manageSchedule(runId: string, callId: string, raw: unknown) {
    const input = manageScheduleSchema.parse(raw);
    z.string().min(1).max(500).parse(callId);
    const { agent, main } = this.actor(runId);
    const mine = (executorId: string) => {
      const executor = this.store.agent(executorId);
      return executor.id === agent.id || (agent.id === main.id && executor.parentId === main.id);
    };
    const view = (id: string) => {
      const schedule = this.store.schedules.get(id),
        row = this.store.schedules.row(id);
      return {
        id,
        revision: schedule.revision,
        title: schedule.fields.title,
        status: schedule.status,
        executor: this.store.agent(schedule.fields.executorId).name,
        timing: schedule.fields.timing,
        contextPolicy: schedule.fields.contextPolicy,
        nextAt: row.next_at,
        note: row.block_reason,
      };
    };
    if (input.action === 'list') {
      const ids = (
        this.store.db
          .prepare(
            "SELECT id,executor_id FROM app_schedules WHERE status!='archived' ORDER BY rowid DESC LIMIT 100",
          )
          .all() as { id: string; executor_id: string }[]
      )
        .filter((row) => mine(row.executor_id))
        .map((row) => row.id);
      return {
        schedules: ids.map(view),
        resume:
          'Use resume with the current ID/revision to show the existing schedule review card in this chat. Activation still requires owner approval.',
      };
    }
    const id = input.id!;
    if (!mine(this.store.schedules.get(id).fields.executorId))
      throw new AppError(
        403,
        'Manage only your own schedules, or a child Minion schedule if you are the Companion',
      );
    if (input.action === 'inspect') return { schedule: view(id) };
    if (input.action === 'resume')
      return this.store.db
        .transaction(() => {
          this.actor(runId);
          const hash = watchDigest({ kind: 'schedule-resume', id, revision: input.revision });
          const prior = this.store.db
            .prepare('SELECT * FROM app_rule_drafts WHERE run_id=? AND call_id=?')
            .get(runId, callId) as Row | undefined;
          if (prior) {
            if (prior.payload_hash !== hash)
              throw new AppError(
                409,
                'This schedule review call already belongs to different content',
              );
            return ruleDraftAcceptedSchema.parse({
              proposal: this.view(prior),
              replayed: true,
              activated: false,
            });
          }
          const schedule = this.store.schedules.get(id);
          if (schedule.revision !== input.revision)
            throw new AppError(
              409,
              'Schedule changed. Inspect its current revision before reviewing',
            );
          if (schedule.status === 'archived')
            throw new AppError(409, 'Archived schedules cannot resume');
          if (
            (
              this.store.db.prepare('SELECT count(*) AS n FROM app_rule_drafts').get() as {
                n: number;
              }
            ).n >= RULE_DRAFT_LIMITS.receipts
          )
            throw new AppError(429, 'Work preparation history needs owner review');
          const proposalId = crypto.randomUUID(),
            at = new Date(this.store.watches.clock()).toISOString();
          this.store.db
            .prepare('INSERT INTO app_rule_drafts VALUES(?,?,?,?,?,?,?,?,?,?,?)')
            .run(
              proposalId,
              'schedule',
              null,
              id,
              runId,
              this.store.run(runId).threadId,
              agent.id,
              callId,
              hash,
              schedule.revision,
              at,
            );
          this.store.event(
            'rule-draft.created',
            {
              id: proposalId,
              kind: 'schedule',
              ruleId: id,
              threadId: this.store.run(runId).threadId,
            },
            agent.id,
            this.store.run(runId).threadId,
            runId,
          );
          return ruleDraftAcceptedSchema.parse({
            proposal: this.get(proposalId),
            replayed: false,
            activated: false,
          });
        })
        .immediate();
    const control = this.catalog?.schedules;
    if (!control) throw new AppError(503, 'Schedule controls are unavailable');
    control.control(
      id,
      input.action as 'pause' | 'stop' | 'archive',
      {
        revision: input.revision!,
        requestKey: stableOperationId(`schedule-chat:${runId}:${callId}`),
      },
      () => {
        if (!mine(this.store.schedules.get(id).fields.executorId))
          throw new AppError(403, 'This schedule is outside your scope');
      },
    );
    return { schedule: view(id) };
  }
  get(id: string) {
    const row = this.store.db.prepare('SELECT * FROM app_rule_drafts WHERE id=?').get(id) as
      Row | undefined;
    if (!row) throw new AppError(404, 'Prepared work not found');
    if (this.store.minionDeletions.isDeleted(row.agent_id))
      throw new AppError(410, 'This Minion work was deleted and is no longer available');
    return this.view(row);
  }
  page(threadId: string, before?: string, ownerView = false) {
    const thread = this.store.thread(threadId),
      agent = this.store.agent(thread.agentId);
    const where =
      ownerView && thread.kind === 'main' && agent.role === 'companion'
        ? '(r.agent_id=@agent OR a.parent_id=@agent)'
        : 'r.thread_id=@thread';
    const args = { thread: threadId, agent: agent.id, before: null as number | null };
    const visible =
      'SELECT r.rowid AS n,r.* FROM app_rule_drafts r JOIN app_agents a ON a.id=r.agent_id WHERE NOT EXISTS (SELECT 1 FROM app_deleted_minions d WHERE d.agent_id=r.agent_id) AND NOT EXISTS (SELECT 1 FROM app_watches w JOIN app_deleted_minions d ON d.agent_id=w.executor_id WHERE w.id=r.watch_id) AND NOT EXISTS (SELECT 1 FROM app_schedules s JOIN app_deleted_minions d ON d.agent_id=s.executor_id WHERE s.id=r.schedule_id) AND ' +
      where;
    if (before) {
      const cursor = this.store.db
        .prepare('SELECT n FROM (' + visible + ') WHERE id=@id')
        .get({ ...args, id: before }) as { n: number } | undefined;
      if (!cursor) throw new AppError(400, 'Prepared-work cursor belongs to another conversation');
      args.before = cursor.n;
    }
    const rows = this.store.db
      .prepare(
        'WITH visible AS (' +
          visible +
          '), latest AS (SELECT max(n) AS n FROM visible GROUP BY kind,COALESCE(watch_id,schedule_id)) SELECT * FROM visible WHERE n IN (SELECT n FROM latest) AND (@before IS NULL OR n<@before) ORDER BY n DESC LIMIT @limit',
      )
      .all({ ...args, limit: RULE_DRAFT_LIMITS.page + 1 }) as Row[];
    return ruleDraftPageSchema.parse({
      threadId,
      drafts: rows.slice(0, RULE_DRAFT_LIMITS.page).map((row) => this.view(row)),
      nextBefore: rows.length > RULE_DRAFT_LIMITS.page ? rows[RULE_DRAFT_LIMITS.page - 1].id : null,
    });
  }
}
