import crypto from 'node:crypto';
import type { z } from 'zod';
import type { AppStore } from './store.js';
import { AppError } from './errors.js';
import { parseModelName } from '../models/model-selection.js';
import {
  changeTaskModelSchema,
  MODEL_POLICY_LIMITS,
  type AppModelDescriptor,
  type ModelRoute,
} from './model-policy-contracts.js';

/** Owner-only next-admission settings. Accepted run/native-session snapshots never change. */
export class AppTaskModels {
  constructor(
    readonly store: AppStore,
    readonly taskUpdated: (id: string) => unknown,
  ) {}
  private task(id: string) {
    const row = this.store.db
      .prepare('SELECT id,executor_id,thread_id,model_pin,thinking_pin FROM app_tasks WHERE id=?')
      .get(id) as
      | {
          id: string;
          executor_id: string;
          thread_id: string;
          model_pin: string | null;
          thinking_pin: string | null;
        }
      | undefined;
    if (!row) throw new AppError(404, 'Task not found');
    return row;
  }
  get(taskId: string) {
    const task = this.task(taskId);
    if (this.store.db.prepare('SELECT 1 FROM app_peer_work WHERE task_id=?').get(taskId))
      throw new AppError(409, 'Peer work uses its separately approved intelligence and limits');
    const row = this.store.db
      .prepare('SELECT revision FROM app_task_model_revisions WHERE task_id=?')
      .get(taskId) as { revision: number } | undefined;
    const saved = this.store.db
      .prepare('SELECT model,thinking,policy_revision FROM app_task_model_routes WHERE task_id=?')
      .get(taskId) as
      { model: string; thinking: ModelRoute['thinking']; policy_revision: number } | undefined;
    const route = saved
      ? { model: saved.model, thinking: saved.thinking, policyRevision: saved.policy_revision }
      : null;
    return {
      taskId,
      executorId: task.executor_id,
      revision: row?.revision ?? 0,
      mode: (task.model_pin || task.thinking_pin ? 'pin' : route ? 'automatic' : 'default') as
        'pin' | 'automatic' | 'default',
      modelPin: task.model_pin,
      thinkingPin: task.thinking_pin as ModelRoute['thinking'] | null,
      route,
    };
  }
  change(
    taskId: string,
    input: z.input<typeof changeTaskModelSchema>,
    models: AppModelDescriptor[],
  ) {
    const fields = changeTaskModelSchema.parse(input);
    const hash = crypto.createHash('sha256').update(JSON.stringify(fields)).digest('hex');
    return this.store.db
      .transaction(() => {
        const prior = this.store.db
          .prepare('SELECT * FROM app_task_model_requests WHERE request_key=?')
          .get(fields.requestKey) as
          { task_id: string; payload_hash: string; accepted_revision: number } | undefined;
        if (prior) {
          if (prior.task_id !== taskId || prior.payload_hash !== hash)
            throw new AppError(409, 'Task model request key was used with different content');
          return {
            selection: this.get(taskId),
            replayed: true,
            acceptedRevision: prior.accepted_revision,
          };
        }
        if (this.store.schedules.occurrences.taskInfo(taskId)?.managedModel)
          throw new AppError(
            409,
            'Edit and review intelligence in the schedule that continues this thread',
          );
        if (this.store.watchAnalysis.forTask(taskId))
          throw new AppError(
            409,
            'Edit and review watch intelligence in its source rule; this observation has a fixed model and budget',
          );
        const current = this.get(taskId);
        if (current.revision !== fields.revision)
          throw new AppError(
            409,
            'Task model settings changed. Compare the saved revision before reviewing again',
          );
        if (
          (
            this.store.db.prepare('SELECT count(*) AS n FROM app_task_model_requests').get() as {
              n: number;
            }
          ).n >= MODEL_POLICY_LIMITS.requests
        )
          throw new AppError(429, 'Task model receipt history needs owner review');
        if (fields.mode === 'pin') {
          if (parseModelName(fields.model).canonical !== fields.model)
            throw new AppError(400, 'Choose a canonical configured task model');
          const model = models.find((candidate) => candidate.id === fields.model);
          if (!model?.thinkingLevels)
            throw new AppError(400, 'Task thinking support is unavailable');
          this.store.modelPolicies.validateModel(models, fields.model, fields.thinking);
        }
        if (fields.mode === 'resume' && current.route) {
          this.store.modelPolicies.route(current.executorId, {
            ...current.route,
            policyRevision: fields.policyRevision,
          });
          this.store.modelPolicies.validateModel(
            models,
            current.route.model,
            current.route.thinking,
          );
        }
        this.store.db
          .prepare('UPDATE app_tasks SET model_pin=?,thinking_pin=?,updated_at=? WHERE id=?')
          .run(
            fields.mode === 'pin' ? fields.model : null,
            fields.mode === 'pin' ? fields.thinking : null,
            new Date().toISOString(),
            taskId,
          );
        if (fields.mode === 'default')
          this.store.db.prepare('DELETE FROM app_task_model_routes WHERE task_id=?').run(taskId);
        const revision = current.revision + 1;
        this.store.db
          .prepare(
            'INSERT INTO app_task_model_revisions VALUES(?,?) ON CONFLICT(task_id) DO UPDATE SET revision=excluded.revision',
          )
          .run(taskId, revision);
        this.store.db
          .prepare('INSERT INTO app_task_model_requests VALUES(?,?,?,?)')
          .run(fields.requestKey, taskId, hash, revision);
        const task = this.task(taskId);
        this.store.event(
          'task.updated',
          this.taskUpdated(taskId),
          task.executor_id,
          task.thread_id,
        );
        return { selection: this.get(taskId), replayed: false, acceptedRevision: revision };
      })
      .immediate();
  }
}
