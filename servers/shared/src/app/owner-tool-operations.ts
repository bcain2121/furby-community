import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import type { AppStore } from './store.js';
import { AppError } from './errors.js';
import { currentWorkerClaim } from './work-claims.js';
import type { TaskCapabilityBinding, TaskCapabilityDriver, TaskCapabilityDriverContext } from './task-capability-contracts.js';
import { taskCapabilityBindingSchema } from './task-capability-contracts.js';
import { taskCapabilityHash } from './task-capability-requests.js';
import { OwnerNativeExecutor, snapshotOwnerFile } from './owner-native-executor.js';
import { OWNER_OPERATION_LIMITS as LIMITS, ownerOperationPayloadSchema, ownerOperationReviewSchema, ownerOperationResultSchema,
  type OwnerOperationPayload, type OwnerOperationDependencies } from './owner-tool-operation-contracts.js';

const stable = (value: unknown): string => {
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.entries(value).sort(([a],[b]) => a.localeCompare(b))
    .map(([key,item]) => JSON.stringify(key) + ':' + stable(item)).join(',') + '}';
  return JSON.stringify(value);
};
export const ownerOperationCanonicalJson = (payload: OwnerOperationPayload) => stable({ version: 'owner-operation-v1', payload });
const sha = (text: string) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');
type Row = {
  id:string; task_id:string; agent_id:string; thread_id:string; run_id:string; request_key:string;
  binding_json:string; payload_json:string; operation_hash:string; review_ref:string; revision:number;
  status:string; operation_key:string|null; resource_hash:string|null; capability_request_id:string|null;
  owner_actor_id:string|null; decision_key:string|null; receipt_id:string|null; result_json:string|null;
};
export function installOwnerToolOperationSchema(db: Database.Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS app_owner_tool_operations(
    id TEXT PRIMARY KEY,task_id TEXT NOT NULL REFERENCES app_tasks(id),agent_id TEXT NOT NULL REFERENCES app_agents(id),
    thread_id TEXT NOT NULL REFERENCES app_threads(id),run_id TEXT NOT NULL REFERENCES app_runs(id),
    request_key TEXT NOT NULL UNIQUE,binding_json TEXT NOT NULL,payload_json TEXT NOT NULL,
    operation_hash TEXT NOT NULL,review_ref TEXT NOT NULL UNIQUE,revision INTEGER NOT NULL,status TEXT NOT NULL,
    operation_key TEXT UNIQUE,resource_hash TEXT,capability_request_id TEXT,owner_actor_id TEXT,decision_key TEXT,
    receipt_id TEXT UNIQUE,result_json TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS app_owner_tool_task ON app_owner_tool_operations(task_id,status);
    CREATE INDEX IF NOT EXISTS app_owner_tool_owner ON app_owner_tool_operations(agent_id,status);`);
}
/** Protected exact payloads and one-operation receipts; all public routes are read-only. */
export class OwnerToolOperations {
  readonly native: OwnerNativeExecutor;
  private stopped = false;
  private live = new Map<string, Promise<any>>();
  constructor(private store: AppStore, private deps: OwnerOperationDependencies) {
    this.native = new OwnerNativeExecutor(deps);
  }
  private outside() {
    if (this.stopped || !this.store.db.open) throw new AppError(503, 'Owner operation broker stopped');
    if (this.store.db.inTransaction) throw new AppError(409, 'Owner effects require a committed decision outside any outer transaction');
  }
  private row(id:string) {
    const row = this.store.db.prepare('SELECT * FROM app_owner_tool_operations WHERE id=?').get(id) as Row|undefined;
    if (!row) throw new AppError(404, 'Owner operation not found');
    return row;
  }
  private payload(row:Row) {
    if(sha(row.payload_json)!==row.operation_hash) throw new AppError(409,'Protected exact operation payload integrity failed');
    const parsed=JSON.parse(row.payload_json);
    if(parsed.version!=='owner-operation-v1') throw new AppError(409,'Unknown protected operation format');
    return ownerOperationPayloadSchema.parse(parsed.payload);
  }
  private binding(row:Row):TaskCapabilityBinding { return JSON.parse(row.binding_json); }
  private resource(row:Row) {
    return { driver:'owner-tool-operation' as const, operationId:row.id, operationRevision:row.revision,
      operationHash:row.operation_hash, operationKind:this.payload(row).kind, reviewRef:row.review_ref };
  }
  prepare(runId:string, callId:string, binding:TaskCapabilityBinding, raw:unknown) {
    this.outside();
    binding=taskCapabilityBindingSchema.parse(binding);
    if(binding.runId!==runId || binding.source.installationId!==this.store.installationId) throw new AppError(409,'Operation source binding changed');
    const claim=currentWorkerClaim(), run=this.store.run(runId), task=this.store.db.prepare('SELECT executor_id,thread_id,latest_run_id FROM app_tasks WHERE id=?').get(binding.taskId) as any;
    if (!claim || claim.runId!==runId || claim.fence!==binding.fence || !this.store.claims.current(claim) ||
      run.status!=='running' || run.origin!=='task' || run.taskId!==binding.taskId || run.agentId!==binding.executorId ||
      run.threadId!==binding.threadId || !task || task.executor_id!==run.agentId || task.thread_id!==run.threadId ||
      task.latest_run_id!==run.id || binding.latestRunId!==run.id ||
      this.store.agent(run.agentId).role!=='minion' || this.store.agent(run.agentId).status!=='active' ||
      this.store.minionDeletions.isDeleted(run.agentId) || this.store.peers.workForRun(runId) ||
      this.store.watchAnalysis.forRun(runId) || this.store.peers.isPeerThread(run.threadId) ||
      this.store.watchAnalysis.forThread(run.threadId))
      throw new AppError(403, 'Only the actual current ordinary Minion task can propose this operation');
    if (!callId || callId.length>200) throw new AppError(400, 'Invalid server tool call identity');
    this.deps.assertSourceCurrent(binding);
    const proposal=raw as any;
    // The trusted broker, not model JSON, records the current file precondition.
    const fields=ownerOperationPayloadSchema.parse(proposal && ['host-read','host-edit','host-write'].includes(proposal.kind)
      ? {...proposal, expected:{exists:false,sha256:null,bytes:0}} : proposal);
    const payload:OwnerOperationPayload = 'path' in fields ? {...fields,expected:snapshotOwnerFile(fields.path)} : fields;
    this.native.validate(payload);
    const canonicalJson=ownerOperationCanonicalJson(payload);
    if (Buffer.byteLength(canonicalJson)>LIMITS.resultBytes) throw new AppError(413, 'Exact operation review exceeds the bounded limit');
    const key=taskCapabilityHash({kind:'owner-operation',runId,callId});
    const accepted=this.store.db.transaction(()=>{
      this.store.claims.assertWorker(runId); this.deps.assertSourceCurrent(binding);
      const latest=this.store.db.prepare('SELECT latest_run_id FROM app_tasks WHERE id=?').get(binding.taskId) as {latest_run_id:string};
      if(this.store.run(runId).status!=='running' || latest.latest_run_id!==runId)
        throw new AppError(409,'Operation task turn changed');
      const prior=this.store.db.prepare('SELECT * FROM app_owner_tool_operations WHERE request_key=?').get(key) as Row|undefined;
      if (prior) {
        if (prior.payload_json!==canonicalJson || prior.binding_json!==JSON.stringify(binding)) throw new AppError(409,'Operation call identity conflict');
        return prior;
      }
      const count=this.store.db.prepare('SELECT count(*) AS n FROM app_owner_tool_operations').get() as {n:number};
      if(count.n>=LIMITS.retained) throw new AppError(429,'Owner operation ledger is full');
      const id=crypto.randomUUID(), at=new Date(this.deps.clock?.()??Date.now()).toISOString();
      this.store.db.prepare(`INSERT INTO app_owner_tool_operations(id,task_id,agent_id,thread_id,run_id,request_key,binding_json,payload_json,
        operation_hash,review_ref,revision,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,1,'prepared',?,?)`)
        .run(id,binding.taskId,binding.executorId,binding.threadId,runId,key,JSON.stringify(binding),canonicalJson,sha(canonicalJson),crypto.randomUUID(),at,at);
      return this.row(id);
    }).immediate();
    return { resource:this.resource(accepted), argsHash:accepted.operation_hash };
  }
  private assertCapability(row:Row, request:TaskCapabilityDriverContext['request']) {
    const resource=this.resource(row);
    if (taskCapabilityHash(resource)!==taskCapabilityHash(request.resource) || request.argsHash!==row.operation_hash ||
      request.taskId!==row.task_id || request.threadId!==row.thread_id || request.agentId!==row.agent_id ||
      taskCapabilityHash(request.binding)!==taskCapabilityHash(this.binding(row)))
      throw new AppError(409,'Capability is not bound to this exact operation and source task');
  }
  private ownerRow(id:string,requestId:string,reviewRef:string,actorId:string) {
    const row=this.row(id);
    this.assertCapability(row,this.deps.capabilityForOwner(requestId,actorId));
    if(row.review_ref!==reviewRef) throw new AppError(409,'Exact operation review changed');
    return row;
  }
  reviewForOwner(id:string,requestId:string,reviewRef:string,actorId:string) {
    const row=this.ownerRow(id,requestId,reviewRef,actorId);
    return ownerOperationReviewSchema.parse({operationId:row.id,operationRevision:row.revision,
      operationHash:row.operation_hash,operationKind:this.payload(row).kind,reviewRef:row.review_ref,
      taskId:row.task_id,threadId:row.thread_id,agentId:row.agent_id,payload:this.payload(row),canonicalJson:row.payload_json,
      hashAlgorithm:'sha256-canonical-json-v1'});
  }
  private result(row:Row) {
    return ownerOperationResultSchema.parse({operationId:row.id,operationRevision:row.revision,operationHash:row.operation_hash,
      reviewRef:row.review_ref,status:row.status,receiptId:row.receipt_id,result:row.result_json?JSON.parse(row.result_json):null});
  }
  resultForOwner(id:string,requestId:string,reviewRef:string,actorId:string) { return this.result(this.ownerRow(id,requestId,reviewRef,actorId)); }
  resultForRun(runId:string,id:string) {
    const row=this.row(id), run=this.store.run(runId), claim=currentWorkerClaim();
    if(!claim || claim.runId!==runId || !this.store.claims.current(claim) || run.status!=='running' || run.origin!=='task' ||
      run.taskId!==row.task_id || run.threadId!==row.thread_id || run.agentId!==row.agent_id ||
      this.store.agent(run.agentId).status!=='active' || this.store.minionDeletions.isDeleted(run.agentId))
      throw new AppError(403,'Operation result belongs only to its current source task or owner');
    const task=this.store.db.prepare('SELECT latest_run_id FROM app_tasks WHERE id=?').get(row.task_id) as {latest_run_id:string};
    if(task.latest_run_id!==runId) throw new AppError(409,'Operation result task turn changed');
    this.deps.assertSourceCurrent(this.binding(row));
    if(!row.capability_request_id || !row.operation_key) throw new AppError(409,'Operation has no authorized dispatch receipt');
    return this.result(row);
  }
  readonly driver:TaskCapabilityDriver = {
    validate: input => {
      if(input.resource.driver!=='owner-tool-operation') throw new AppError(400,'Wrong owner operation driver');
      const row=this.row(input.resource.operationId);
      this.assertCapability(row,{...input,taskId:input.binding.taskId,threadId:input.binding.threadId,agentId:input.binding.executorId} as any);
      this.deps.assertSourceCurrent(this.binding(row)); this.native.validate(this.payload(row));
    },
    apply: async context => {
      this.outside();
      if(context.request.resource.driver!=='owner-tool-operation') throw new AppError(400,'Wrong owner operation');
      const id=context.request.resource.operationId;
      const row=this.row(id); this.assertCapability(row,context.request);
      if(row.operation_key) return this.reconcile(row,context);
      context.assertCurrent();
      const approval=this.store.db.prepare('SELECT status,grant_key,decision_actor_id,decision_key,decision_choice FROM app_task_capability_requests WHERE id=?')
        .get(context.request.id) as {status:string;grant_key:string;decision_actor_id:string;decision_key:string;decision_choice:string}|undefined;
      if(!approval || approval.status!=='applying' || approval.grant_key!==context.operationKey ||
        approval.decision_choice!=='approve' || approval.decision_actor_id!==context.ownerDecision.actorId ||
        approval.decision_key!==context.ownerDecision.requestKey)
        throw new AppError(403,'Only the actual committed authenticated approval may dispatch this operation');
      this.assertCapability(row,this.deps.capabilityForOwner(context.request.id,context.ownerDecision.actorId));
      const claimed=this.store.db.transaction(()=>{
        context.assertCurrent();
        const current=this.row(id);
        if(current.status!=='prepared' || current.operation_key) return false;
        this.store.db.prepare(`UPDATE app_owner_tool_operations SET status='dispatching',operation_key=?,resource_hash=?,
          capability_request_id=?,owner_actor_id=?,decision_key=?,updated_at=? WHERE id=? AND status='prepared'`)
          .run(context.operationKey,context.resourceHash,context.request.id,context.ownerDecision.actorId,context.ownerDecision.requestKey,
            new Date().toISOString(),id);
        return true;
      }).immediate();
      if(!claimed) return this.reconcile(this.row(id),context);
      const operation=(async()=>{
        let outcome;
        try {
          // Intent is durable BEFORE an actual native tool or bounded MCP call starts.
          this.outside(); context.assertCurrent();
          outcome=await this.native.execute(this.payload(row),{
            principal:{...context.ownerDecision,operationKey:context.operationKey,resourceHash:context.resourceHash},
            signal:context.signal,assertCurrent:context.assertCurrent,
          });
        } catch { outcome={status:'uncertain' as const,result:{message:'Outcome unknown; this operation was not repeated.'}}; }
        if(!this.store.db.open || this.store.db.inTransaction) return {status:'uncertain' as const};
        const current=this.row(id);
        if(current.operation_key!==context.operationKey) return {status:'uncertain' as const};
        let resultJson=JSON.stringify(outcome.result);
        if(Buffer.byteLength(resultJson)>LIMITS.resultBytes) resultJson=JSON.stringify({truncated:true,resultHash:sha(resultJson),message:'Result exceeded the bounded return limit'});
        const receipt=outcome.status==='uncertain'?null:crypto.randomUUID();
        this.store.db.prepare('UPDATE app_owner_tool_operations SET status=?,receipt_id=?,result_json=?,updated_at=? WHERE id=? AND operation_key=?')
          .run(outcome.status,receipt,resultJson,new Date().toISOString(),id,context.operationKey);
        return this.reconcile(this.row(id),context);
      })();
      this.live.set(id,operation);
      try { return await operation; } finally { this.live.delete(id); }
    },
    reconcile: async context => {
      if(context.request.resource.driver!=='owner-tool-operation') throw new AppError(400,'Wrong owner operation');
      return this.reconcile(this.row(context.request.resource.operationId),context);
    },
  };
  private reconcile(row:Row,context:TaskCapabilityDriverContext) {
    this.assertCapability(row,context.request);
    if(row.operation_key && (row.operation_key!==context.operationKey || row.resource_hash!==context.resourceHash ||
       row.capability_request_id!==context.request.id)) throw new AppError(409,'Owner operation dispatch binding conflict');
    if((row.status==='applied'||row.status==='failed') && row.receipt_id)
      return {status:row.status,receipt:{operationKey:context.operationKey,resourceHash:context.resourceHash,receiptId:row.receipt_id}} as
        {status:'applied'|'failed';receipt:{operationKey:string;resourceHash:string;receiptId:string}};
    // A prepared/dispatching/uncertain row is NEVER proof of absence. No blind automatic retry.
    return {status:'uncertain' as const};
  }
  deleteForAgent(agentId:string) { this.outside(); return this.store.db.prepare('DELETE FROM app_owner_tool_operations WHERE agent_id=?').run(agentId).changes; }
  scrubForAgent(agentId:string) { return this.deleteForAgent(agentId); }
  stop() { this.stopped=true; this.native.stop(); return Promise.allSettled([...this.live.values()]).then(()=>undefined); }
}
