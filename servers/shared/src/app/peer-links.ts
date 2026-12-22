import crypto from 'node:crypto';
import type { z } from 'zod';
import type { AppStore } from './store.js';
import { AppError } from './errors.js';
import { stableOperationId } from './access.js';
import {
  createPeerLinkSchema,
  allocatePeerLinkSchema,
  changePeerLinkSchema,
  revokePeerLinkSchema,
  PEER_LIMITS,
  type PeerLink,
} from './peer-contracts.js';

type Fields = z.output<typeof createPeerLinkSchema>;
type Row = {
  id: string;
  sender_id: string;
  recipient_id: string;
  parent_id: string | null;
  parent_revision: number | null;
  purpose: string;
  source_kinds_json: string;
  artifact_ids_json: string;
  owner_note: string;
  expires_at: number | null;
  max_hops: number;
  max_messages: number;
  max_seconds: number;
  max_tool_calls: number;
  max_output_tokens: number;
  allow_companion_allocation: number;
  issued_by: string;
  status: string;
  revision: number;
  created_at: string;
  updated_at: string;
};
const digest = (value: unknown) =>
  crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const budgetKeys = [
  'maxHops',
  'maxMessages',
  'maxSeconds',
  'maxToolCalls',
  'maxOutputTokens',
] as const;

