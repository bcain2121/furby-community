import { scheduleAuthority } from './schedule-authority.js';
import { workspacePath } from './access-contracts.js';
import type { TaskCapabilityBinding } from './task-capability-contracts.js';
import type { AppStore } from './store.js';
import type { WorkspaceAccess } from './access.js';
import type { ComposioIntegrations } from './composio.js';
import { AppError } from './errors.js';
import { requireBackendGeneration } from '../operations/backend-state-compatibility.js';
import type {
  CreateTaskCapability,
  TaskCapabilityDependencies,
  TaskCapabilityDriver,
  TaskCapabilityRequest,
} from './task-capability-contracts.js';
import type { TaskCapabilityRequests } from './task-capability-requests.js';

export interface TaskPermissionBrokerOptions {
  watchAccountRevision?: (account: string) => string;
  store: AppStore;
  access: WorkspaceAccess;
  integrations?: ComposioIntegrations;
  ownerOperationDriver?: TaskCapabilityDriver;
  getCapabilityService?: () => TaskCapabilityRequests | undefined;
  cancelRun?: (runId: string) => void;
  wake?: () => void;
  clock?: () => number;
  operationTimeoutMs?: number;
}

/**
 * Trusted broker adapters for TaskCapabilityRequests (bc32842 + 4527ac8).
 * - Checks ONLY frozen authorizing parentGrantRevisions (never child grant set, preventing self-invalidation).
 * - Never enforces request.expiresAt or old worker lease inside assertCurrent (owned by core ledger).
 * - Invokes third assertCurrent callback INSIDE SQLite admission transaction using continuationKey as exact request_key.
 * - Closes source task & cancels orphan continuation runs on stale/cancelled or custody/integrity block.
 */
export type ReviewedWorkspaceGrantResource = Extract<
  CreateTaskCapability['resource'],
  { driver: 'workspace-grant' }
>;

export function parseWorkspaceGrantReceiptId(rawReceiptId: string): {
  grantId: string;
  receiptRevision: number | null;
} {
  const sep = rawReceiptId.indexOf(':');
  if (sep === -1) return { grantId: rawReceiptId, receiptRevision: null };
  const grantId = rawReceiptId.slice(0, sep);
  const revNum = Number(rawReceiptId.slice(sep + 1));
  if (!grantId || !Number.isInteger(revNum) || revNum < 1)
    throw new AppError(409, 'Workspace grant receipt encoding is invalid');
  return { grantId, receiptRevision: revNum };
}

export function verifyApprovedWorkspaceGrantReceipt(
  access: WorkspaceAccess,
  executorId: string,
  resource: ReviewedWorkspaceGrantResource,
  rawReceiptId: string,
  parentGrantRevisions: TaskCapabilityBinding['parentGrantRevisions'],
): { grantId: string; grantRevision: number; preExisting: boolean } {
  const { grantId, receiptRevision } = parseWorkspaceGrantReceiptId(rawReceiptId);
  let grant: ReturnType<WorkspaceAccess['get']>;
  try {
    grant = access.get(grantId);
  } catch {
    throw new AppError(409, 'Approved workspace grant was removed before task continuation');
  }
  const normalizedPath = workspacePath(resource.path);
  const expectedOps = (
    resource.scope === 'file'
      ? resource.operations.filter((op) => op !== 'list')
      : resource.operations
  )
    .slice()
    .sort();
  const actualOps = grant.operations.slice().sort();
  const opsMatch =
    expectedOps.length === actualOps.length &&
    expectedOps.every((op, idx) => op === actualOps[idx]);
  if (
    grant.status !== 'active' ||
    grant.agentId !== executorId ||
    grant.resourceAgentId !== resource.resourceAgentId ||
    grant.path !== normalizedPath ||
    grant.scope !== resource.scope ||
    grant.maxBytes !== resource.maxBytes ||
    grant.expiresAt !== null ||
    grant.delegableTo.length !== 0 ||
    !opsMatch
  ) {
    throw new AppError(
      409,
      'Approved workspace grant was revoked or changed before task continuation',
    );
  }
  const preExisting = parentGrantRevisions.find(
    (p) => p.driver === 'workspace-grant' && p.id === grantId,
  );
  if (receiptRevision !== null && grant.revision !== receiptRevision) {
    throw new AppError(409, 'Approved workspace grant revision drifted after receipt commit');
  }
  if (preExisting && grant.revision !== preExisting.revision) {
    throw new AppError(409, 'Pre-existing workspace grant changed revision while pending');
  }
  return { grantId, grantRevision: grant.revision, preExisting: !!preExisting };
}

