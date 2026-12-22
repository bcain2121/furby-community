import crypto from 'node:crypto';
import type { z } from 'zod';
import { AppError, AppStore, now, uuid } from './store.js';
import {
  accessSchema,
  createAccessSchema,
  delegateAccessSchema,
  updateAccessSchema,
  workspacePath,
  WORKSPACE_LIMITS,
} from './access-contracts.js';

export type AccessGrant = z.infer<typeof accessSchema>;
type GrantRow = {
  id: string;
  agent_id: string;
  resource_agent_id: string;
  parent_id: string | null;
  issued_by: string;
  path: string;
  scope: 'file' | 'directory';
  operations_json: string;
  max_bytes: number;
  expires_at: number | null;
  delegable_json: string;
  status: string;
  revision: number;
  created_at: string;
  updated_at: string;
};
export const stableOperationId = (value: string) => {
  const b = crypto.createHash('sha256').update(value).digest().subarray(0, 16);
  b[6] = (b[6] & 15) | 64;
  b[8] = (b[8] & 63) | 128;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};
const hash = (v: unknown) => crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex');
const covers = (grant: { path: string; scope: string }, path: string) =>
  path === grant.path ||
  (grant.scope === 'directory' && (grant.path === '.' || path.startsWith(grant.path + '/')));

