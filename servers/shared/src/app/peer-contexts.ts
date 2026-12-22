import crypto from 'node:crypto';
import type { z } from 'zod';
import type { AppStore } from './store.js';
import { AppError } from './errors.js';
import { stableOperationId } from './access.js';
import { PEER_LIMITS, preparePeerSourceSchema } from './peer-contracts.js';

const digest = (value: unknown) =>
  crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
export type PeerPreparedData = {
  sourceKind: 'owner-request' | 'task-brief';
  sourceRunId: string;
  sourceThreadId: string;
  sourceTaskId: string | null;
  brief: string;
  ownerNote: string;
  files: {
    id: string;
    artifactId: string;
    agentId: string;
    revision: number;
    name: string;
    mime: string;
    bytes: number;
    sha256: string;
    preview: string;
  }[];
};
type Row = {
  id: string;
  request_key: string;
  request_hash: string;
  source_run_id: string;
  link_id: string;
  link_revision: number;
  authority_stamp: string;
  sender_id: string;
  recipient_id: string;
  payload_json: string;
  payload_hash: string;
  created_at: string;
};

/** Only frozen approved inputs are prepared. There is deliberately no free-form agent-text parameter. */
export class PeerContexts {
  constructor(
    readonly store: AppStore,
    private readonly clock: () => number = Date.now,
  ) {}
  private row(id: string) {
    const row = this.store.db.prepare('SELECT * FROM app_peer_contexts WHERE id=?').get(id) as
      Row | undefined;
    if (!row) throw new AppError(404, 'Prepared peer context not found');
    return row;
  }
  private decode(row: Row) {
    let data: PeerPreparedData;
    try {
      data = JSON.parse(row.payload_json);
      if (digest(data) !== row.payload_hash) throw Error();
    } catch {
      throw new AppError(409, 'Prepared peer context changed. It was not dispatched');
    }
    return {
      id: row.id,
      linkId: row.link_id,
      linkRevision: row.link_revision,
      authorityStamp: row.authority_stamp,
      senderId: row.sender_id,
      recipientId: row.recipient_id,
      data,
      createdAt: row.created_at,
    };
  }
  ownerGet(id: string) {
    return this.decode(this.row(id));
  }
  private actor(runId: string) {
    this.store.claims.assertWorker(runId);
    const run = this.store.run(runId);
    if (
      run.status !== 'running' ||
      !['owner', 'task'].includes(run.origin ?? 'owner') ||
      this.store.agent(run.agentId).status !== 'active'
    )
      throw new AppError(403, 'This run cannot prepare peer context');
    return run;
  }
  prepareFromRun(runId: string, callId: string, input: z.input<typeof preparePeerSourceSchema>) {
    const fields = preparePeerSourceSchema.parse(input);
    const run = this.actor(runId);
    const key = stableOperationId(`peer-context:${runId}:${callId}`);
    const requestHash = digest({
      runId,
      ...fields,
      artifactVersionIds: fields.artifactVersionIds
        ? [...fields.artifactVersionIds].sort()
        : undefined,
    });
    return this.store.db
      .transaction(() => {
        this.actor(runId);
        const link = this.store.peerLinks.require(fields.linkId, run.agentId, fields.revision);
        const previous = this.store.db
          .prepare('SELECT id,request_hash FROM app_peer_contexts WHERE request_key=?')
          .get(key) as { id: string; request_hash: string } | undefined;
        if (previous) {
          if (previous.request_hash !== requestHash)
            throw new AppError(409, 'Peer preparation key was used with different context');
          return { ...this.recheck(previous.id), replayed: true };
        }
        if (!link.sourceKinds.includes(fields.source))
          throw new AppError(403, 'That source is outside the reviewed peer direction');
        let brief: string;
        if (fields.source === 'owner-request') {
          if (run.origin !== 'owner')
            throw new AppError(403, 'This run has no current owner request to share');
          brief = run.input;
        } else {
          const task = run.taskId
            ? (this.store.db
                .prepare('SELECT brief,executor_id,thread_id FROM app_tasks WHERE id=?')
                .get(run.taskId) as
                { brief: string; executor_id: string; thread_id: string } | undefined)
            : undefined;
          if (!task || task.executor_id !== run.agentId || task.thread_id !== run.threadId)
            throw new AppError(403, 'This run has no owned task brief to share');
          brief = task.brief;
        }
        if (!brief.trim() || brief.length > PEER_LIMITS.sourceCharacters)
          throw new AppError(
            413,
            'Use a nonempty approved brief of at most 8,000 characters. It was not truncated or dispatched.',
          );
        const selected = fields.artifactVersionIds ?? link.artifactVersionIds;
        if (
          new Set(selected).size !== selected.length ||
          selected.some((id) => !link.artifactVersionIds.includes(id))
        )
          throw new AppError(403, 'A selected file is outside the reviewed peer context');
        const files = selected.map((id) => {
          const file = this.store.artifacts.version(id);
          if (file.availability !== 'available')
            throw new AppError(409, 'An approved peer file version is unavailable');
          return {
            id: file.id,
            artifactId: file.artifactId,
            agentId: file.agentId,
            revision: file.revision,
            name: file.name,
            mime: file.mime,
            bytes: file.bytes,
            sha256: file.sha256,
            preview: file.preview,
          };
        });
        if (files.reduce((sum, file) => sum + file.bytes, 0) > PEER_LIMITS.fileBytes)
          throw new AppError(413, 'Selected peer files exceed 16 MiB');
        const data: PeerPreparedData = {
          sourceKind: fields.source,
          sourceRunId: run.id,
          sourceThreadId: run.threadId,
          sourceTaskId: run.taskId ?? null,
          brief,
          ownerNote: link.ownerNote,
          files,
        };
        if (Buffer.byteLength(JSON.stringify(data)) > PEER_LIMITS.contextBytes)
          throw new AppError(413, 'Approved peer context exceeds 32,000 bytes');
        if (
          (
            this.store.db.prepare('SELECT count(*) AS n FROM app_peer_contexts').get() as {
              n: number;
            }
          ).n >= PEER_LIMITS.preparedContexts
        )
          throw new AppError(429, 'Prepared peer context history needs owner review');
        this.store.peerLinks.require(link.id, run.agentId, fields.revision, link.authorityStamp);
        const id = crypto.randomUUID();
        this.store.db
          .prepare('INSERT INTO app_peer_contexts VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
          .run(
            id,
            key,
            requestHash,
            run.id,
            link.id,
            link.revision,
            link.authorityStamp,
            run.agentId,
            link.recipientId,
            JSON.stringify(data),
            digest(data),
            new Date(this.clock()).toISOString(),
          );
        return { ...this.ownerGet(id), replayed: false };
      })
      .immediate();
  }
  /** Preparation is not delivery. Every later consumer must recheck this stamp and the exact immutable versions. */
  recheck(id: string) {
    const packet = this.ownerGet(id);
    this.store.peerLinks.require(
      packet.linkId,
      packet.senderId,
      packet.linkRevision,
      packet.authorityStamp,
    );
    for (const approved of packet.data.files) {
      const current = this.store.artifacts.version(approved.id);
      if (
        current.availability !== 'available' ||
        current.sha256 !== approved.sha256 ||
        current.bytes !== approved.bytes ||
        current.agentId !== approved.agentId
      )
        throw new AppError(409, 'An approved peer file changed or is unavailable');
    }
    return packet;
  }
  assertForward(
    contextId: string,
    linkId: string,
    actorId: string,
    revision: number,
    path: readonly string[],
    reply = false,
  ) {
    const packet = this.recheck(contextId);
    const link = this.store.peerLinks.require(linkId, actorId, revision);
    if (
      path.length < 2 ||
      path[0] !== packet.senderId ||
      path.at(-1) !== actorId ||
      new Set(path).size !== path.length
    )
      throw new AppError(403, 'Peer ancestry does not match the recorded context');
    if (reply) {
      if (link.recipientId !== path.at(-2))
        throw new AppError(403, 'A reply can return only to its recorded sender');
    } else if (path.includes(link.recipientId))
      throw new AppError(409, 'This peer direction would repeat an ancestor and create a cycle');
    const root = this.store.peerLinks.get(packet.linkId);
    const requiredHops = reply ? 2 * (path.length - 1) : 2 * path.length;
    if (requiredHops > Math.min(root.maxHops, link.maxHops))
      throw new AppError(429, 'Peer hop limit would be exceeded');
    if (
      !link.sourceKinds.includes(packet.data.sourceKind) ||
      packet.data.files.some((file) => !link.artifactVersionIds.includes(file.id)) ||
      link.ownerNote !== packet.data.ownerNote
    )
      throw new AppError(
        403,
        'This direction does not authorize all input context already seen by the peer worker',
      );
    return { link, packet };
  }
}