function hasTerminalFailureEvidence(rawJson: string | null | undefined): boolean {
  if (!rawJson) return false;
  try {
    const parsed = JSON.parse(rawJson);
    return typeof parsed?.error === 'string' && parsed.error.length > 0;
  } catch {
    return false;
  }
}

export function assertTaskBindingCurrent(
  store: AppStore,
  access: WorkspaceAccess,
  b: TaskCapabilityBinding,
  options?: {
    approvedWorkspaceGrant?: {
      grantId: string;
      resource: ReviewedWorkspaceGrantResource;
    } | null;
    watchAccountRevision?: (account: string) => string;
  },
) {
  requireBackendGeneration(store.root, store.installationId, 9);
  const task = store.db
    .prepare('SELECT id,thread_id,executor_id,latest_run_id FROM app_tasks WHERE id=?')
    .get(b.taskId) as
    | { id: string; thread_id: string; executor_id: string; latest_run_id: string | null }
    | undefined;
  if (!task || task.thread_id !== b.threadId || task.executor_id !== b.executorId)
    throw new AppError(409, 'Task identity changed before capability check');
  if (store.minionDeletions.isDeleted(task.executor_id) || store.agent(task.executor_id).status !== 'active')
    throw new AppError(409, 'Executor Minion is no longer active');
  if (b.source.installationId !== store.installationId)
    throw new AppError(409, 'Capability request belongs to another installation');

  const holdSourcesOnDrift = () => {
    if (b.source.kind === 'schedule') {
      const s = store.schedules.row(b.source.id);
      if (s.status === 'active') {
        store.schedules.needsReview(
          s.id,
          'Executor permissions or intelligence changed while task permission was pending',
        );
      }
    } else if (b.source.kind === 'watch') {
      const w = store.watches.row(b.source.id);
      if (w.status === 'active') {
        store.watches.hold(
          w.id,
          'Watch account or executor authority changed while task permission was pending',
        );
      }
    }
    const bound = store.triggerHandoffs.taskOutputBinding(b.taskId);
    if (bound) {
      const h = store.triggerHandoffs.row(bound.handoff_id);
      if (h.status === 'active') {
        store.triggerHandoffs.needsReview(
          h.id,
          'Handoff source or executor authority changed while task permission was pending',
        );
      }
    }
  };

  let verifiedGrant: { grantId: string; grantRevision: number; preExisting: boolean } | null = null;
  if (options?.approvedWorkspaceGrant) {
    try {
      const checked = verifyApprovedWorkspaceGrantReceipt(
        access,
        b.executorId,
        options.approvedWorkspaceGrant.resource,
        options.approvedWorkspaceGrant.grantId,
        b.parentGrantRevisions,
      );
      verifiedGrant = checked;
    } catch (err) {
      holdSourcesOnDrift();
      throw err;
    }
  }

  if (b.source.kind === 'schedule') {
    const sched = store.schedules.row(b.source.id);
    if (sched.status !== 'active' || sched.definition_revision !== b.source.revision)
      throw new AppError(409, 'Schedule changed or is no longer active');
    const occ = store.db
      .prepare('SELECT authority_stamp FROM app_schedule_occurrences WHERE task_id=? ORDER BY rowid DESC LIMIT 1')
      .get(b.taskId) as { authority_stamp: string } | undefined;
    const fields = JSON.parse(sched.fields_json);
    let unfilteredStamp: string;
    let withoutDeltaStamp: string | null = null;
    try {
      unfilteredStamp = scheduleAuthority(store, fields).stamp;
      if (verifiedGrant && !verifiedGrant.preExisting && verifiedGrant.grantRevision === 1) {
        withoutDeltaStamp = scheduleAuthority(store, fields, {
          excludeWorkspaceGrantIds: [verifiedGrant.grantId],
        }).stamp;
      }
    } catch (err) {
      holdSourcesOnDrift();
      throw err;
    }
    const stampMatches =
      unfilteredStamp === sched.approved_stamp ||
      (withoutDeltaStamp !== null && withoutDeltaStamp === sched.approved_stamp);
    if (!stampMatches || (occ && occ.authority_stamp !== sched.approved_stamp)) {
      holdSourcesOnDrift();
      throw new AppError(409, 'Schedule authority changed while task permission was pending');
    }
  } else if (b.source.kind === 'watch') {
    const watch = store.watches.row(b.source.id);
    if (watch.status !== 'active' || watch.definition_revision !== b.source.revision)
      throw new AppError(409, 'Watch changed or is no longer active');
    const watchFields = store.watches.fields(watch);
    const acctRev = options?.watchAccountRevision
      ? options.watchAccountRevision(watchFields.source.account)
      : watch.account_revision;
    if (
      !watch.account_revision ||
      acctRev !== watch.account_revision ||
      store.watches.authority(watchFields, acctRev) !== watch.approved_stamp
    ) {
      holdSourcesOnDrift();
      throw new AppError(409, 'Watch authority changed while task permission was pending');
    }
  }

  const outBinding = store.triggerHandoffs.taskOutputBinding(b.taskId);
  if (outBinding) {
    const handoff = store.triggerHandoffs.row(outBinding.handoff_id);
    if (handoff.status !== 'active' || handoff.source_revision !== outBinding.source_revision)
      throw new AppError(409, 'Trigger handoff is no longer active');
    let unfilteredHandoffStamp: string;
    let withoutDeltaHandoffStamp: string | null = null;
    try {
      unfilteredHandoffStamp = store.triggerHandoffs.authority(handoff).stamp;
      if (verifiedGrant && !verifiedGrant.preExisting && verifiedGrant.grantRevision === 1) {
        withoutDeltaHandoffStamp = store.triggerHandoffs.authority(handoff, null, [
          verifiedGrant.grantId,
        ]).stamp;
      }
    } catch (err) {
      holdSourcesOnDrift();
      throw err;
    }
    const handoffMatches =
      unfilteredHandoffStamp === handoff.approved_stamp ||
      (withoutDeltaHandoffStamp !== null && withoutDeltaHandoffStamp === handoff.approved_stamp);
    if (!handoffMatches || handoff.approved_stamp !== outBinding.authority_stamp) {
      holdSourcesOnDrift();
      throw new AppError(409, 'Trigger handoff authority changed while permission was pending');
    }
  } else if (
    b.source.kind !== 'schedule' &&
    verifiedGrant &&
    !verifiedGrant.preExisting &&
    verifiedGrant.grantRevision !== 1
  ) {
    throw new AppError(409, 'Newly issued workspace grant changed revision before continuation');
  }
  for (const parent of b.parentGrantRevisions) {
    if (parent.driver === 'workspace-grant') {
      const g = access.get(parent.id);
      if (g.status !== 'active' || g.revision !== parent.revision)
        throw new AppError(409, 'Authorizing workspace envelope changed or was revoked');
    } else if (parent.driver === 'environment-key') {
      const row = store.db
        .prepare("SELECT revision FROM app_environment_entries WHERE id=? AND status='saved'")
        .get(parent.id) as { revision: number } | undefined;
      if (!row || row.revision !== parent.revision)
        throw new AppError(409, 'Authorizing Companion service key changed or was removed');
    } else if (parent.driver === 'extension-grant') {
      const ext = store.extensions.inspect(parent.id);
      if (ext.status !== 'enabled' || ext.revision !== parent.revision)
        throw new AppError(409, 'Authorizing extension changed or was disabled');
    } else if (parent.driver === 'integration-grant') {
      const conn = store.db
        .prepare('SELECT revision,status FROM app_connections WHERE id=?')
        .get(parent.id) as { revision: number; status: string } | undefined;
      if (
        !conn ||
        conn.status === 'removed' ||
        conn.status === 'disabled' ||
        conn.revision !== parent.revision
      )
        throw new AppError(409, 'Authorizing integration connection changed');
    }
  }
}