/** Owner envelopes and subordinate grants are separate records, intersected again at every effect. */
export class WorkspaceAccess {
  constructor(readonly store: AppStore) {}
  private row(id: string): GrantRow {
    const row = this.store.db.prepare('SELECT * FROM app_access_grants WHERE id=?').get(id) as
      GrantRow | undefined;
    if (!row) throw new AppError(404, 'Access grant not found');
    return row;
  }
  get(id: string): AccessGrant {
    const r = this.row(id);
    let grant: AccessGrant = {
      id: r.id,
      agentId: r.agent_id,
      resourceAgentId: r.resource_agent_id,
      parentId: r.parent_id,
      path: r.path,
      scope: r.scope,
      operations: JSON.parse(r.operations_json),
      maxBytes: r.max_bytes,
      expiresAt: r.expires_at,
      delegableTo: JSON.parse(r.delegable_json),
      status: r.status === 'revoked' ? 'revoked' : 'active',
      revision: r.revision,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
    if (r.parent_id) {
      const parent = this.get(r.parent_id);
      if (grant.status === 'active') {
        if (
          parent.parentId ||
          parent.resourceAgentId !== grant.resourceAgentId ||
          !parent.delegableTo.includes(grant.agentId)
        )
          grant.status = 'out_of_scope';
        else if (parent.status !== 'active') grant.status = parent.status;
      }
      grant.operations = grant.operations.filter((op) => parent.operations.includes(op));
      grant.maxBytes = Math.min(grant.maxBytes, parent.maxBytes);
      grant.expiresAt =
        grant.expiresAt === null
          ? parent.expiresAt
          : parent.expiresAt === null
            ? grant.expiresAt
            : Math.min(grant.expiresAt, parent.expiresAt);
      if (parent.path === grant.path) {
        if (parent.scope === 'file' || grant.scope === 'file') grant.scope = 'file';
      } else if (covers(parent, grant.path)) {
        /* Existing child remains at its own narrower scope. */
      } else if (covers(grant, parent.path)) {
        grant.path = parent.path;
        grant.scope = parent.scope;
      } else if (grant.status === 'active') grant.status = 'out_of_scope';
    }
    if (grant.scope === 'file') grant.operations = grant.operations.filter((op) => op !== 'list');
    if (grant.status === 'active' && !grant.operations.length) grant.status = 'out_of_scope';
    if (grant.status === 'active' && grant.expiresAt !== null && grant.expiresAt <= Date.now())
      grant.status = 'expired';
    if (grant.status === 'active' && this.store.agent(grant.agentId).status !== 'active')
      grant.status = 'suspended';
    return grant;
  }
  list(agentId?: string) {
    if (agentId) this.store.agent(agentId);
    const rows = this.store.db
      .prepare(
        'SELECT id FROM app_access_grants WHERE (? IS NULL OR agent_id=?) ORDER BY rowid DESC LIMIT ?',
      )
      .all(agentId ?? null, agentId ?? null, WORKSPACE_LIMITS.grants) as { id: string }[];
    return rows.map((r) => this.get(r.id));
  }
  forActor(agentId: string) {
    return this.list(agentId).filter((g) => g.status === 'active');
  }
  private validate(fields: {
    path: string;
    scope: string;
    operations: string[];
    expiresAt: number | null;
    delegableTo: string[];
  }) {
    try {
      workspacePath(fields.path);
    } catch {
      throw new AppError(400, 'Use a normalized relative workspace path');
    }
    if (fields.scope === 'file' && fields.path === '.')
      throw new AppError(400, 'Choose a file path');
    if (fields.scope === 'file' && fields.operations.includes('list'))
      throw new AppError(400, 'Folder listing requires a folder scope');
    if (
      new Set(fields.operations).size !== fields.operations.length ||
      new Set(fields.delegableTo).size !== fields.delegableTo.length
    )
      throw new AppError(400, 'Duplicate access selections');
    if (
      fields.expiresAt !== null &&
      (fields.expiresAt <= Date.now() || fields.expiresAt > Date.now() + 366 * 86400_000)
    )
      throw new AppError(400, 'Choose an expiry within the next year or until revoked');
    const companion = this.store.agents().find((a) => a.role === 'companion')!;
    for (const id of fields.delegableTo)
      if (this.store.agent(id).parentId !== companion.id)
        throw new AppError(400, 'Delegation targets must be this Companion’s Minions');
  }
  private insert(
    agentId: string,
    resourceAgentId: string,
    parentId: string | null,
    issuedBy: string,
    fields: ReturnType<typeof createAccessSchema.parse>,
  ) {
    if (
      (this.store.db.prepare('SELECT count(*) AS n FROM app_access_grants').get() as { n: number })
        .n >= WORKSPACE_LIMITS.grants
    )
      throw new AppError(429, 'Workspace access record limit reached');
    const id = uuid();
    const timestamp = now();
    this.store.db
      .prepare(
        `INSERT INTO app_access_grants(id,agent_id,resource_agent_id,parent_id,issued_by,path,scope,operations_json,max_bytes,expires_at,delegable_json,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        id,
        agentId,
        resourceAgentId,
        parentId,
        issuedBy,
        fields.path,
        fields.scope,
        JSON.stringify(fields.operations),
        fields.maxBytes,
        fields.expiresAt,
        JSON.stringify(fields.delegableTo),
        timestamp,
        timestamp,
      );
    this.store.event('access.updated', this.get(id), agentId);
    return id;
  }
  private mutation(
    key: string,
    payload: unknown,
    create: () => string | { id: string; created: false },
  ) {
    const payloadHash = hash(payload);
    const prior = this.store.db
      .prepare('SELECT payload_hash,grant_id FROM app_access_requests WHERE request_key=?')
      .get(key) as { payload_hash: string; grant_id: string } | undefined;
    if (prior) {
      if (prior.payload_hash !== payloadHash)
        throw new AppError(409, 'Request key was already used with different content');
      return { grant: this.get(prior.grant_id), created: false };
    }
    const target = create();
    const id = typeof target === 'string' ? target : target.id;
    this.store.db
      .prepare('INSERT INTO app_access_requests VALUES(?,?,?)')
      .run(key, payloadHash, id);
    return { grant: this.get(id), created: typeof target === 'string' };
  }
  private equivalent(
    fields: {
      agentId: string;
      resourceAgentId: string;
      path: string;
      scope: string;
      operations: string[];
      maxBytes: number;
      expiresAt: number | null;
      delegableTo: string[];
    },
    parentId?: string,
  ) {
    const sorted = (values: string[]) => JSON.stringify([...values].sort());
    return this.list(fields.agentId).find(
      (g) =>
        ['active', 'suspended'].includes(g.status) &&
        g.resourceAgentId === fields.resourceAgentId &&
        g.path === fields.path &&
        g.scope === fields.scope &&
        g.maxBytes === fields.maxBytes &&
        g.expiresAt === fields.expiresAt &&
        sorted(g.operations) === sorted(fields.operations) &&
        sorted(g.delegableTo) === sorted(fields.delegableTo) &&
        (parentId === undefined || g.parentId === parentId),
    );
  }
  createOwner(input: z.input<typeof createAccessSchema>) {
    const fields = createAccessSchema.parse(input);
    return this.store.db.transaction(() =>
      this.mutation(fields.requestKey, { kind: 'owner', ...fields }, () => {
        this.validate(fields);
        const target = this.store.agent(fields.agentId);
        this.store.agent(fields.resourceAgentId);
        if (target.status === 'archived')
          throw new AppError(409, 'Restore this archived identity before adding access');
        const companion = this.store.agents().find((a) => a.role === 'companion')!;
        const equivalent = this.equivalent(fields);
        if (equivalent) return { id: equivalent.id, created: false as const };
        if (target.role === 'companion')
          return this.insert(target.id, fields.resourceAgentId, null, this.store.ownerId, fields);
        if (fields.delegableTo.length)
          throw new AppError(400, 'Minions cannot delegate workspace access');
        const envelope = this.insert(
          companion.id,
          fields.resourceAgentId,
          null,
          this.store.ownerId,
          { ...fields, delegableTo: [target.id] },
        );
        return this.insert(target.id, fields.resourceAgentId, envelope, this.store.ownerId, fields);
      }),
    )();
  }
  delegate(runId: string, callId: string, input: z.input<typeof delegateAccessSchema>) {
    const fields = delegateAccessSchema.parse(input);
    const key = stableOperationId(`grant:${runId}:${callId}`);
    return this.store.db.transaction(() => {
      const run = this.authorizeDelegator(runId);
      return this.mutation(key, { runId, ...fields }, () => {
        const parent = this.get(fields.parentId);
        this.validate({ ...fields, delegableTo: [] });
        if (
          parent.agentId !== run.agentId ||
          parent.parentId ||
          parent.status !== 'active' ||
          !parent.delegableTo.includes(fields.agentId)
        )
          throw new AppError(403, 'This owner envelope cannot be delegated to that identity');
        if (
          !covers(parent, fields.path) ||
          (parent.scope === 'file' && fields.scope !== 'file') ||
          fields.operations.some((op) => !parent.operations.includes(op)) ||
          fields.maxBytes > parent.maxBytes ||
          (parent.expiresAt !== null &&
            (fields.expiresAt === null || fields.expiresAt > parent.expiresAt))
        )
          throw new AppError(403, 'Delegated access exceeds the owner envelope');
        if (this.store.agent(fields.agentId).status === 'archived')
          throw new AppError(409, 'Restore this archived identity before adding access');
        const equivalent = this.equivalent(
          { ...fields, resourceAgentId: parent.resourceAgentId, delegableTo: [] },
          parent.id,
        );
        if (equivalent) return { id: equivalent.id, created: false as const };
        return this.insert(fields.agentId, parent.resourceAgentId, parent.id, run.agentId, {
          ...fields,
          resourceAgentId: parent.resourceAgentId,
          delegableTo: [],
          requestKey: key,
        });
      });
    })();
  }
  private authorizeDelegator(runId: string) {
    this.store.claims.assertWorker(runId);
    const run = this.store.run(runId);
    const actor = this.store.agent(run.agentId);
    if (
      run.status !== 'running' ||
      run.origin !== 'owner' ||
      this.store.thread(run.threadId).kind !== 'main' ||
      actor.role !== 'companion' ||
      actor.status !== 'active'
    )
      throw new AppError(
        403,
        'Only the active Companion main chat may allocate an owner-approved envelope',
      );
    return run;
  }
  updateOwner(id: string, input: z.input<typeof updateAccessSchema>) {
    const { revision, ...patch } = updateAccessSchema.parse(input);
    return this.store.db.transaction(() => {
      const row = this.row(id);
      if (row.revision !== revision)
        throw new AppError(409, 'Access changed. Refresh before saving');
      if (row.status !== 'active')
        throw new AppError(409, 'Create a new grant to restore revoked access');
      const fields = {
        path: row.path,
        scope: row.scope,
        operations: JSON.parse(row.operations_json),
        maxBytes: row.max_bytes,
        expiresAt: row.expires_at,
        delegableTo: JSON.parse(row.delegable_json),
        ...patch,
      };
      this.validate(fields);
      if (row.parent_id && fields.delegableTo.length)
        throw new AppError(400, 'Minions cannot delegate workspace access');
      this.store.db
        .prepare(
          'UPDATE app_access_grants SET path=?,scope=?,operations_json=?,max_bytes=?,expires_at=?,delegable_json=?,revision=revision+1,updated_at=? WHERE id=?',
        )
        .run(
          fields.path,
          fields.scope,
          JSON.stringify(fields.operations),
          fields.maxBytes,
          fields.expiresAt,
          JSON.stringify(fields.delegableTo),
          now(),
          id,
        );
      const grant = this.get(id);
      this.store.event('access.updated', grant, grant.agentId);
      return grant;
    })();
  }
  private revoke(id: string, revision: number, owner: boolean) {
    return this.store.db.transaction(() => {
      const row = this.row(id);
      if (row.status === 'revoked') return this.get(id);
      if (row.revision !== revision)
        throw new AppError(409, 'Access changed. Refresh before revoking');
      if (owner && row.parent_id) {
        const parent = this.row(row.parent_id);
        const remaining = (JSON.parse(parent.delegable_json) as string[]).filter(
          (id) => id !== row.agent_id,
        );
        this.store.db
          .prepare(
            'UPDATE app_access_grants SET delegable_json=?,revision=revision+1,updated_at=? WHERE id=?',
          )
          .run(JSON.stringify(remaining), now(), parent.id);
        this.store.event('access.updated', this.get(parent.id), parent.agent_id);
      }
      this.store.db
        .prepare(
          "UPDATE app_access_grants SET status='revoked',revision=revision+1,updated_at=? WHERE id=?",
        )
        .run(now(), id);
      const grant = this.get(id);
      this.store.event('access.updated', grant, grant.agentId);
      return grant;
    })();
  }
  revokeOwner(id: string, revision: number) {
    return this.revoke(id, revision, true);
  }
  revokeFromRun(runId: string, id: string, revision: number) {
    return this.store.db
      .transaction(() => {
        const run = this.authorizeDelegator(runId);
        const grant = this.get(id);
        if (!grant.parentId || this.get(grant.parentId).agentId !== run.agentId)
          throw new AppError(403, 'This grant is outside your delegation envelope');
        return this.revoke(id, revision, false);
      })
      .immediate();
  }
  authorize(runId: string, grantId: string, operation: 'list' | 'read' | 'write', path: string) {
    this.store.claims.assertWorker(runId);
    const run = this.store.run(runId);
    const actor = this.store.agent(run.agentId);
    if (run.status !== 'running' || run.origin === 'return' || actor.status !== 'active')
      throw new AppError(403, 'This run cannot use workspace tools');
    const grant = this.get(grantId);
    if (grant.agentId !== actor.id) throw new AppError(404, 'Access grant not found');
    if (grant.status !== 'active' || !grant.operations.includes(operation) || !covers(grant, path))
      throw new AppError(403, 'This operation is outside current workspace access');
    return grant;
  }
}
