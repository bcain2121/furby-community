import crypto from 'node:crypto';
import { requireBackendGeneration } from '../operations/backend-state-compatibility.js';
import type { AppStore } from './store.js';
import { AppError } from './errors.js';
import {
  deletionGraph,
  assertDeletionIdle,
  redactDeletedMinions,
  freezeDeletedMinions,
} from './minion-deletion-data.js';
import {
  collectDeletionFiles,
  verifyDeletionFiles,
  removeDeletionFiles,
  type DeletionFiles,
} from './minion-deletion-files.js';
import {
  MINION_DELETION_LIMITS,
  minionDeletionReviewRequestSchema,
  minionDeletionReviewSchema,
  minionDeletionRequestSchema,
  minionDeletionReceiptSchema,
} from './minion-deletion-contracts.js';
const hash = (value: unknown) =>
  crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
type Target = { id: string; name: string; revision: number };
type Row = {
  request_key: string;
  payload_hash: string;
  review_id: string;
  status: string;
  targets_json: string;
  manifest_json: string;
  stage: string;
  error: string | null;
  created_at: string;
  updated_at: string;
};
/** Owner HTTP only. No destructive model tool, arbitrary path or external account operation. */
export class MinionDeletions {
  constructor(
    private readonly store: AppStore,
    private readonly clock: () => number = Date.now,
    private readonly afterFile?: (path: string) => void,
  ) {}
  isDeleted(id: string) {
    return !!this.store.db.prepare('SELECT 1 FROM app_deleted_minions WHERE agent_id=?').get(id);
  }
  pending() {
    return !!this.store.db
      .prepare("SELECT 1 FROM app_minion_deletions WHERE status='pending' LIMIT 1")
      .get();
  }
  private target(input: { id: string; revision: number }): Target {
    const agent = this.store.agent(input.id);
    const owner = this.store.agents().find((candidate) => candidate.role === 'companion');
    if (agent.role !== 'minion' || agent.parentId !== owner?.id)
      throw new AppError(403, 'Delete only this Companion’s own Minions');
    if (this.isDeleted(agent.id))
      throw new AppError(409, 'This Minion deletion already has a saved receipt');
    if (agent.revision !== input.revision)
      throw new AppError(409, 'This Minion changed. Review deletion again');
    return { id: agent.id, name: agent.name, revision: agent.revision };
  }
  private collect(ids: string[]) {
    const graph = deletionGraph(this.store, ids);
    assertDeletionIdle(this.store, graph);
    let files: DeletionFiles;
    try {
      files = collectDeletionFiles(this.store.root, ids, {
        artifactVersionIds: graph.versions,
        appearanceIds: graph.appearances,
        voiceIds: graph.voices,
        nativePaths: graph.nativePaths,
      });
    } catch {
      throw new AppError(
        409,
        'Minion files could not be verified as exclusively owned. No files were deleted',
      );
    }
    return {
      graph,
      files,
      counts: {
        ...graph.counts,
        files: files.files.length,
        bytes: files.files.reduce((sum, file) => sum + file.bytes, 0),
      },
    };
  }
  review(raw: unknown) {
    const input = minionDeletionReviewRequestSchema.parse(raw);
    input.targets.sort((a, b) => a.id.localeCompare(b.id));
    const payloadHash = hash(input.targets);
    const prior = this.store.db
      .prepare(
        'SELECT payload_hash,review_json FROM app_minion_deletion_reviews WHERE request_key=?',
      )
      .get(input.requestKey) as { payload_hash: string; review_json: string } | undefined;
    if (prior) {
      if (prior.payload_hash !== payloadHash)
        throw new AppError(409, 'This review key belongs to different Minions');
      return minionDeletionReviewSchema.parse(JSON.parse(prior.review_json));
    }
    if (this.pending()) throw new AppError(409, 'Another Minion deletion is still being completed');
    const targets = input.targets.map((target) => this.target(target));
    const { graph, files, counts } = this.collect(targets.map((target) => target.id));
    const expiresAt = new Date(this.clock() + MINION_DELETION_LIMITS.reviewMs).toISOString();
    const manifest = { files, fingerprint: graph.fingerprint };
    const review = minionDeletionReviewSchema.parse({
      id: crypto.randomUUID(),
      requestKey: input.requestKey,
      hash: hash({ installation: this.store.installationId, targets, counts, expiresAt, manifest }),
      expiresAt,
      targets,
      counts,
    });
    this.store.db
      .prepare('INSERT INTO app_minion_deletion_reviews VALUES(?,?,?,?,?,?)')
      .run(
        review.id,
        input.requestKey,
        payloadHash,
        JSON.stringify(review),
        JSON.stringify(manifest),
        new Date(this.clock()).toISOString(),
      );
    return review;
  }
  receipt(requestKey: string) {
    const row = this.store.db
      .prepare('SELECT * FROM app_minion_deletions WHERE request_key=?')
      .get(requestKey) as Row | undefined;
    if (!row) throw new AppError(404, 'This Minion deletion request was not received');
    return minionDeletionReceiptSchema.parse({
      requestKey: row.request_key,
      reviewId: row.review_id,
      status: row.status,
      targets: (JSON.parse(row.targets_json) as Target[]).map(({ id, name }) => ({ id, name })),
      ...(row.error ? { error: row.error } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    });
  }
  remove(raw: unknown) {
    const input = minionDeletionRequestSchema.parse(raw),
      payloadHash = hash(input);
    const prior = this.store.db
      .prepare('SELECT * FROM app_minion_deletions WHERE request_key=?')
      .get(input.requestKey) as Row | undefined;
    if (prior) {
      if (prior.payload_hash !== payloadHash)
        throw new AppError(409, 'This deletion key belongs to another reviewed batch');
      if (prior.status !== 'completed') this.finish(prior);
      return this.receipt(input.requestKey);
    }
    const stored = this.store.db
      .prepare('SELECT review_json,manifest_json FROM app_minion_deletion_reviews WHERE id=?')
      .get(input.reviewId) as { review_json: string; manifest_json: string } | undefined;
    if (!stored) throw new AppError(404, 'Deletion review was not found');
    const review = minionDeletionReviewSchema.parse(JSON.parse(stored.review_json));
    const reviewedManifest = JSON.parse(stored.manifest_json);
    const expectedHash = hash({
      installation: this.store.installationId,
      targets: review.targets,
      counts: review.counts,
      expiresAt: review.expiresAt,
      manifest: reviewedManifest,
    });
    if (review.hash !== expectedHash)
      throw new AppError(409, 'The saved deletion review is no longer intact. Review again');
    if (review.hash !== input.hash) throw new AppError(409, 'The exact deletion review changed');
    if (this.clock() >= Date.parse(review.expiresAt))
      throw new AppError(410, 'Deletion review expired. Review the current Minions again');
    const ids = review.targets.map((target) => target.id);
    this.store.db
      .transaction(() => {
        if (this.pending())
          throw new AppError(409, 'Another Minion deletion is still being completed');
        review.targets.forEach((target) => this.target(target));
        const current = this.collect(ids),
          expected = JSON.parse(stored.manifest_json);
        if (
          current.graph.fingerprint !== expected.fingerprint ||
          hash(current.files) !== hash(expected.files)
        )
          throw new AppError(409, 'Minion data or files changed. Review deletion again');
        verifyDeletionFiles(this.store.root, ids, expected.files);
        if (
          this.store.db
            .prepare('SELECT 1 FROM app_minion_deletions WHERE review_id=?')
            .get(input.reviewId)
        )
          throw new AppError(409, 'This review already belongs to a saved deletion request');
        // Write and fsync the reader floor before the first irreversible tombstone. A SQL
        // rollback may conservatively retain the higher floor; it must never be lowered.
        requireBackendGeneration(this.store.root, this.store.installationId, 8);
        const at = new Date(this.clock()).toISOString();
        this.store.db
          .prepare('INSERT INTO app_minion_deletions VALUES(?,?,?,?,?,?,?,?,?,?)')
          .run(
            input.requestKey,
            payloadHash,
            input.reviewId,
            'pending',
            JSON.stringify(review.targets),
            JSON.stringify(expected.files),
            'accepted',
            null,
            at,
            at,
          );
        freezeDeletedMinions(this.store, current.graph);
        for (const id of ids) {
          this.store.db
            .prepare('INSERT INTO app_deleted_minions VALUES(?,?,NULL)')
            .run(id, input.requestKey);
          this.store.db
            .prepare("UPDATE app_agents SET status='archived',revision=revision+1 WHERE id=?")
            .run(id);
        }
      })
      .immediate();
    const row = this.store.db
      .prepare('SELECT * FROM app_minion_deletions WHERE request_key=?')
      .get(input.requestKey) as Row;
    this.finish(row);
    return this.receipt(input.requestKey);
  }
  /** Resume only already accepted cleanup; no review is silently accepted during startup. */
  recoverPending() {
    for (const row of this.store.db
      .prepare("SELECT * FROM app_minion_deletions WHERE status='pending' ORDER BY created_at")
      .all() as Row[])
      this.finish(row);
  }
  private finish(row: Row) {
    const targets = JSON.parse(row.targets_json) as Target[],
      ids = targets.map((target) => target.id);
    try {
      const graph = deletionGraph(this.store, ids);
      assertDeletionIdle(this.store, graph);
      this.store.db
        .prepare(
          "UPDATE app_minion_deletions SET status='pending',error=NULL,updated_at=? WHERE request_key=?",
        )
        .run(new Date(this.clock()).toISOString(), row.request_key);
      removeDeletionFiles(
        this.store.root,
        ids,
        JSON.parse(row.manifest_json) as DeletionFiles,
        this.afterFile,
      );
      this.store.db
        .transaction(() => {
          redactDeletedMinions(this.store, graph);
          const at = new Date(this.clock()).toISOString();
          this.store.db
            .prepare('UPDATE app_deleted_minions SET deleted_at=? WHERE request_key=?')
            .run(at, row.request_key);
          this.store.db
            .prepare(
              "UPDATE app_minion_deletions SET status='completed',stage='completed',manifest_json='{}',error=NULL,updated_at=? WHERE request_key=?",
            )
            .run(at, row.request_key);
          this.store.db
            .prepare("UPDATE app_minion_deletion_reviews SET manifest_json='{}' WHERE id=?")
            .run(row.review_id);
          this.store.event('agent.deleted', { agentIds: ids });
        })
        .immediate();
    } catch {
      this.store.db
        .prepare(
          "UPDATE app_minion_deletions SET status='failed',error=?,updated_at=? WHERE request_key=?",
        )
        .run(
          'Deletion could not finish safely. The Minions remain disabled. Retry this same saved request; no work or external action will be repeated.',
          new Date(this.clock()).toISOString(),
          row.request_key,
        );
    }
  }
}