export function buildTaskCapabilityDependencies({
  store,
  access,
  watchAccountRevision,
  integrations,
  ownerOperationDriver,
  getCapabilityService,
  cancelRun,
  wake,
  clock = Date.now,
  operationTimeoutMs = 65_000,
}: TaskPermissionBrokerOptions): TaskCapabilityDependencies {
  const companion = () => store.agents().find((a) => a.role === 'companion')!;

  const verifyParentGrantRevisions = (
    parentGrantRevisions: CreateTaskCapability['binding']['parentGrantRevisions'],
  ) => {
    for (const parent of parentGrantRevisions) {
      if (parent.driver === 'workspace-grant') {
        const g = access.get(parent.id);
        if (g.status !== 'active' || g.revision !== parent.revision)
          throw new AppError(409, 'Authorizing workspace envelope changed or was revoked');
      } else if (parent.driver === 'environment-key') {
        const row = store.db
          .prepare("SELECT revision FROM app_environment_entries WHERE id=? AND status='saved'")
          .get(parent.id) as { revision: number } | undefined;
        if (!row || row.revision !== parent.revision)
          throw new AppError(409, 'Authorizing Companion service key changed or was removed');
      } else if (parent.driver === 'extension-grant') {
        const ext = store.extensions.inspect(parent.id);
        if (ext.status !== 'enabled' || ext.revision !== parent.revision)
          throw new AppError(409, 'Authorizing extension changed or was disabled');
      } else if (parent.driver === 'integration-grant') {
        const conn = store.db
          .prepare("SELECT revision,status FROM app_connections WHERE id=?")
          .get(parent.id) as { revision: number; status: string } | undefined;
        if (conn && (conn.status === 'removed' || conn.revision !== parent.revision))
          throw new AppError(409, 'Authorizing integration connection changed');
      }
    }
  };

  const assertCurrent = (request: CreateTaskCapability) => {
    let allowedDeltaId: string | null = null;
    if (
      request.resource.driver === 'workspace-grant' &&
      store.db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='app_task_capability_requests'")
        .get()
    ) {
      const saved = store.db
        .prepare(
          "SELECT status,grant_key,grant_receipt_json FROM app_task_capability_requests WHERE request_key=? AND status IN ('applying','uncertain','granted','resuming')",
        )
        .get(request.requestKey) as
        | { status: string; grant_key: string; grant_receipt_json: string | null }
        | undefined;
      if (saved?.grant_receipt_json) {
        try {
          allowedDeltaId = JSON.parse(saved.grant_receipt_json)?.receiptId ?? null;
        } catch {
          allowedDeltaId = null;
        }
      }
      if (!allowedDeltaId && saved?.grant_key) {
        const grantRow = store.db
          .prepare('SELECT grant_id FROM app_access_requests WHERE request_key=?')
          .get(saved.grant_key) as { grant_id: string } | undefined;
        allowedDeltaId = grantRow?.grant_id ?? null;
      }
    }
    assertTaskBindingCurrent(store, access, request.binding, {
      approvedWorkspaceGrant:
        allowedDeltaId && request.resource.driver === 'workspace-grant'
          ? { grantId: allowedDeltaId, resource: request.resource }
          : null,
      watchAccountRevision,
    });
    const task = store.db
      .prepare('SELECT latest_run_id FROM app_tasks WHERE id=?')
      .get(request.binding.taskId) as { latest_run_id: string | null } | undefined;
    if (!task || task.latest_run_id !== request.binding.latestRunId)
      throw new AppError(409, 'Task turn changed before capability check');
  };

  const assertOwner = (actorId: string, companionThreadId: string) => {
    const device = store.device(actorId);
    if (device.status !== 'active' || device.expiresAt <= clock())
      throw new AppError(401, 'This phone no longer has access');
    if (companionThreadId !== companion().mainThreadId)
      throw new AppError(403, 'Task capability review requires the main Companion conversation');
  };

  const workspaceDriver: TaskCapabilityDriver = {
    validate(request) {
      if (request.resource.driver !== 'workspace-grant') throw new AppError(400, 'Wrong driver');
      if (request.resource.parentGrantId !== null)
        throw new AppError(
          422,
          'Task workspace capability requests support owner root grants only (parentGrantId must be null)',
        );
      store.agent(request.resource.resourceAgentId);
    },
    async apply(ctx) {
      if (ctx.request.resource.driver !== 'workspace-grant') throw new AppError(400, 'Wrong driver');
      ctx.assertCurrent();
      const res = ctx.request.resource;
      const applied = access.createOwner({
        requestKey: ctx.operationKey,
        agentId: ctx.request.agentId,
        resourceAgentId: res.resourceAgentId,
        path: res.path,
        scope: res.scope,
        operations: res.operations,
        maxBytes: res.maxBytes,
        expiresAt: null,
        delegableTo: [],
      });
      return {
        status: 'applied',
        receipt: {
          operationKey: ctx.operationKey,
          resourceHash: ctx.resourceHash,
          receiptId: `${applied.grant.id}:${applied.grant.revision}`,
        },
      };
    },
    async reconcile(ctx) {
      const row = store.db
        .prepare('SELECT grant_id FROM app_access_requests WHERE request_key=?')
        .get(ctx.operationKey) as { grant_id: string } | undefined;
      if (!row) return { status: 'not-applied' };
      return {
        status: 'applied',
        receipt: {
          operationKey: ctx.operationKey,
          resourceHash: ctx.resourceHash,
          receiptId: row.grant_id,
        },
      };
    },
  };

  const environmentDriver: TaskCapabilityDriver = {
    validate(request) {
      if (request.resource.driver !== 'environment-key') throw new AppError(400, 'Wrong driver');
      const row = store.db
        .prepare("SELECT revision FROM app_environment_entries WHERE id=? AND agent_id=? AND status='saved'")
        .get(request.resource.entryId, companion().id) as { revision: number } | undefined;
      if (!row || row.revision !== request.resource.entryRevision)
        throw new AppError(409, 'Saved service key changed or was not found');
    },
    async apply(ctx) {
      if (ctx.request.resource.driver !== 'environment-key') throw new AppError(400, 'Wrong driver');
      ctx.assertCurrent();
      const res = ctx.request.resource;
      const receipt = store.environment.share(companion().id, res.entryId, ctx.ownerDecision.actorId, {
        requestKey: ctx.operationKey,
        revision: res.entryRevision,
        agentId: ctx.request.agentId,
      });
      return {
        status: 'applied',
        receipt: {
          operationKey: ctx.operationKey,
          resourceHash: ctx.resourceHash,
          receiptId: receipt.entryId,
        },
      };
    },
    async reconcile(ctx) {
      const row = store.db
        .prepare('SELECT entry_id FROM app_environment_receipts WHERE request_key=?')
        .get(ctx.operationKey) as { entry_id: string } | undefined;
      if (!row) return { status: 'not-applied' };
      return {
        status: 'applied',
        receipt: {
          operationKey: ctx.operationKey,
          resourceHash: ctx.resourceHash,
          receiptId: row.entry_id,
        },
      };
    },
  };

  const extensionDriver: TaskCapabilityDriver = {
    validate(request) {
      if (request.resource.driver !== 'extension-grant') throw new AppError(400, 'Wrong driver');
      const ext = store.extensions.inspect(request.resource.extensionId);
      if (ext.status !== 'enabled' || ext.revision !== request.resource.extensionRevision)
        throw new AppError(409, 'Extension is disabled or changed revision');
    },
    async apply(ctx) {
      if (ctx.request.resource.driver !== 'extension-grant') throw new AppError(400, 'Wrong driver');
      ctx.assertCurrent();
      const res = ctx.request.resource;
      const extRow = store.db
        .prepare('SELECT active_hash,revision FROM app_extensions WHERE id=?')
        .get(res.extensionId) as { active_hash: string; revision: number } | undefined;
      if (!extRow || extRow.revision !== res.extensionRevision)
        throw new AppError(409, 'Extension revision changed before share');
      try {
        await store.extensions.perform(
          `device:${ctx.ownerDecision.actorId}`,
          ctx.operationKey,
          {
            action: 'share',
            id: res.extensionId,
            agentId: ctx.request.agentId,
            tools: res.tools,
            enabled: true,
          },
          ctx.assertCurrent,
          ctx.signal,
          { hash: extRow.active_hash, revision: extRow.revision },
        );
        return {
          status: 'applied',
          receipt: {
            operationKey: ctx.operationKey,
            resourceHash: ctx.resourceHash,
            receiptId: `${res.extensionId}:${ctx.request.agentId}`,
          },
        };
      } catch {
        const opRow = store.db
          .prepare('SELECT status,result_json FROM app_extension_operations WHERE request_key=?')
          .get(ctx.operationKey) as { status: string; result_json: string | null } | undefined;
        if (opRow?.status === 'failed' && hasTerminalFailureEvidence(opRow.result_json))
          return {
            status: 'failed',
            receipt: {
              operationKey: ctx.operationKey,
              resourceHash: ctx.resourceHash,
              receiptId: ctx.operationKey,
            },
          };
        if (opRow?.status === 'succeeded')
          return {
            status: 'applied',
            receipt: {
              operationKey: ctx.operationKey,
              resourceHash: ctx.resourceHash,
              receiptId: `${res.extensionId}:${ctx.request.agentId}`,
            },
          };
        return { status: 'uncertain' };
      }
    },
    async reconcile(ctx) {
      const row = store.db
        .prepare('SELECT status,result_json FROM app_extension_operations WHERE request_key=?')
        .get(ctx.operationKey) as { status: string; result_json: string | null } | undefined;
      if (!row) return { status: 'not-applied' };
      if (row.status === 'succeeded')
        return {
          status: 'applied',
          receipt: {
            operationKey: ctx.operationKey,
            resourceHash: ctx.resourceHash,
            receiptId: `${(ctx.request.resource as any).extensionId}:${ctx.request.agentId}`,
          },
        };
      if (row.status === 'failed' && hasTerminalFailureEvidence(row.result_json))
        return {
          status: 'failed',
          receipt: {
            operationKey: ctx.operationKey,
            resourceHash: ctx.resourceHash,
            receiptId: ctx.operationKey,
          },
        };
      return { status: 'uncertain' };
    },
  };

  const integrationDriver: TaskCapabilityDriver | undefined = integrations
    ? {
        validate(request) {
          if (request.resource.driver !== 'integration-grant') throw new AppError(400, 'Wrong driver');
          integrations.validateTaskGrantRequest(request.resource, request.binding);
        },
        async apply(ctx) {
          if (ctx.request.resource.driver !== 'integration-grant')
            throw new AppError(400, 'Wrong driver');
          ctx.assertCurrent();
          const res = ctx.request.resource;
          const out = await integrations.grantFromOwnerDecision(
            ctx.ownerDecision.actorId,
            {
              requestKey: ctx.operationKey,
              connectionId: res.connectionId,
              searchId: res.searchId,
              toolkit: res.toolkit,
              accountId: res.accountId,
              agentId: ctx.request.agentId,
            },
            ctx.request.binding,
            ctx.assertCurrent,
          );
          if (out.status === 'applied')
            return {
              status: 'applied',
              receipt: {
                operationKey: ctx.operationKey,
                resourceHash: ctx.resourceHash,
                receiptId: out.operationId!,
              },
            };
          if (out.status === 'failed' && out.operationId)
            return {
              status: 'failed',
              receipt: {
                operationKey: ctx.operationKey,
                resourceHash: ctx.resourceHash,
                receiptId: out.operationId,
              },
            };
          return { status: 'uncertain' };
        },
        async reconcile(ctx) {
          const row = store.db
            .prepare('SELECT id,status,result_json FROM app_integration_operations WHERE request_key=?')
            .get(ctx.operationKey) as
            | { id: string; status: string; result_json: string | null }
            | undefined;
          if (!row) return { status: 'not-applied' };
          if (row.status === 'succeeded')
            return {
              status: 'applied',
              receipt: {
                operationKey: ctx.operationKey,
                resourceHash: ctx.resourceHash,
                receiptId: row.id,
              },
            };
          if (row.status === 'failed' && hasTerminalFailureEvidence(row.result_json))
            return {
              status: 'failed',
              receipt: {
                operationKey: ctx.operationKey,
                resourceHash: ctx.resourceHash,
                receiptId: row.id,
              },
            };
          return { status: 'uncertain' };
        },
      }
    : undefined;

  return {
    drivers: {
      'workspace-grant': workspaceDriver,
      'environment-key': environmentDriver,
      'extension-grant': extensionDriver,
      ...(integrationDriver ? { 'integration-grant': integrationDriver } : {}),
      ...(ownerOperationDriver ? { 'owner-tool-operation': ownerOperationDriver } : {}),
    },
    assertCurrent,
    assertOwner,
    async resume(request: TaskCapabilityRequest, continuationKey: string, assertLive: () => void) {
      const resumed = store.resumeTaskFromCapabilityDecision(request, continuationKey, assertLive);
      wake?.();
      return resumed;
    },
    onChange(request) {
      const svc = getCapabilityService?.();
      const block = svc ? svc.blockingReason(request.id) : null;
      if (request.status === 'stale' || request.status === 'cancelled' || block !== null) {
        store.closeTaskFromBlockedCapability(request, block, cancelRun);
      } else if (
        svc &&
        (request.status === 'approved' ||
          (['denied', 'failed', 'expired'].includes(request.status) &&
            request.resumeStatus === 'pending'))
      ) {
        queueMicrotask(() => {
          void svc.process(request.id).catch(() => {});
        });
      }
      store.event('chat.updated', { cardId: request.id }, companion().id, request.companionThreadId);
    },
    wake,
    clock,
    operationTimeoutMs,
  };
}


export class TaskCapabilityRecoveryLoop {
  private timer?: NodeJS.Timeout;
  private pending?: Promise<void>;
  private stopping = false;

  constructor(
    private readonly service: TaskCapabilityRequests,
    private readonly intervalMs = 5_000,
  ) {}

  start() {
    if (this.timer || this.stopping) return;
    const poll = () => {
      void this.tick().catch(() => {});
    };
    this.timer = setInterval(poll, this.intervalMs);
    this.timer.unref();
    poll();
  }

  tick(): Promise<void> {
    if (this.stopping) return Promise.resolve();
    if (this.pending) return this.pending;
    this.pending = this.service
      .recover()
      .then(() => undefined)
      .finally(() => {
        this.pending = undefined;
      });
    return this.pending;
  }

  async stop() {
    this.stopping = true;
    clearInterval(this.timer);
    await this.pending;
  }
}
