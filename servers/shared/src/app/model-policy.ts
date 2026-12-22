import crypto from 'node:crypto';
import type { z } from 'zod';
import type { AppStore, AppRun } from './store.js';
import { AppError } from './errors.js';
import { parseModelName } from '../models/model-selection.js';
import {
  changeModelDefaultSchema,
  changeModelPolicySchema,
  defaultModelPolicy,
  MODEL_POLICY_LIMITS,
  type AppModelDescriptor,
  type ModelPolicy,
  type ModelRoute,
} from './model-policy-contracts.js';
type RunModel = {
  mode: 'pin' | 'automatic' | 'default';
  policy_json: string;
  requested_thinking: string;
  effective_thinking: string | null;
  max_seconds: number;
  max_tool_calls: number;
  max_output_tokens: number;
  max_provider_calls: number;
  max_context_bytes: number;
};
const digest = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
const supported = (model: AppModelDescriptor, thinking: string) =>
  !model.thinkingLevels || model.thinkingLevels.includes(thinking as any);

/** Owner policy is separate from identity prompts and is snapshotted at admission. */
export class AppModelPolicies {
  constructor(readonly store: AppStore) {}
  get(agentId: string): ModelPolicy {
    this.store.agent(agentId);
    const row = this.store.db
      .prepare('SELECT policy_json FROM app_model_policies WHERE agent_id=?')
      .get(agentId) as { policy_json: string } | undefined;
    if (!row) return defaultModelPolicy(agentId);
    const parsed = JSON.parse(row.policy_json) as ModelPolicy;
    if (
      parsed.maxSeconds === 900 &&
      parsed.maxToolCalls === 24 &&
      parsed.maxOutputTokens === 8192 &&
      parsed.maxProviderCalls === 25 &&
      parsed.maxContextBytes === 524288
    ) {
      const defaults = defaultModelPolicy(agentId);
      return {
        ...parsed,
        maxSeconds: defaults.maxSeconds,
        maxToolCalls: defaults.maxToolCalls,
        maxOutputTokens: defaults.maxOutputTokens,
        maxProviderCalls: defaults.maxProviderCalls,
        maxContextBytes: defaults.maxContextBytes,
      };
    }
    return parsed;
  }
  changeDefault(
    agentId: string,
    input: z.input<typeof changeModelDefaultSchema>,
    models: AppModelDescriptor[],
  ) {
    const fields = changeModelDefaultSchema.parse(input);
    const hash = digest(JSON.stringify(fields));
    return this.store.db
      .transaction(() => {
        const prior = this.store.db
          .prepare('SELECT * FROM app_model_default_requests WHERE request_key=?')
          .get(fields.requestKey) as
          { agent_id: string; payload_hash: string; accepted_revision: number } | undefined;
        if (prior) {
          if (prior.agent_id !== agentId || prior.payload_hash !== hash)
            throw new AppError(409, 'Model default request key was used with different content');
          return {
            agent: this.store.agent(agentId),
            replayed: true,
            acceptedRevision: prior.accepted_revision,
          };
        }
        if (
          (
            this.store.db.prepare('SELECT count(*) AS n FROM app_model_default_requests').get() as {
              n: number;
            }
          ).n >= MODEL_POLICY_LIMITS.requests
        )
          throw new AppError(429, 'Model default receipt history needs owner review');
        if (parseModelName(fields.model).canonical !== fields.model)
          throw new AppError(400, 'Choose a canonical configured model');
        const model = models.find((candidate) => candidate.id === fields.model);
        if (!model?.thinkingLevels || !supported(model, fields.thinking))
          throw new AppError(
            400,
            'Choose an available model and one of its supported thinking levels',
          );
        const agent = this.store.updateAgent(agentId, fields.revision, {
          model: fields.model,
          thinking: fields.thinking,
        });
        this.store.db
          .prepare('INSERT INTO app_model_default_requests VALUES(?,?,?,?)')
          .run(fields.requestKey, agentId, hash, agent.revision);
        return { agent, replayed: false, acceptedRevision: agent.revision };
      })
      .immediate();
  }
  change(
    agentId: string,
    input: z.input<typeof changeModelPolicySchema>,
    models: AppModelDescriptor[],
  ) {
    const fields = changeModelPolicySchema.parse(input);
    this.store.agent(agentId);
    const hash = digest(JSON.stringify(fields));
    return this.store.db
      .transaction(() => {
        const prior = this.store.db
          .prepare('SELECT * FROM app_model_policy_requests WHERE request_key=?')
          .get(fields.requestKey) as
          { agent_id: string; payload_hash: string; accepted_revision: number } | undefined;
        if (prior) {
          if (prior.agent_id !== agentId || prior.payload_hash !== hash)
            throw new AppError(409, 'Model policy request key was used with different content');
          return {
            policy: this.get(agentId),
            replayed: true,
            acceptedRevision: prior.accepted_revision,
          };
        }
        const current = this.get(agentId);
        if (current.revision !== fields.revision)
          throw new AppError(
            409,
            'Model policy changed. Compare the current policy before saving your draft',
          );
        if (
          (
            this.store.db.prepare('SELECT count(*) AS n FROM app_model_policy_requests').get() as {
              n: number;
            }
          ).n >= MODEL_POLICY_LIMITS.requests &&
          !(current.automatic && !fields.automatic)
        )
          throw new AppError(429, 'Model policy receipt history needs owner review');
        const seen = new Set<string>();
        for (const choice of fields.allowed) {
          const canonical = parseModelName(choice.model).canonical;
          if (
            canonical !== choice.model ||
            seen.has(canonical) ||
            new Set(choice.thinking).size !== choice.thinking.length
          )
            throw new AppError(400, 'Choose each canonical model and thinking level once');
          seen.add(canonical);
          if (fields.automatic) {
            const available = models.find((model) => model.id === choice.model);
            if (!available)
              throw new AppError(400, 'An allowed model is not currently configured and available');
            if (
              available.taskCompatible === false ||
              !available.thinkingLevels ||
              choice.thinking.some((level) => !supported(available, level))
            )
              throw new AppError(
                400,
                'Review the model’s task compatibility and actual supported thinking levels',
              );
          }
        }
        const { revision, requestKey, ...policyFields } = fields;
        const policy = { ...policyFields, agentId, revision: revision + 1 };
        this.store.db
          .prepare(
            'INSERT INTO app_model_policies VALUES(?,?,?) ON CONFLICT(agent_id) DO UPDATE SET revision=excluded.revision,policy_json=excluded.policy_json',
          )
          .run(agentId, policy.revision, JSON.stringify(policy));
        this.store.db
          .prepare('INSERT INTO app_model_policy_requests VALUES(?,?,?,?)')
          .run(requestKey, agentId, hash, policy.revision);
        this.store.event('model-policy.updated', { agentId, revision: policy.revision }, agentId);
        return { policy, replayed: false, acceptedRevision: policy.revision };
      })
      .immediate();
  }
  route(agentId: string, choice: ModelRoute) {
    const policy = this.get(agentId);
    if (choice.policyRevision !== policy.revision)
      throw new AppError(
        409,
        'The executor model policy changed. Inspect it before choosing task intelligence',
      );
    if (
      !policy.automatic ||
      !policy.allowed.some(
        (entry) => entry.model === choice.model && entry.thinking.includes(choice.thinking),
      )
    )
      throw new AppError(
        403,
        'This model/thinking choice is outside the executor automatic policy',
      );
    return policy;
  }
  validateModel(models: AppModelDescriptor[], id: string, thinking: string) {
    const model = models.find((candidate) => candidate.id === id);
    if (!model) throw new AppError(400, 'Requested task model is not currently available');
    if (model.taskCompatible === false)
      throw new AppError(400, 'Choose a physical configured model for bounded task work');
    if (!supported(model, thinking))
      throw new AppError(400, 'Requested thinking level is not supported by this model');
  }
  admit(
    runId: string,
    agentId: string,
    taskId: string,
    model: string,
    thinking: string,
    pinned: boolean,
    seconds: number,
    tools: number,
  ) {
    const route = this.store.db
      .prepare('SELECT model,thinking,policy_revision FROM app_task_model_routes WHERE task_id=?')
      .get(taskId) as { model: string; thinking: string; policy_revision: number } | undefined;
    const policy =
      route && !pinned
        ? this.route(agentId, {
            model: route.model,
            thinking: route.thinking as ModelRoute['thinking'],
            policyRevision: this.get(agentId).revision,
          })
        : this.get(agentId);
    const mode = pinned ? 'pin' : route ? 'automatic' : 'default';
    const selectedModel = mode === 'automatic' ? route!.model : model;
    const selectedThinking = mode === 'automatic' ? route!.thinking : thinking;
    this.store.db
      .prepare('INSERT INTO app_run_models VALUES(?,?,?,?,NULL,?,?,?,?,?)')
      .run(
        runId,
        mode,
        JSON.stringify(policy),
        selectedThinking,
        Math.min(seconds, policy.maxSeconds),
        Math.min(tools, policy.maxToolCalls),
        policy.maxOutputTokens,
        policy.maxProviderCalls,
        policy.maxContextBytes,
      );
    return {
      model: selectedModel,
      thinking: selectedThinking,
      reason:
        mode === 'pin'
          ? 'Owner task pin'
          : mode === 'automatic'
            ? `Companion choice within executor policy revision ${policy.revision}`
            : 'Executor identity default',
    };
  }
  private row(runId: string) {
    return this.store.db.prepare('SELECT * FROM app_run_models WHERE run_id=?').get(runId) as
      RunModel | undefined;
  }
  /** A scheduled peer continuation belongs to the same reviewed occurrence, not a new model choice. */
  inheritScheduled(runId: string, sourceRunId: string) {
    const source = this.row(sourceRunId),
      current = this.row(runId);
    if (!source || !current)
      throw new AppError(409, 'The scheduled continuation is missing its reviewed model snapshot');
    this.store.db
      .prepare(
        `UPDATE app_run_models SET mode=?,policy_json=?,requested_thinking=?,max_seconds=?,max_tool_calls=?,max_output_tokens=?,max_provider_calls=?,max_context_bytes=? WHERE run_id=?`,
      )
      .run(
        source.mode,
        source.policy_json,
        source.requested_thinking,
        Math.min(source.max_seconds, current.max_seconds),
        Math.min(source.max_tool_calls, current.max_tool_calls),
        Math.min(source.max_output_tokens, current.max_output_tokens),
        Math.min(source.max_provider_calls, current.max_provider_calls),
        Math.min(source.max_context_bytes, current.max_context_bytes),
        runId,
      );
    return {
      model: this.store.run(sourceRunId).requestedModel,
      thinking: source.requested_thinking,
      reason: 'Scheduled continuation retains reviewed intelligence and narrower current limits',
    };
  }
  info(runId: string) {
    const row = this.row(runId);
    if (!row) return null;
    const usage = this.store.db
      .prepare(
        `SELECT count(*) AS calls,coalesce(sum(output_tokens),0) AS output,coalesce(sum(input_tokens),0) AS input,
    coalesce(sum(CASE WHEN status='reserved' THEN token_cap ELSE 0 END),0) AS reserved,sum(CASE WHEN status='reserved' THEN 1 ELSE 0 END) AS uncertain FROM app_model_calls WHERE run_id=?`,
      )
      .get(runId) as any;
    return {
      mode: row.mode,
      policyRevision: (JSON.parse(row.policy_json) as ModelPolicy).revision,
      requestedThinking: row.requested_thinking,
      effectiveThinking: row.effective_thinking,
      maxOutputTokens: row.max_output_tokens,
      maxProviderCalls: row.max_provider_calls,
      maxContextBytes: row.max_context_bytes,
      maxSeconds: row.max_seconds,
      maxToolCalls: row.max_tool_calls,
      providerCalls: usage.calls,
      outputTokens: usage.output,
      reservedTokens: usage.reserved,
      inputTokens: usage.input,
      uncertainCalls: usage.uncertain ?? 0,
    };
  }
  policyForRun(runId: string): ModelPolicy | undefined {
    const row = this.row(runId);
    return row ? JSON.parse(row.policy_json) as ModelPolicy : undefined;
  }
  beforeExecution(run: AppRun) {
    const row = this.row(run.id);
    if (!row) return;
    if (row.mode === 'automatic') {
      const policy = this.get(run.agentId);
      this.route(run.agentId, {
        model: run.requestedModel,
        thinking: row.requested_thinking as ModelRoute['thinking'],
        policyRevision: policy.revision,
      });
      if (
        row.max_seconds > policy.maxSeconds ||
        row.max_tool_calls > policy.maxToolCalls ||
        row.max_provider_calls > policy.maxProviderCalls
      )
        throw new AppError(
          409,
          'Queued automatic work exceeds the current executor limits. Review and create a new assignment',
        );
    }
  }
  effectiveThinking(runId: string, value: string) {
    if (this.row(runId)) {
      this.store.claims.assertWorker(runId);
      if (this.store.run(runId).status !== 'running')
        throw new AppError(409, 'This task is no longer running');
      this.store.db
        .prepare('UPDATE app_run_models SET effective_thinking=? WHERE run_id=?')
        .run(value, runId);
    }
  }
  reserve(runId: string, model: string, purpose: string, context: unknown, wanted: number) {
    return this.store.db
      .transaction(() => {
        this.store.watchAnalysis.assertRun(runId);
        this.store.claims.assertWorker(runId);
        const run = this.store.run(runId);
        if (run.status !== 'running')
          throw new AppError(409, 'This model request is no longer running');
        const info = this.info(runId);
        if (!info) throw new AppError(409, 'This task has no model budget');
        if (model !== run.requestedModel)
          throw new AppError(403, 'A task model request cannot change its admitted model');
        const serialized = JSON.stringify(context);
        const bytes = Buffer.byteLength(serialized);
        const cap = Math.floor(wanted);
        if (!Number.isSafeInteger(cap) || cap < 1 || info.providerCalls >= info.maxProviderCalls)
          throw new AppError(429, 'Task provider-call budget is exhausted');
        const sequence = info.providerCalls + 1;
        this.store.db
          .prepare(
            'INSERT INTO app_model_calls(run_id,sequence,model,purpose,context_bytes,context_hash,token_cap) VALUES(?,?,?,?,?,?,?)',
          )
          .run(runId, sequence, model, purpose, bytes, digest(serialized), cap);
        return { sequence, maxTokens: cap };
      })
      .immediate();
  }
  settle(
    runId: string,
    sequence: number,
    usage: { input: number; output: number },
    error?: string,
  ) {
    const overrun = this.store.db
      .transaction(() => {
        this.store.claims.assertWorker(runId);
        const call = this.store.db
          .prepare('SELECT * FROM app_model_calls WHERE run_id=? AND sequence=?')
          .get(runId, sequence) as { token_cap: number; status: string } | undefined;
        if (!call || call.status !== 'reserved')
          throw new AppError(409, 'Model request receipt is missing or already settled');
        if (
          !Number.isSafeInteger(usage.input) ||
          usage.input < 0 ||
          !Number.isSafeInteger(usage.output) ||
          usage.output < 0
        )
          throw new AppError(502, 'Provider token usage is invalid; its reservation is retained');
        const overrun = usage.output > call.token_cap;
        this.store.db
          .prepare(
            'UPDATE app_model_calls SET status=?,output_tokens=?,input_tokens=?,error=? WHERE run_id=? AND sequence=?',
          )
          .run(
            error || overrun ? 'failed' : 'completed',
            usage.output,
            usage.input,
            overrun ? 'Provider exceeded its output-token cap' : (error ?? null),
            runId,
            sequence,
          );
        return overrun;
      })
      .immediate();
    if (overrun) throw new AppError(502, 'Provider exceeded its output-token cap');
  }
}
