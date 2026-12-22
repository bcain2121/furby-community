import type { OwnerEnvironmentAdapter, OwnerOperationPrincipal } from './owner-tool-operation-contracts.js';
import { stableOperationId } from './access.js';
import crypto from 'node:crypto';
import { z } from 'zod';
import type { AppStore } from './store.js';
import { AppError } from './errors.js';
import { EnvironmentKey } from './environment-key.js';
import { canPresentChatAction } from './chat-action-scope.js';
import {
  ENVIRONMENT_LIMITS,
  environmentSetupFieldsSchema,
  writeEnvironmentSchema,
  removeEnvironmentSchema,
  shareEnvironmentSchema,
} from './environment-contracts.js';

interface Entry {
  id: string;
  agent_id: string;
  name: string;
  label: string;
  revision: number;
  status: 'saved' | 'removed';
  sealed: Buffer | null;
  created_at: string;
  updated_at: string;
}
interface Setup {
  id: string;
  agent_id: string;
  requested_by: string;
  thread_id: string;
  run_id: string;
  call_id: string;
  name: string;
  label: string;
  purpose: string;
  status: 'pending' | 'fulfilled' | 'dismissed';
  entry_id: string | null;
  created_at: string;
  updated_at: string;
}
interface Receipt {
  request_key: string;
  device_id: string;
  agent_id: string;
  entry_id: string;
  operation: 'save' | 'remove' | 'share' | 'unshare';
  recipient_id: string | null;
  accepted_revision: number;
  payload_hash: string;
  created_at: string;
}
const timestamp = () => new Date().toISOString();
const entryView = (row: Entry, sharedWith: string[]) => ({
  id: row.id,
  agentId: row.agent_id,
  name: row.name,
  label: row.label,
  revision: row.revision,
  status: row.status,
  masked: '••••••••' as const,
  sharedWith,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});
const setupView = (row: Setup) => ({
  id: row.id,
  agentId: row.agent_id,
  requestedBy: row.requested_by,
  threadId: row.thread_id,
  runId: row.run_id,
  name: row.name,
  label: row.label,
  purpose: row.purpose,
  status: row.status,
  entryId: row.entry_id,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});
const receiptView = (row: Receipt) => ({
  requestKey: row.request_key,
  entryId: row.entry_id,
  agentId: row.agent_id,
  operation: row.operation,
  recipientId: row.recipient_id,
  acceptedRevision: row.accepted_revision,
  createdAt: row.created_at,
});