/** Explicit directed policy. It never grants namespace, prompt, memory, filesystem or credential access. */
export class PeerLinks {
  constructor(
    readonly store: AppStore,
    private readonly clock: () => number = Date.now,
  ) {}
  private row(id: string) {
    const row = this.store.db.prepare('SELECT * FROM app_peer_links WHERE id=?').get(id) as
      Row | undefined;
    if (!row) throw new AppError(404, 'Peer permission not found');
    if (
      this.store.minionDeletions.isDeleted(row.sender_id) ||
      this.store.minionDeletions.isDeleted(row.recipient_id)
    )
      throw new AppError(410, 'This Minion permission was deleted and is no longer available');
    return row;
  }
  get(id: string): PeerLink {
    const r = this.row(id);
    const parent = r.parent_id ? this.get(r.parent_id) : null;
    const link: PeerLink = {
      id: r.id,
      senderId: r.sender_id,
      recipientId: r.recipient_id,
      parentId: r.parent_id,
      parentRevision: r.parent_revision,
      purpose: r.purpose,
      sourceKinds: JSON.parse(r.source_kinds_json),
      artifactVersionIds: JSON.parse(r.artifact_ids_json),
      ownerNote: r.owner_note,
      expiresAt: r.expires_at,
      maxHops: r.max_hops,
      maxMessages: r.max_messages,
      maxSeconds: r.max_seconds,
      maxToolCalls: r.max_tool_calls,
      maxOutputTokens: r.max_output_tokens,
      allowCompanionAllocation: !!r.allow_companion_allocation,
      status: r.status === 'revoked' ? 'revoked' : 'active',
      revision: r.revision,
      authorityStamp: '',
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
    if (parent && link.status === 'active') {
      if (parent.status !== 'active') link.status = parent.status;
      else if (
        parent.parentId ||
        !parent.allowCompanionAllocation ||
        parent.revision !== r.parent_revision ||
        !this.within(link, parent)
      )
        link.status = 'out_of_scope';
    }
    if (link.status === 'active' && link.expiresAt !== null && link.expiresAt <= this.clock())
      link.status = 'expired';
    if (
      link.status === 'active' &&
      [link.senderId, link.recipientId].some((id) => this.store.agent(id).status !== 'active')
    )
      link.status = 'suspended';
    link.authorityStamp = digest({
      ...link,
      authorityStamp: undefined,
      parentStamp: parent?.authorityStamp ?? null,
    });
    return link;
  }
  private within(child: PeerLink, parent: PeerLink) {
    return (
      child.senderId === parent.senderId &&
      child.recipientId === parent.recipientId &&
      child.purpose === parent.purpose &&
      child.ownerNote === parent.ownerNote &&
      child.sourceKinds.every((kind) => parent.sourceKinds.includes(kind)) &&
      child.artifactVersionIds.every((id) => parent.artifactVersionIds.includes(id)) &&
      (parent.expiresAt === null ||
        (child.expiresAt !== null && child.expiresAt <= parent.expiresAt)) &&
      budgetKeys.every((key) => child[key] <= parent[key])
    );
  }
  private fields(link: PeerLink, requestKey: string = crypto.randomUUID()): Fields {
    return {
      senderId: link.senderId,
      recipientId: link.recipientId,
      requestKey,
      purpose: link.purpose,
      sourceKinds: link.sourceKinds,
      artifactVersionIds: link.artifactVersionIds,
      ownerNote: link.ownerNote,
      expiresAt: link.expiresAt,
      maxHops: link.maxHops,
      maxMessages: link.maxMessages,
      maxSeconds: link.maxSeconds,
      maxToolCalls: link.maxToolCalls,
      maxOutputTokens: link.maxOutputTokens,
      allowCompanionAllocation: link.allowCompanionAllocation,
    };
  }
  private validate(fields: Fields) {
    if (fields.senderId === fields.recipientId) throw new AppError(400, 'Choose another recipient');
    for (const id of [fields.senderId, fields.recipientId]) {
      const agent = this.store.agent(id);
      if (agent.status !== 'active')
        throw new AppError(409, 'Restore and resume both identities before enabling a direction');
    }
    if (
      new Set(fields.sourceKinds).size !== fields.sourceKinds.length ||
      new Set(fields.artifactVersionIds).size !== fields.artifactVersionIds.length
    )
      throw new AppError(400, 'Choose each source or file only once');
    if (
      fields.expiresAt !== null &&
      (fields.expiresAt <= this.clock() || fields.expiresAt > this.clock() + 366 * 86400_000)
    )
      throw new AppError(400, 'Choose an expiry within the next year or until revoked');
    let bytes = 0;
    for (const id of fields.artifactVersionIds) {
      const file = this.store.artifacts.version(id);
      if (file.availability !== 'available')
        throw new AppError(409, 'A selected immutable file version is unavailable');
      bytes += file.bytes;
    }
    if (bytes > PEER_LIMITS.fileBytes) throw new AppError(413, 'Selected peer files exceed 16 MiB');
  }
  private record(fields: Fields, issuedBy: string, parent?: PeerLink) {
    if (
      (this.store.db.prepare('SELECT count(*) AS n FROM app_peer_links').get() as { n: number })
        .n >= PEER_LIMITS.links
    )
      throw new AppError(
        429,
        'Peer permission record limit reached. Existing history is preserved.',
      );
    const id = crypto.randomUUID();
    const now = new Date(this.clock()).toISOString();
    this.store.db
      .prepare(
        `INSERT INTO app_peer_links(id,sender_id,recipient_id,parent_id,parent_revision,purpose,source_kinds_json,artifact_ids_json,owner_note,expires_at,
      max_hops,max_messages,max_seconds,max_tool_calls,max_output_tokens,allow_companion_allocation,issued_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        id,
        fields.senderId,
        fields.recipientId,
        parent?.id ?? null,
        parent?.revision ?? null,
        fields.purpose,
        JSON.stringify([...fields.sourceKinds].sort()),
        JSON.stringify([...fields.artifactVersionIds].sort()),
        fields.ownerNote,
        fields.expiresAt,
        fields.maxHops,
        fields.maxMessages,
        fields.maxSeconds,
        fields.maxToolCalls,
        fields.maxOutputTokens,
        fields.allowCompanionAllocation ? 1 : 0,
        issuedBy,
        now,
        now,
      );
    this.event(id);
    return id;
  }
  private event(id: string) {
    const link = this.get(id);
    this.store.event(
      'peer-link.updated',
      {
        id,
        senderId: link.senderId,
        recipientId: link.recipientId,
        revision: link.revision,
        status: link.status,
      },
      link.senderId,
    );
  }
  private mutation(key: string, payload: unknown, create: () => string, revokeId?: string) {
    const hash = digest(payload);
    const prior = this.store.db
      .prepare('SELECT * FROM app_peer_link_requests WHERE request_key=?')
      .get(key) as { payload_hash: string; link_id: string; accepted_revision: number } | undefined;
    if (prior) {
      if (prior.payload_hash !== hash)
        throw new AppError(409, 'Peer permission key was used with different content');
      return {
        link: this.get(prior.link_id),
        replayed: true,
        acceptedRevision: prior.accepted_revision,
      };
    }
    // Reserve one terminal revoke per existing direction even when ordinary history is full.
    if (
      (
        this.store.db.prepare('SELECT count(*) AS n FROM app_peer_link_requests').get() as {
          n: number;
        }
      ).n >= PEER_LIMITS.policyRequests &&
      (!revokeId || this.row(revokeId).status === 'revoked')
    )
      throw new AppError(
        429,
        'Peer permission receipt history needs owner review. Existing acknowledgments are preserved.',
      );
    const id = create();
    const link = this.get(id);
    this.store.db
      .prepare('INSERT INTO app_peer_link_requests VALUES(?,?,?,?)')
      .run(key, hash, id, link.revision);
    return { link, replayed: false, acceptedRevision: link.revision };
  }
  createOwner(input: z.input<typeof createPeerLinkSchema>) {
    const fields = createPeerLinkSchema.parse(input);
    return this.store.db
      .transaction(() =>
        this.mutation(fields.requestKey, { op: 'owner', ...fields }, () => {
          this.validate(fields);
          return this.record(fields, this.store.ownerId);
        }),
      )
      .immediate();
  }
  private actor(runId: string) {
    this.store.claims.assertWorker(runId);
    const run = this.store.run(runId);
    if (
      run.status !== 'running' ||
      run.origin === 'return' ||
      this.store.agent(run.agentId).status !== 'active'
    )
      throw new AppError(403, 'This run cannot manage peer permissions');
    return run;
  }
  allocateFromRun(runId: string, callId: string, input: z.input<typeof allocatePeerLinkSchema>) {
    const fields = allocatePeerLinkSchema.parse(input);
    const run = this.actor(runId);
    if (
      this.store.agent(run.agentId).role !== 'companion' ||
      this.store.thread(run.threadId).kind !== 'main'
    )
      throw new AppError(
        403,
        'Only the Companion main session can allocate within standing owner policy',
      );
    return this.store.db
      .transaction(() =>
        this.mutation(
          stableOperationId(`peer-link:${runId}:${callId}`),
          { op: 'allocate', runId, ...fields },
          () => {
            this.actor(runId);
            const parent = this.get(fields.parentId);
            if (
              parent.parentId ||
              parent.status !== 'active' ||
              !parent.allowCompanionAllocation ||
              parent.revision !== fields.parentRevision
            )
              throw new AppError(409, 'Review the current standing peer permission');
            const { parentId: _, parentRevision: __, ...narrowed } = fields;
            const candidate = createPeerLinkSchema.parse({
              ...this.fields(parent),
              ...narrowed,
              allowCompanionAllocation: false,
            });
            this.validate(candidate);
            if (!this.within({ ...parent, ...candidate }, parent))
              throw new AppError(403, 'A delegated direction cannot broaden its owner policy');
            return this.record(candidate, run.agentId, parent);
          },
        ),
      )
      .immediate();
  }
  changeOwner(id: string, input: z.input<typeof changePeerLinkSchema>) {
    const { revision, requestKey, ...patch } = changePeerLinkSchema.parse(input);
    return this.store.db
      .transaction(() =>
        this.mutation(requestKey, { op: 'change', id, revision, ...patch }, () => {
          const old = this.get(id);
          if (old.revision !== revision || old.status === 'revoked')
            throw new AppError(
              409,
              'Peer permission changed or was revoked. Review a fresh direction',
            );
          const next = createPeerLinkSchema.parse({ ...this.fields(old, requestKey), ...patch });
          this.validate(next);
          const parent = old.parentId ? this.get(old.parentId) : null;
          if (
            parent &&
            (parent.status !== 'active' ||
              parent.parentId ||
              next.allowCompanionAllocation ||
              !this.within({ ...old, ...next }, parent))
          )
            throw new AppError(403, 'The reviewed direction exceeds its standing owner policy');
          this.store.db
            .prepare(
              `UPDATE app_peer_links SET purpose=?,source_kinds_json=?,artifact_ids_json=?,owner_note=?,expires_at=?,max_hops=?,max_messages=?,max_seconds=?,max_tool_calls=?,max_output_tokens=?,allow_companion_allocation=?,parent_revision=?,revision=revision+1,updated_at=? WHERE id=?`,
            )
            .run(
              next.purpose,
              JSON.stringify([...next.sourceKinds].sort()),
              JSON.stringify([...next.artifactVersionIds].sort()),
              next.ownerNote,
              next.expiresAt,
              next.maxHops,
              next.maxMessages,
              next.maxSeconds,
              next.maxToolCalls,
              next.maxOutputTokens,
              next.allowCompanionAllocation ? 1 : 0,
              parent?.revision ?? null,
              new Date(this.clock()).toISOString(),
              id,
            );
          this.event(id);
          return id;
        }),
      )
      .immediate();
  }
  revokeOwner(id: string, input: z.input<typeof revokePeerLinkSchema>) {
    const { revision, requestKey } = revokePeerLinkSchema.parse(input);
    return this.store.db
      .transaction(() =>
        this.mutation(
          requestKey,
          { op: 'revoke', id, revision },
          () => {
            const old = this.get(id);
            if (old.revision !== revision)
              throw new AppError(409, 'Peer permission changed. Refresh before revoking');
            if (old.status !== 'revoked') {
              this.store.db
                .prepare(
                  "UPDATE app_peer_links SET status='revoked',revision=revision+1,updated_at=? WHERE id=?",
                )
                .run(new Date(this.clock()).toISOString(), id);
              this.event(id);
            }
            return id;
          },
          id,
        ),
      )
      .immediate();
  }
  revokeFromRun(runId: string, callId: string, id: string, revision: number) {
    const run = this.actor(runId);
    const row = this.row(id);
    if (
      this.store.agent(run.agentId).role !== 'companion' ||
      this.store.thread(run.threadId).kind !== 'main' ||
      !row.parent_id ||
      row.issued_by !== run.agentId
    )
      throw new AppError(403, 'The Companion can revoke only directions it allocated');
    return this.revokeOwner(id, {
      revision,
      requestKey: stableOperationId(`peer-revoke:${runId}:${callId}`),
    });
  }
  require(id: string, senderId: string, revision?: number, stamp?: string) {
    const link = this.get(id);
    if (link.senderId !== senderId) throw new AppError(404, 'Peer direction not found');
    if (
      link.status !== 'active' ||
      (revision !== undefined && link.revision !== revision) ||
      (stamp !== undefined && link.authorityStamp !== stamp)
    )
      throw new AppError(409, 'This peer direction changed or is unavailable');
    return link;
  }
  page(
    options: { agentId?: string; before?: string } = {},
    senderOnly = false,
    allocationOnly = false,
  ) {
    if (options.agentId) this.store.agent(options.agentId);
    const scope = digest({
      installation: this.store.installationId,
      agentId: options.agentId ?? null,
      senderOnly,
      allocationOnly,
    });
    let before: number | null = null;
    if (options.before)
      try {
        if (options.before.length > 512) throw Error();
        const cursor = JSON.parse(Buffer.from(options.before, 'base64url').toString('utf8'));
        if (cursor.scope !== scope || typeof cursor.id !== 'string') throw Error();
        const row = this.store.db
          .prepare(
            `SELECT rowid AS ordinal,sender_id,recipient_id,parent_id,allow_companion_allocation FROM app_peer_links WHERE id=?`,
          )
          .get(cursor.id) as
          | {
              ordinal: number;
              sender_id: string;
              recipient_id: string;
              parent_id: string | null;
              allow_companion_allocation: number;
            }
          | undefined;
        if (
          !row ||
          (allocationOnly && (row.parent_id !== null || !row.allow_companion_allocation)) ||
          (options.agentId &&
            row.sender_id !== options.agentId &&
            (senderOnly || row.recipient_id !== options.agentId))
        )
          throw Error();
        before = row.ordinal;
      } catch {
        throw new AppError(400, 'Peer permission cursor belongs to another identity');
      }
    const rows = this.store.db
      .prepare(
        `SELECT id FROM app_peer_links WHERE NOT EXISTS (SELECT 1 FROM app_deleted_minions d WHERE d.agent_id=app_peer_links.sender_id OR d.agent_id=app_peer_links.recipient_id) AND (? IS NULL OR sender_id=? OR (?=0 AND recipient_id=?)) AND (?=0 OR (parent_id IS NULL AND allow_companion_allocation=1)) AND (? IS NULL OR rowid<?) ORDER BY rowid DESC LIMIT ?`,
      )
      .all(
        options.agentId ?? null,
        options.agentId ?? null,
        senderOnly ? 1 : 0,
        options.agentId ?? null,
        allocationOnly ? 1 : 0,
        before,
        before,
        PEER_LIMITS.page + 1,
      ) as { id: string }[];
    return {
      links: rows.slice(0, PEER_LIMITS.page).map((row) => this.get(row.id)),
      nextBefore:
        rows.length > PEER_LIMITS.page
          ? Buffer.from(JSON.stringify({ scope, id: rows[PEER_LIMITS.page - 1].id })).toString(
              'base64url',
            )
          : null,
    };
  }
  forRun(runId: string, before?: string) {
    const run = this.actor(runId);
    return this.page({ agentId: run.agentId, before }, true);
  }
  allocationPolicyForRun(runId: string, before?: string) {
    const run = this.actor(runId);
    if (
      this.store.agent(run.agentId).role !== 'companion' ||
      this.store.thread(run.threadId).kind !== 'main'
    )
      throw new AppError(
        403,
        'Only the Companion main session can inspect standing allocation policy',
      );
    return this.page({ before }, false, true);
  }
}
