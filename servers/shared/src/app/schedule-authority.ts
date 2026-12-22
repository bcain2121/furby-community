import type { AppStore } from './store.js';
import { AppError } from './errors.js';
import { WorkspaceAccess } from './access.js';
import { modelThinkingSchema, type AppModelDescriptor } from './model-policy-contracts.js';
import type { ScheduleFields } from './schedule-contracts.js';
import { scheduleDigest } from './schedule-definitions.js';

/** Current authority is checked at review, admission and the atomic queued-to-running claim. */
export function scheduleAuthority(
  store: AppStore,
  fields: ScheduleFields,
  options?: { excludeWorkspaceGrantIds?: readonly string[] },
) {
  const executor = store.agent(fields.executorId);
  if (executor.status !== 'active')
    throw new AppError(409, 'Resume this identity before starting scheduled work');
  const pinned = !!(fields.modelPin || fields.thinkingPin);
  const policy = fields.modelRoute
    ? store.modelPolicies.route(executor.id, fields.modelRoute)
    : store.modelPolicies.get(executor.id);
  const model = pinned
    ? (fields.modelPin ?? executor.model)
    : (fields.modelRoute?.model ?? executor.model);
  const thinking = modelThinkingSchema.parse(
    pinned
      ? (fields.thinkingPin ?? executor.thinking)
      : (fields.modelRoute?.thinking ?? executor.thinking),
  );
  const companion = store.agents().find((agent) => agent.role === 'companion')!;
  const recipient = fields.returnTo === 'executor' ? executor : companion;
  if (recipient.status !== 'active')
    throw new AppError(409, 'The result destination is paused or archived');
  const excluded = new Set(options?.excludeWorkspaceGrantIds ?? []);
  const workspaceGrants = new WorkspaceAccess(store)
    .forActor(executor.id)
    .filter((g) => !excluded.has(g.id))
    .sort((a, b) => a.id.localeCompare(b.id));
  const links = store.db
    .prepare('SELECT id FROM app_peer_links WHERE sender_id=? ORDER BY id')
    .all(executor.id) as { id: string }[];
  const peerPermissions = links
    .map(({ id }) => store.peerLinks.get(id))
    .filter((link) => link.status === 'active');
  const limits = {
    maxSeconds: Math.min(fields.maxSeconds, policy.maxSeconds),
    maxToolCalls: Math.min(fields.maxToolCalls, policy.maxToolCalls),
    maxOutputTokens: policy.maxOutputTokens,
    maxProviderCalls: policy.maxProviderCalls,
    maxContextBytes: policy.maxContextBytes,
  };
  const stamp = scheduleDigest({
    executorId: executor.id,
    model,
    thinking,
    policy,
    returnAgentId: recipient.id,
    returnThreadId: recipient.mainThreadId,
    workspaceGrants,
    peerPermissions,
  });
  return {
    model,
    thinking,
    policyRevision: policy.revision,
    ...limits,
    returnAgentId: recipient.id,
    returnThreadId: recipient.mainThreadId,
    workspaceGrants,
    peerPermissions,
    stamp,
  };
}
export function validateScheduleModel(
  store: AppStore,
  models: AppModelDescriptor[],
  model: string,
  thinking: string,
) {
  const descriptor = models.find((item) => item.id === model);
  if (!descriptor?.thinkingLevels)
    throw new AppError(400, 'Task thinking support is unavailable for this model');
  store.modelPolicies.validateModel(models, model, thinking);
  if (descriptor.taskCompatible !== true)
    throw new AppError(400, 'Review a configured physical model for scheduled work');
}