/** Secret values have no read API and never enter normal events, snapshots, model tools or setup receipts. */
export class AppEnvironment {
  private readonly key: EnvironmentKey;
  constructor(private readonly store: AppStore) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS app_environment_entries(
      id TEXT PRIMARY KEY,agent_id TEXT NOT NULL REFERENCES app_agents(id),name TEXT NOT NULL,label TEXT NOT NULL,revision INTEGER NOT NULL,
      status TEXT NOT NULL,sealed BLOB,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS app_environment_names ON app_environment_entries(agent_id,name) WHERE status='saved';
      CREATE TABLE IF NOT EXISTS app_environment_receipts(request_key TEXT PRIMARY KEY,device_id TEXT NOT NULL REFERENCES app_devices(id),agent_id TEXT NOT NULL REFERENCES app_agents(id),
      entry_id TEXT NOT NULL REFERENCES app_environment_entries(id),operation TEXT NOT NULL,recipient_id TEXT REFERENCES app_agents(id),accepted_revision INTEGER NOT NULL,payload_hash TEXT NOT NULL,created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS app_environment_grants(entry_id TEXT NOT NULL REFERENCES app_environment_entries(id),agent_id TEXT NOT NULL REFERENCES app_agents(id),status TEXT NOT NULL,revision INTEGER NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(entry_id,agent_id));
      CREATE TABLE IF NOT EXISTS app_environment_allocations(run_id TEXT NOT NULL REFERENCES app_runs(id),call_id TEXT NOT NULL,payload_hash TEXT NOT NULL,entry_id TEXT NOT NULL REFERENCES app_environment_entries(id),recipient_id TEXT NOT NULL REFERENCES app_agents(id),entry_revision INTEGER NOT NULL,enabled INTEGER NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(run_id,call_id));
      CREATE TABLE IF NOT EXISTS app_environment_abandoned(request_key TEXT PRIMARY KEY,device_id TEXT NOT NULL REFERENCES app_devices(id),created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS app_environment_setups(id TEXT PRIMARY KEY,agent_id TEXT NOT NULL REFERENCES app_agents(id),requested_by TEXT NOT NULL REFERENCES app_agents(id),
      thread_id TEXT NOT NULL REFERENCES app_threads(id),run_id TEXT NOT NULL REFERENCES app_runs(id),call_id TEXT NOT NULL,name TEXT NOT NULL,label TEXT NOT NULL,purpose TEXT NOT NULL,
      status TEXT NOT NULL,entry_id TEXT REFERENCES app_environment_entries(id),created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(run_id,call_id));`);
    if (
      !(
        store.db.prepare('PRAGMA table_info(app_environment_receipts)').all() as { name: string }[]
      ).some((row) => row.name === 'recipient_id')
    )
      store.db.exec(
        'ALTER TABLE app_environment_receipts ADD COLUMN recipient_id TEXT REFERENCES app_agents(id)',
      );
    this.key = new EnvironmentKey(
      store.root,
      () => !!store.db.prepare('SELECT 1 FROM app_environment_receipts LIMIT 1').get(),
    );
  }
  private entry(id: string) {
    const row = this.store.db
      .prepare('SELECT * FROM app_environment_entries WHERE id=?')
      .get(id) as Entry | undefined;
    if (!row) throw new AppError(404, 'Service key was not found');
    return row;
  }
  private setup(id: string) {
    const row = this.store.db.prepare('SELECT * FROM app_environment_setups WHERE id=?').get(id) as
      Setup | undefined;
    if (!row) throw new AppError(404, 'Protected key setup was not found');
    return row;
  }
  setupForChat(threadId: string, id: string) {
    const row = this.setup(id);
    const run = this.store.run(row.run_id),
      target = this.store.thread(threadId);
    if (
      !(target.kind === 'main' && target.agentId === row.agent_id) &&
      !canPresentChatAction(this.store, threadId, row.thread_id, run.agentId)
    )
      throw new AppError(404, 'Protected setup is outside this conversation');
    return setupView(row);
  }
  private activeAgent(id: string) {
    const agent = this.store.agent(id);
    if (agent.status !== 'active')
      throw new AppError(409, 'Activate this identity before changing its service keys');
    return agent;
  }
  private device(id: string) {
    const device = this.store.device(id);
    if (device.status !== 'active' || device.expiresAt <= Date.now())
      throw new AppError(401, 'This phone no longer has access');
  }
  private event(agentId: string) {
    this.store.event('environment.updated', { agentId }, agentId);
  }
  private owner() {
    const owner = this.store.agents().find((agent) => agent.role === 'companion');
    if (!owner) throw new AppError(409, 'Main Companion setup is required');
    return owner;
  }
  private ownerOnly(agentId: string, active = true) {
    const owner = this.owner();
    if (owner.id !== agentId)
      throw new AppError(
        403,
        'Service keys belong to the main Companion; Minions receive only delegated access',
      );
    return active ? this.activeAgent(owner.id) : owner;
  }
  private recipient(agentId: string, active = true) {
    const owner = this.ownerOnly(this.owner().id, active);
    const recipient = active ? this.activeAgent(agentId) : this.store.agent(agentId);
    if (recipient.role !== 'minion' || recipient.parentId !== owner.id)
      throw new AppError(403, 'Share a Companion key only with its own Minion');
    return recipient;
  }
  private sharedWith(id: string) {
    return (
      this.store.db
        .prepare("SELECT agent_id FROM app_environment_grants WHERE entry_id=? AND status='active'")
        .all(id) as { agent_id: string }[]
    ).map((row) => row.agent_id);
  }
  catalog(agentId: string) {
    const agent = this.store.agent(agentId);
    const owner = this.owner();
    const root = agent.id === owner.id;
    const rows = (
      root
        ? this.store.db
            .prepare(
              "SELECT * FROM app_environment_entries WHERE agent_id=? AND status='saved' ORDER BY name",
            )
            .all(owner.id)
        : this.store.db
            .prepare(
              "SELECT e.* FROM app_environment_entries e JOIN app_environment_grants g ON e.id=g.entry_id WHERE e.agent_id=? AND g.agent_id=? AND g.status='active' AND e.status='saved' ORDER BY e.name",
            )
            .all(owner.id, agent.id)
    ) as Entry[];
    return {
      agentId,
      ownerAgentId: owner.id,
      entries: rows.map((row) => entryView(row, root ? this.sharedWith(row.id) : [agentId])),
      ownerChoices: [] as ReturnType<typeof entryView>[],
      requests: (root
        ? this.store.db
            .prepare(
              "SELECT * FROM app_environment_setups WHERE status='pending' ORDER BY rowid DESC LIMIT 64",
            )
            .all()
        : (this.store.db
            .prepare(
              "SELECT * FROM app_environment_setups WHERE agent_id=? AND status='pending' ORDER BY rowid DESC LIMIT 64",
            )
            .all(agentId) as Setup[])
      ).map((row) => setupView(row as Setup)),
      usage: root ? ('interactive-companion-shell' as const) : ('scoped-tools-only' as const),
      limits: {
        entriesPerAgent: ENVIRONMENT_LIMITS.entriesPerAgent,
        valueBytes: ENVIRONMENT_LIMITS.valueBytes,
        selectedKeys: ENVIRONMENT_LIMITS.selectedKeys,
      },
    };
  }
  /** Paired owner UI may choose any Companion key; this extra catalog is never returned by a Minion model tool. */
  catalogForOwner(agentId: string) {
    const catalog = this.catalog(agentId);
    return {
      ...catalog,
      ownerChoices:
        agentId === catalog.ownerAgentId ? [] : this.catalog(catalog.ownerAgentId).entries,
    };
  }
  receipt(requestKey: string, deviceId: string) {
    this.device(deviceId);
    const row = this.store.db
      .prepare('SELECT * FROM app_environment_receipts WHERE request_key=?')
      .get(requestKey) as Receipt | undefined;
    if (!row || row.device_id !== deviceId)
      throw new AppError(404, 'No accepted key change was found for this phone');
    return receiptView(row);
  }
  private replay(deviceId: string, requestKey: string, payloadHash: string) {
    const row = this.store.db
      .prepare('SELECT * FROM app_environment_receipts WHERE request_key=?')
      .get(requestKey) as Receipt | undefined;
    if (!row) return;
    if (row.device_id !== deviceId || row.payload_hash !== payloadHash)
      throw new AppError(
        409,
        'This key-change request was already used; recover its original receipt',
      );
    return receiptView(row);
  }
  private receiptCapacity() {
    if (
      (
        this.store.db.prepare('SELECT count(*) AS n FROM app_environment_receipts').get() as {
          n: number;
        }
      ).n >= ENVIRONMENT_LIMITS.receipts
    )
      throw new AppError(
        429,
        'Service-key receipt storage is full; retain its history before continuing',
      );
  }
  private notAbandoned(requestKey: string) {
    if (
      this.store.db
        .prepare('SELECT 1 FROM app_environment_abandoned WHERE request_key=?')
        .get(requestKey)
    )
      throw new AppError(409, 'This key-change request was abandoned and cannot be applied');
  }
  abandon(requestKey: string, deviceId: string) {
    this.device(deviceId);
    return this.store.db
      .transaction(() => {
        const accepted = this.store.db
          .prepare('SELECT * FROM app_environment_receipts WHERE request_key=?')
          .get(requestKey) as Receipt | undefined;
        if (accepted) {
          if (accepted.device_id !== deviceId)
            throw new AppError(404, 'No key change was found for this phone');
          return { status: 'accepted' as const, requestKey, receipt: receiptView(accepted) };
        }
        const old = this.store.db
          .prepare('SELECT device_id FROM app_environment_abandoned WHERE request_key=?')
          .get(requestKey) as { device_id: string } | undefined;
        if (old && old.device_id !== deviceId)
          throw new AppError(404, 'No key change was found for this phone');
        if (!old) {
          if (
            (
              this.store.db
                .prepare('SELECT count(*) AS n FROM app_environment_abandoned')
                .get() as { n: number }
            ).n >= ENVIRONMENT_LIMITS.receipts
          )
            throw new AppError(429, 'Key-change recovery history is full');
          this.store.db
            .prepare('INSERT INTO app_environment_abandoned VALUES(?,?,?)')
            .run(requestKey, deviceId, timestamp());
        }
        return { status: 'abandoned' as const, requestKey, receipt: null };
      })
      .immediate();
  }
  save(agentId: string, id: string, deviceId: string, raw: z.input<typeof writeEnvironmentSchema>) {
    const input = writeEnvironmentSchema.parse(raw);
    this.device(deviceId);
    const owner = this.ownerOnly(this.owner().id);
    const target = this.activeAgent(agentId);
    z.uuid().parse(id);
    this.notAbandoned(input.requestKey);
    const recipientId = target.id === owner.id ? input.shareWithAgentId : target.id;
    if (target.id !== owner.id) {
      this.recipient(target.id);
      if (input.shareWithAgentId && input.shareWithAgentId !== target.id)
        throw new AppError(403, 'A Minion key entry cannot share access with another Minion');
    }
    const hash = this.key.hash(JSON.stringify({ agentId, id, deviceId, input }));
    return this.store.db.transaction(() => {
      this.device(deviceId);
      const replay = this.replay(deviceId, input.requestKey, hash);
      if (replay) return replay;
      this.notAbandoned(input.requestKey);
      this.ownerOnly(owner.id);
      this.receiptCapacity();
      const old = this.store.db
        .prepare('SELECT * FROM app_environment_entries WHERE id=?')
        .get(id) as Entry | undefined;
      if (
        (old &&
          (old.agent_id !== owner.id ||
            old.status !== 'saved' ||
            old.revision !== input.revision)) ||
        (!old && input.revision !== 0)
      )
        throw new AppError(
          409,
          'This key changed elsewhere. Refresh and review it before replacing its value',
        );
      if (old && target.id !== owner.id && !this.sharedWith(id).includes(target.id))
        throw new AppError(
          403,
          'Share this existing key from the Companion settings before editing it through a Minion',
        );
      if (old && old.name !== input.name)
        throw new AppError(
          409,
          'Replace a saved key with the same variable name, or remove it and create a different one',
        );
      if (
        this.store.db
          .prepare(
            "SELECT id FROM app_environment_entries WHERE agent_id=? AND name=? AND status='saved' AND id!=?",
          )
          .get(owner.id, input.name, id)
      )
        throw new AppError(
          409,
          'This identity already has that variable; replace its saved key instead',
        );
      if (!old) {
        if (
          (
            this.store.db
              .prepare(
                "SELECT count(*) AS n FROM app_environment_entries WHERE agent_id=? AND status='saved'",
              )
              .get(owner.id) as { n: number }
          ).n >= ENVIRONMENT_LIMITS.entriesPerAgent
        )
          throw new AppError(429, 'Remove an unused key before adding another');
        if (
          (
            this.store.db.prepare('SELECT count(*) AS n FROM app_environment_entries').get() as {
              n: number;
            }
          ).n >= ENVIRONMENT_LIMITS.retained
        )
          throw new AppError(429, 'Retained service-key history is full');
      }
      if (recipientId) this.recipient(recipientId);
      if (input.setupRequestId) {
        const setup = this.setup(input.setupRequestId);
        if (
          setup.agent_id !== (recipientId ?? owner.id) ||
          setup.name !== input.name ||
          setup.status !== 'pending'
        )
          throw new AppError(409, 'This protected setup changed. Return to its current request');
      }
      const revision = (old?.revision ?? 0) + 1;
      const at = timestamp();
      const sealed = this.key.seal(
        input.value,
        `${this.store.installationId}:${owner.id}:${id}:${input.name}:${revision}`,
      );
      if (old)
        this.store.db
          .prepare(
            'UPDATE app_environment_entries SET label=?,revision=?,sealed=?,updated_at=? WHERE id=?',
          )
          .run(input.label, revision, sealed, at, id);
      else
        this.store.db
          .prepare("INSERT INTO app_environment_entries VALUES(?,?,?,?,?,'saved',?,?,?)")
          .run(id, owner.id, input.name, input.label, revision, sealed, at, at);
      const pendingOwnerOrExplicitSetups = this.store.db
        .prepare(
          `SELECT id,thread_id,name FROM app_environment_setups WHERE status='pending'
           AND ((agent_id=? AND name=?) OR (? IS NOT NULL AND id=? AND (? IS NULL OR agent_id!=?)))`,
        )
        .all(owner.id, input.name, input.setupRequestId ?? null, input.setupRequestId ?? null, recipientId ?? null, recipientId ?? null) as {
        id: string;
        thread_id: string;
        name: string;
      }[];
      if (recipientId) this.setGrant(id, recipientId, true);
      this.store.db
        .prepare(
          "UPDATE app_environment_setups SET status='fulfilled',entry_id=?,updated_at=? WHERE agent_id=? AND name=? AND status='pending'",
        )
        .run(id, at, owner.id, input.name);
      if (input.setupRequestId)
        this.store.db
          .prepare(
            "UPDATE app_environment_setups SET status='fulfilled',entry_id=?,updated_at=? WHERE id=?",
          )
          .run(id, at, input.setupRequestId);
      for (const setup of pendingOwnerOrExplicitSetups) {
        if (this.store.thread(setup.thread_id).kind === 'task') {
          this.store.resumeTaskFromOwnerGate(
            setup.thread_id,
            `Owner fulfilled protected service key ${setup.name}. Continue your task.`,
            stableOperationId(`env-setup-resume:${setup.id}:fulfilled`),
            undefined,
          );
        }
      }
      this.store.db
        .prepare(
          "INSERT INTO app_environment_receipts(request_key,device_id,agent_id,entry_id,operation,recipient_id,accepted_revision,payload_hash,created_at) VALUES(?,?,?,?,'save',?,?,?,?)",
        )
        .run(input.requestKey, deviceId, owner.id, id, recipientId ?? null, revision, hash, at);
      this.event(owner.id);
      if (recipientId) this.event(recipientId);
      return this.receipt(input.requestKey, deviceId);
    })();
  }
  remove(
    agentId: string,
    id: string,
    deviceId: string,
    raw: z.input<typeof removeEnvironmentSchema>,
  ) {
    const input = removeEnvironmentSchema.parse(raw);
    this.device(deviceId);
    const hash = crypto
      .createHash('sha256')
      .update(JSON.stringify({ agentId, id, deviceId, operation: 'remove', input }))
      .digest('hex');
    return this.store.db.transaction(() => {
      this.device(deviceId);
      const replay = this.replay(deviceId, input.requestKey, hash);
      if (replay) return replay;
      this.notAbandoned(input.requestKey);
      this.ownerOnly(agentId, false);
      this.receiptCapacity();
      const old = this.entry(id);
      if (old.agent_id !== agentId || old.status !== 'saved' || old.revision !== input.revision)
        throw new AppError(409, 'This key changed elsewhere. Refresh and review its removal');
      const revision = old.revision + 1;
      const at = timestamp();
      this.store.db
        .prepare(
          "UPDATE app_environment_entries SET status='removed',sealed=NULL,revision=?,updated_at=? WHERE id=?",
        )
        .run(revision, at, id);
      this.store.db
        .prepare(
          "INSERT INTO app_environment_receipts(request_key,device_id,agent_id,entry_id,operation,recipient_id,accepted_revision,payload_hash,created_at) VALUES(?,?,?,?,'remove',NULL,?,?,?)",
        )
        .run(input.requestKey, deviceId, agentId, id, revision, hash, at);
      this.store.db
        .prepare(
          "UPDATE app_environment_grants SET status='revoked',revision=revision+1,updated_at=? WHERE entry_id=? AND status='active'",
        )
        .run(at, id);
      this.event(agentId);
      return this.receipt(input.requestKey, deviceId);
    })();
  }
  request(
    runId: string,
    callId: string,
    target: string | undefined,
    raw: z.input<typeof environmentSetupFieldsSchema>,
  ) {
    const fields = environmentSetupFieldsSchema.parse(raw);
    const run = this.store.run(runId);
    this.store.claims.assertWorker(runId);
    if (run.status !== 'running' || run.origin === 'return' || this.store.peers.workForRun(run.id))
      throw new AppError(403, 'This context cannot request private service-key setup');
    const actor = this.activeAgent(run.agentId);
    const agent = this.activeAgent(target ?? actor.id);
    if (agent.id !== actor.id && (actor.role !== 'companion' || agent.parentId !== actor.id))
      throw new AppError(403, 'This identity cannot configure another identity’s service keys');
    return this.store.db.transaction(() => {
      const old = this.store.db
        .prepare('SELECT * FROM app_environment_setups WHERE run_id=? AND call_id=?')
        .get(runId, callId) as Setup | undefined;
      if (old) {
        if (
          old.agent_id !== agent.id ||
          old.name !== fields.name ||
          old.label !== fields.label ||
          old.purpose !== fields.purpose
        )
          throw new AppError(409, 'This protected setup call was already used');
        return setupView(old);
      }
      if (
        (
          this.store.db.prepare('SELECT count(*) AS n FROM app_environment_setups').get() as {
            n: number;
          }
        ).n >= ENVIRONMENT_LIMITS.requests
      )
        throw new AppError(429, 'Protected key setup history is full');
      if (
        (
          this.store.db
            .prepare(
              "SELECT count(*) AS n FROM app_environment_setups WHERE agent_id=? AND status='pending'",
            )
            .get(agent.id) as { n: number }
        ).n >= 64
      )
        throw new AppError(429, 'Resolve this identity’s pending key requests first');
      const existing = this.catalog(agent.id).entries.find((entry) => entry.name === fields.name);
      const id = crypto.randomUUID();
      const at = timestamp();
      this.store.db
        .prepare('INSERT INTO app_environment_setups VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(
          id,
          agent.id,
          actor.id,
          run.threadId,
          run.id,
          callId,
          fields.name,
          fields.label,
          fields.purpose,
          existing ? 'fulfilled' : 'pending',
          existing?.id ?? null,
          at,
          at,
        );
      this.event(agent.id);
      return setupView(this.setup(id));
    })();
  }
  dismiss(id: string, agentId: string) {
    const old = this.setup(id);
    if (old.agent_id !== agentId) throw new AppError(404, 'Protected setup was not found');
    if (old.status === 'pending') {
      this.store.db
        .prepare(
          "UPDATE app_environment_setups SET status='dismissed',updated_at=? WHERE id=? AND status='pending'",
        )
        .run(timestamp(), id);
      if (this.store.thread(old.thread_id).kind === 'task') {
        this.store.resumeTaskFromOwnerGate(
          old.thread_id,
          `Owner dismissed protected service key request for ${old.name}. Continue without that key or report what remains blocked.`,
          stableOperationId(`env-setup-resume:${id}:dismissed`),
        );
      }
      this.event(agentId);
    }
    return setupView(this.setup(id));
  }
  forRun(runId: string, target?: string) {
    const run = this.store.run(runId);
    this.store.claims.assertWorker(run.id);
    const actor = this.activeAgent(run.agentId);
    const agent = this.store.agent(target ?? actor.id);
    if (
      run.status !== 'running' ||
      run.origin === 'return' ||
      this.store.peers.workForRun(run.id) ||
      (agent.id !== actor.id && (actor.role !== 'companion' || agent.parentId !== actor.id))
    )
      throw new AppError(403, 'These service-key names are outside the current scope');
    return this.catalog(agent.id);
  }
  private setGrant(entryId: string, agentId: string, enabled: boolean) {
    this.store.db
      .prepare(
        'INSERT INTO app_environment_grants VALUES(?,?,?,?,?,?) ON CONFLICT(entry_id,agent_id) DO UPDATE SET status=excluded.status,revision=app_environment_grants.revision+1,updated_at=excluded.updated_at',
      )
      .run(entryId, agentId, enabled ? 'active' : 'revoked', 1, timestamp(), timestamp());
    if (enabled) {
      const entryName = this.entry(entryId).name;
      const pendingAgentSetups = this.store.db
        .prepare(
          "SELECT id,thread_id,name FROM app_environment_setups WHERE agent_id=? AND name=? AND status='pending'",
        )
        .all(agentId, entryName) as { id: string; thread_id: string; name: string }[];
      this.store.db
        .prepare(
          "UPDATE app_environment_setups SET status='fulfilled',entry_id=?,updated_at=? WHERE agent_id=? AND name=? AND status='pending'",
        )
        .run(entryId, timestamp(), agentId, entryName);
      for (const setup of pendingAgentSetups) {
        if (this.store.thread(setup.thread_id).kind === 'task') {
          this.store.resumeTaskFromOwnerGate(
            setup.thread_id,
            `Owner fulfilled protected service key ${setup.name}. Continue your task.`,
            stableOperationId(`env-setup-resume:${setup.id}:fulfilled`),
            undefined,
          );
        }
      }
    }
  }
  share(
    ownerId: string,
    entryId: string,
    deviceId: string,
    raw: z.input<typeof shareEnvironmentSchema>,
    enabled = true,
  ) {
    const input = shareEnvironmentSchema.parse(raw);
    this.device(deviceId);
    this.ownerOnly(ownerId, enabled);
    const recipient = this.recipient(input.agentId, enabled);
    const hash = crypto
      .createHash('sha256')
      .update(JSON.stringify({ ownerId, entryId, deviceId, input, enabled }))
      .digest('hex');
    return this.store.db.transaction(() => {
      this.device(deviceId);
      const prior = this.replay(deviceId, input.requestKey, hash);
      if (prior) return prior;
      this.notAbandoned(input.requestKey);
      this.receiptCapacity();
      const entry = this.entry(entryId);
      if (
        entry.agent_id !== ownerId ||
        entry.status !== 'saved' ||
        entry.revision !== input.revision
      )
        throw new AppError(
          409,
          'The Companion key changed; refresh before sharing or withdrawing access',
        );
      this.setGrant(entryId, recipient.id, enabled);
      const at = timestamp();
      this.store.db
        .prepare(
          'INSERT INTO app_environment_receipts(request_key,device_id,agent_id,entry_id,operation,recipient_id,accepted_revision,payload_hash,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
        )
        .run(
          input.requestKey,
          deviceId,
          ownerId,
          entryId,
          enabled ? 'share' : 'unshare',
          recipient.id,
          entry.revision,
          hash,
          at,
        );
      this.event(ownerId);
      this.event(recipient.id);
      return this.receipt(input.requestKey, deviceId);
    })();
  }
  shareFromRun(
    runId: string,
    callId: string,
    entryId: string,
    agentId: string,
    revision: number,
    enabled: boolean,
  ) {
    const run = this.store.run(runId);
    this.store.claims.assertWorker(runId);
    this.ownerOnly(run.agentId);
    if (
      run.status !== 'running' ||
      run.origin !== 'owner' ||
      this.store.thread(run.threadId).kind !== 'main' ||
      this.store.peers.workForRun(run.id)
    )
      throw new AppError(
        403,
        'Only the active main Companion conversation can delegate service-key access',
      );
    const payloadHash = crypto
      .createHash('sha256')
      .update(JSON.stringify({ entryId, agentId, revision, enabled }))
      .digest('hex');
    return this.store.db.transaction(() => {
      const prior = this.store.db
        .prepare(
          'SELECT payload_hash FROM app_environment_allocations WHERE run_id=? AND call_id=?',
        )
        .get(runId, callId) as { payload_hash: string } | undefined;
      if (prior) {
        if (prior.payload_hash !== payloadHash)
          throw new AppError(409, 'This delegation call was already used');
        return {
          entryId,
          agentId,
          shared: enabled,
          revision,
          replayed: true,
          currentlyShared:
            this.entry(entryId).status === 'saved' && this.sharedWith(entryId).includes(agentId),
        };
      }
      this.recipient(agentId, enabled);
      const entry = this.entry(entryId);
      if (entry.agent_id !== run.agentId || entry.status !== 'saved' || entry.revision !== revision)
        throw new AppError(409, 'The Companion key changed; refresh its metadata first');
      if (
        (
          this.store.db.prepare('SELECT count(*) AS n FROM app_environment_allocations').get() as {
            n: number;
          }
        ).n >= ENVIRONMENT_LIMITS.receipts
      )
        throw new AppError(429, 'Service-key delegation history is full');
      const current = this.sharedWith(entryId).includes(agentId);
      if (current !== enabled) {
        this.setGrant(entryId, agentId, enabled);
        this.event(run.agentId);
        this.event(agentId);
      }
      this.store.db
        .prepare('INSERT INTO app_environment_allocations VALUES(?,?,?,?,?,?,?,?)')
        .run(runId, callId, payloadHash, entryId, agentId, revision, enabled ? 1 : 0, timestamp());
      return {
        entryId,
        agentId,
        shared: enabled,
        revision,
        replayed: false,
        currentlyShared: enabled,
      };
    })();
  }
  /** Internal consumer boundary. No value-returning model tool or HTTP route calls this method. */
  forConsumer(runId: string, ids: string[]) {
    const run = this.store.run(runId);
    this.store.claims.assertWorker(run.id);
    const agent = this.activeAgent(run.agentId);
    const owner = this.activeAgent(this.owner().id);
    if (run.status !== 'running' || run.origin === 'return' || this.store.peers.workForRun(run.id))
      throw new AppError(403, 'This context cannot consume service keys');
    if (ids.length > ENVIRONMENT_LIMITS.selectedKeys || new Set(ids).size !== ids.length)
      throw new AppError(400, 'Choose a bounded set of distinct saved service keys');
    return Object.fromEntries(
      ids.map((id) => {
        const row = this.entry(id);
        if (
          row.agent_id !== owner.id ||
          row.status !== 'saved' ||
          !row.sealed ||
          (agent.id !== owner.id && !this.sharedWith(id).includes(agent.id))
        )
          throw new AppError(403, 'This saved key is unavailable to the current identity');
        return [
          row.name,
          this.key.open(
            row.sealed,
            `${this.store.installationId}:${row.agent_id}:${row.id}:${row.name}:${row.revision}`,
          ),
        ];
      }),
    );
  }
  /** Internal application adapter access; never returned through HTTP, model tools, logs or Minion key exports. */
  composioProjectCredential() {
    const owner = this.ownerOnly(this.owner().id);
    const row = this.store.db
      .prepare(
        "SELECT * FROM app_environment_entries WHERE agent_id=? AND name='COMPOSIO_API_KEY' AND status='saved'",
      )
      .get(owner.id) as Entry | undefined;
    if (!row?.sealed) return undefined;
    return {
      id: row.id,
      revision: row.revision,
      value: this.key.open(
        row.sealed,
        `${this.store.installationId}:${row.agent_id}:${row.id}:${row.name}:${row.revision}`,
      ),
    };
  }
  /** Metadata-only Companion COMPOSIO_API_KEY lookup (never unseals key bytes during request/decision validation). */
  composioProjectCredentialMetadata() {
    const owner = this.ownerOnly(this.owner().id);
    const row = this.store.db
      .prepare(
        "SELECT id,revision,sealed FROM app_environment_entries WHERE agent_id=? AND name='COMPOSIO_API_KEY' AND status='saved'",
      )
      .get(owner.id) as { id: string; revision: number; sealed: Buffer | null } | undefined;
    if (!row?.sealed) return undefined;
    return {
      id: row.id,
      revision: row.revision,
    };
  }
  /** Trusted owner-operation environment adapter: validates & resolves only explicitly approved Companion keys. */
  createOwnerEnvironmentAdapter(): OwnerEnvironmentAdapter {
    const verifyPrincipal = (principal: OwnerOperationPrincipal) => {
      this.device(principal.actorId);
      if (principal.decision !== 'approve')
        throw new AppError(403, 'Owner environment access requires an approved capability decision');
      if (
        !this.store.db
          .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='app_task_capability_requests'")
          .get()
      )
        throw new AppError(403, 'Capability approval custody table is unavailable');
      const row = this.store.db
        .prepare(
          `SELECT id FROM app_task_capability_requests
           WHERE decision_actor_id=? AND decision_key=? AND decision_choice='approve' AND grant_key=? AND integrity_blocked=0`,
        )
        .get(principal.actorId, principal.requestKey, principal.operationKey);
      if (!row)
        throw new AppError(403, 'Durable owner approval custody was not found for this operation');
    };
    const validate = (references: { entryId: string; revision: number }[]) => {
      if (
        references.length > ENVIRONMENT_LIMITS.selectedKeys ||
        new Set(references.map((r) => r.entryId)).size !== references.length
      )
        throw new AppError(400, 'Choose a bounded set of distinct saved service keys');
      const owner = this.activeAgent(this.owner().id);
      for (const ref of references) {
        const row = this.entry(ref.entryId);
        if (row.agent_id !== owner.id || row.status !== 'saved' || !row.sealed)
          throw new AppError(409, 'Selected service key is unavailable on the Companion');
        if (row.revision !== ref.revision)
          throw new AppError(409, 'Selected service key revision changed since review');
      }
    };
    return {
      validate,
      resolve: (references, principal) => {
        verifyPrincipal(principal);
        validate(references);
        const owner = this.activeAgent(this.owner().id);
        return Object.fromEntries(
          references.map((ref) => {
            const row = this.entry(ref.entryId);
            if (row.agent_id !== owner.id || row.status !== 'saved' || !row.sealed || row.revision !== ref.revision)
              throw new AppError(409, 'Selected service key changed before dispatch');
            return [
              row.name,
              this.key.open(
                row.sealed,
                `${this.store.installationId}:${row.agent_id}:${row.id}:${row.name}:${row.revision}`,
              ),
            ];
          }),
        );
      },
    };
  }
  /** Only the existing owner interactive shell can consume explicitly selected keys. This grants no new shell to Minions/tasks. */
  forShell(runId: string, ids: string[]) {
    const run = this.store.run(runId);
    this.store.claims.assertWorker(run.id);
    const agent = this.activeAgent(run.agentId);
    if (
      agent.role !== 'companion' ||
      run.origin !== 'owner' ||
      this.store.thread(run.threadId).kind !== 'main'
    )
      throw new AppError(
        403,
        'Service-key shell use requires the owner’s main Companion coding conversation',
      );
    return this.forConsumer(runId, ids);
  }
}
