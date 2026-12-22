import { TriggerHandoffStore } from './trigger-handoffs.js';
import { installMinionDeletionSchema } from './minion-deletion-schema.js';
import { MinionDeletions } from './minion-deletions.js';
import {
  installPairingEnrollment,
  requirePairingWindow,
  openPairingWindow,
  closePairingWindow,
  pairingWindow,
} from './pairing-enrollment.js';
import { CommitWake } from './commit-wake.js';
import crypto from 'node:crypto';
import {
  CompanionSetup,
  installCompanionSetupSchema,
  initializeCompanionSetup,
} from './companion-setup.js';
import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { openDatabase } from '../db/database.js';
import { APP_LIMITS } from './contracts.js';
import { BROWSER_HANDOFF_VISIBLE_RUN_INPUT } from '../runtime/app-assignment-intake.js';
import { installTaskSchema } from './task-schema.js';
import { installWorkspaceSchema } from './workspace-schema.js';
import { installLearningSchema } from './learning-schema.js';
import { LearningRegistry } from './learning.js';
import { installAppCompactionSchema } from './compaction-schema.js';
import {
  AppWorkClaims,
  installWorkClaimSchema,
  currentWorkerClaim,
  withoutWorkerClaim,
} from './work-claims.js';
import { installNativeCheckpointSchema } from './native-checkpoints.js';
import { installArtifactSchema } from './artifact-contracts.js';
import { ArtifactLibrary } from './artifacts.js';
import { AttachmentInputs } from './attachments.js';
import { installAttachmentSchema } from './attachment-contracts.js';
import { VoiceInputs } from './voice.js';
import { installVoiceSchema } from './voice-contracts.js';
import { SavedSearch } from './search.js';
import { installPeerSchema } from './peer-schema.js';
import { PeerLinks } from './peer-links.js';
import { PeerContexts } from './peer-contexts.js';
import { AppPeers } from './peers.js';
import { installModelPolicySchema } from './model-policy-schema.js';
import { AppModelPolicies } from './model-policy.js';
import { AppRunRecovery } from './run-recovery.js';
import type { RunRecoveryView } from './run-recovery-contracts.js';
import { AppError } from './errors.js';
import type { TaskCapabilityRequest } from './task-capability-contracts.js';
import { installDeviceSchema, devicePage, getDevice, revokeDevice } from './devices.js';
import { rejectAuthChatInput } from './auth-input-policy.js';
import { GmailDrafts } from './gmail-drafts.js';
import { MessageDrafts } from './message-drafts.js';
import { NotificationPolicy } from './notification-policy.js';
import { NoticeDeliveries } from './notice-deliveries.js';
import { installScheduleSchema } from './schedule-schema.js';
import { ScheduleDefinitions } from './schedule-definitions.js';
import { APP_HTTP_LIMITS } from './http-limits.js';
import { AppAttention, installAttentionSchema, captureAttention } from './attention.js';
import { installDirectorySchema } from './directory-contracts.js';
import { AppDirectoryGate } from './directory-gate.js';
import { AppEnvironment } from './environment.js';
import { IntegrationRoutes } from './integration-routes.js';
import { AppExtensions } from './extensions.js';
import { installComposioActionSchema } from './composio-actions.js';
import { AutomaticMemory } from './automatic-memory.js';
import { ChatStopCommands } from './chat-stop-commands.js';
import { DebugHistory } from './debug-history.js';
import { WatchDefinitions } from './watch-definitions.js';
import { WatchAnalysisState } from './watch-analysis-state.js';
import { RuleDrafts } from './rule-drafts.js';
import { ChatInteractions } from './chat-interactions.js';
import { AppCustomCards } from './custom-cards.js';
import { assertNoRecoveryHold } from '../operations/recovery-hold.js';
import { assertOpenedTransferReceipt } from '../operations/planned-transfer-runtime.js';
import { installRecoverySchema, assertRecoveryReceipt } from '../operations/recovery-runtime.js';
import { assertBackendGeneration } from '../operations/backend-state-compatibility.js';
import { assertSelectedCode, appModuleCodeRoot } from '../operations/backend-selection.js';

export { AppError } from './errors.js';
export const uuid = () => crypto.randomUUID();
export const now = () => new Date().toISOString();
const hash = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
export interface Appearance {
  mode: 'character' | 'image';
  shape: string;
  color: string;
  face: string;
  glasses?: string;
  imageId?: string;
}
export interface AppAgent {
  id: string;
  role: 'companion' | 'minion';
  parentId: string | null;
  name: string;
  purpose: string;
  soul: string;
  instructions: string;
  appearance: Appearance;
  model: string;
  thinking: string;
  status: 'active' | 'paused' | 'archived';
  revision: number;
  mainThreadId: string;
}
export interface AppRun {
  id: string;
  threadId: string;
  agentId: string;
  status: string;
  input: string;
  requestKey: string;
  requestedModel: string;
  effectiveModel: string | null;
  output: string;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  origin?: 'owner' | 'task' | 'return';
  taskId?: string | null;
  senderAgentId?: string | null;
  modelPinned?: boolean;
  modelReason?: string | null;
  modelPolicy?: ReturnType<AppModelPolicies['info']>;
  recovery?: RunRecoveryView;
  retryOf?: string | null;
}
export interface RunAdmissionOptions {
  origin?: 'owner' | 'task' | 'return';
  taskId?: string;
  senderAgentId?: string;
  modelPin?: string;
  thinkingPin?: string;
  attachmentVersionIds?: string[];
  voiceSource?: { id: string; revision: number };
  replyToMessageId?: string;
  peerWorkId?: string;
  peerReturnSource?: string;
  taskContinuationSource?: string;
  internalBrowserHandoffId?: string;
  /** Set by direct chat transports only, never parsed from client input. */
  directChat?: true;
}

export class AppStore {
  private expiredEventStatement?: Database.Statement;
  private streamingStatement?: Database.Statement;
  private cursorStatement?: Database.Statement;
  private watermarkStatement?: Database.Statement;
  private eventPageStatement?: Database.Statement;
  private runRequestStatement?: Database.Statement;
  readonly db: Database.Database;
  readonly changes: CommitWake;
  readonly ownerId: string;
  readonly installationId: string;
  readonly knowledge: LearningRegistry;
  readonly claims: AppWorkClaims;
  readonly artifacts: ArtifactLibrary;
  readonly attachments: AttachmentInputs;
  readonly voice: VoiceInputs;
  readonly search: SavedSearch;
  readonly peerLinks: PeerLinks;
  readonly peerContexts: PeerContexts;
  readonly peers: AppPeers;
  readonly modelPolicies: AppModelPolicies;
  readonly gmailDrafts: GmailDrafts;
  readonly messageDrafts: MessageDrafts;
  onDispatchTransition?: (run: AppRun, next: string) => void;
  readonly schedules: ScheduleDefinitions;
  readonly attention: AppAttention;
  readonly notificationPolicy: NotificationPolicy;
  readonly noticeDeliveries: NoticeDeliveries;
  readonly watches: WatchDefinitions;
  readonly watchAnalysis: WatchAnalysisState;
  readonly triggerHandoffs: TriggerHandoffStore;
  ownerOperations?: {
    prepare: (runId: string, callId: string, binding: any, raw: unknown) => { resource: any; argsHash: string };
    resultForRun: (runId: string, id: string) => unknown;
    deleteForAgent?: (agentId: string) => number;
    scrubForAgent?: (agentId: string) => number;
    stop?: () => Promise<void>;
  };
  taskCapabilities?: {
    create: (input: any) => any;
    hasPendingForTask: (taskId: string) => boolean;
    blockingReason: (id: string) => 'integrity' | 'custody' | null;
    get: (id: string) => unknown;
    cancelForTask?: (taskId: string) => void;
    deleteForAgent?: (agentId: string) => void;
    scrubForAgent?: (agentId: string) => void;
  };
  readonly ruleDrafts: RuleDrafts;
  readonly directoryGate: AppDirectoryGate;
  readonly minionDeletions: MinionDeletions;
  readonly environment: AppEnvironment;
  readonly integrationRoutes: IntegrationRoutes;
  readonly extensions: AppExtensions;
  readonly automaticMemory: AutomaticMemory;
  readonly chatStopCommands: ChatStopCommands;
  private browserHandoffsTablePresent = false;
  private readonly pendingBrowserContinuationHandoffs = new Map<string, string>();
  readonly debugHistory: DebugHistory;
  readonly companionSetup: CompanionSetup;
  readonly chatInteractions: ChatInteractions;
  readonly customCards: AppCustomCards;
  browserHandoffs?: import('./browser-handoffs.js').BrowserHandoffs;
  readonly runRecovery: AppRunRecovery;
  readonly desktopWork?: import('./desktop-work-gate.js').DesktopWorkGate;
  constructor(
    readonly root: string,
    defaultModel: string,
    options: { clock?: () => number; installRoot?: string; desktopWork?: AppStore['desktopWork'] } = {},
  ) {
    this.desktopWork = options.desktopWork;
    assertNoRecoveryHold(root);
    assertBackendGeneration(root);
    assertSelectedCode(root, appModuleCodeRoot(import.meta.url));
    const directory = path.join(root, '.data');
    const filename = path.join(directory, 'furby-assistant.db');
    for (const target of [root, directory, filename]) {
      if (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink())
        throw new Error('App state must not use symbolic links.');
    }
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    fs.chmodSync(directory, 0o700);
    this.db = openDatabase(filename);
    this.changes = new CommitWake(this.db);
    fs.chmodSync(filename, 0o600);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS app_installation(id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS app_agents(
        id TEXT PRIMARY KEY, role TEXT NOT NULL CHECK(role IN ('companion','minion')), parent_id TEXT REFERENCES app_agents(id),
        name TEXT NOT NULL, purpose TEXT NOT NULL, soul TEXT NOT NULL, instructions TEXT NOT NULL,
        appearance_json TEXT NOT NULL, model TEXT NOT NULL, thinking TEXT NOT NULL DEFAULT 'medium',
        status TEXT NOT NULL DEFAULT 'active', revision INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS app_one_companion ON app_agents(role) WHERE role='companion';
      CREATE TABLE IF NOT EXISTS app_threads(
        id TEXT PRIMARY KEY, agent_id TEXT NOT NULL REFERENCES app_agents(id), kind TEXT NOT NULL, title TEXT NOT NULL,
        session_path TEXT, created_at TEXT NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS app_one_main_thread ON app_threads(agent_id) WHERE kind='main';
      CREATE TABLE IF NOT EXISTS app_devices(
        id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, approval_code TEXT UNIQUE,
        status TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at TEXT NOT NULL, approved_at TEXT, revoked_at TEXT);
      CREATE TABLE IF NOT EXISTS app_runs(
        id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES app_threads(id), agent_id TEXT NOT NULL REFERENCES app_agents(id),
        status TEXT NOT NULL, input TEXT NOT NULL, request_key TEXT NOT NULL UNIQUE, payload_hash TEXT NOT NULL,
        requested_model TEXT NOT NULL, effective_model TEXT, output TEXT NOT NULL DEFAULT '', error TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS app_messages(
        id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES app_threads(id), run_id TEXT REFERENCES app_runs(id),
        role TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS app_messages_thread ON app_messages(thread_id,created_at);
      CREATE TABLE IF NOT EXISTS app_events(
        seq INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, agent_id TEXT, thread_id TEXT, run_id TEXT,
        data_json TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS app_learning(
        id TEXT PRIMARY KEY, agent_id TEXT NOT NULL REFERENCES app_agents(id), content TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'fact', source_thread_id TEXT, revision INTEGER NOT NULL DEFAULT 1,
        deleted INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS app_event_watermark(id INTEGER PRIMARY KEY CHECK(id=1), pruned_through INTEGER NOT NULL);
      INSERT OR IGNORE INTO app_event_watermark VALUES(1,0);
      CREATE INDEX IF NOT EXISTS app_events_age ON app_events(created_at);
      CREATE TABLE IF NOT EXISTS app_mutations(request_key TEXT PRIMARY KEY, payload_hash TEXT NOT NULL, target_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS app_controls(
        id TEXT PRIMARY KEY,run_id TEXT NOT NULL REFERENCES app_runs(id),request_key TEXT NOT NULL UNIQUE,
        payload_hash TEXT NOT NULL,text TEXT NOT NULL,status TEXT NOT NULL,error TEXT,created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS app_run_config(run_id TEXT PRIMARY KEY REFERENCES app_runs(id),agent_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS app_appearance_images(
        id TEXT PRIMARY KEY,agent_id TEXT NOT NULL REFERENCES app_agents(id),request_key TEXT NOT NULL UNIQUE,
        payload_hash TEXT NOT NULL,width INTEGER NOT NULL,height INTEGER NOT NULL,crop_json TEXT NOT NULL,bytes INTEGER NOT NULL,created_at TEXT NOT NULL);
    `);
    installMinionDeletionSchema(this.db);
    installCompanionSetupSchema(this.db);
    installDeviceSchema(this.db);
    installPairingEnrollment(this.db);
    installTaskSchema(this.db);
    installRecoverySchema(this.db);
    installWorkspaceSchema(this.db);
    installLearningSchema(this.db);
    installAppCompactionSchema(this.db);
    installWorkClaimSchema(this.db);
    installNativeCheckpointSchema(this.db);
    installArtifactSchema(this.db);
    installAttachmentSchema(this.db);
    installVoiceSchema(this.db);
    installPeerSchema(this.db);
    installModelPolicySchema(this.db);
    installScheduleSchema(this.db);
    installComposioActionSchema(this.db);
    installAttentionSchema(this.db);
    installDirectorySchema(this.db);
    const existing = this.db.prepare('SELECT id,owner_id FROM app_installation LIMIT 1').get() as
      { id: string; owner_id: string } | undefined;
    if (existing) {
      this.ownerId = existing.owner_id;
      this.installationId = existing.id;
      initializeCompanionSetup(this.db, this.installationId, false);
    } else {
      if ((this.db.prepare('SELECT count(*) AS n FROM users').get() as { n: number }).n)
        throw new Error('Existing owner data requires explicit adoption before app setup.');
      this.ownerId = `owner:${uuid()}`;
      this.installationId = uuid();
      this.db.transaction(() => {
        this.db
          .prepare('INSERT INTO users(id,display_name) VALUES(?,?)')
          .run(this.ownerId, 'Owner');
        this.db
          .prepare('INSERT INTO app_installation VALUES(?,?,?)')
          .run(this.installationId, this.ownerId, now());
        this.createAgent({
          role: 'companion',
          name: 'Furby',
          purpose: 'Your main Companion',
          model: defaultModel,
        });
        initializeCompanionSetup(this.db, this.installationId, true);
      })();
    }
    try {
      assertNoRecoveryHold(root);
      assertRecoveryReceipt(root, this.db, this.installationId);
      assertOpenedTransferReceipt(root, this.db, this.installationId);
      assertBackendGeneration(root, this.installationId);
      assertSelectedCode(root, appModuleCodeRoot(import.meta.url), this.installationId);
    } catch (error) {
      this.db.close();
      throw error;
    }
    this.companionSetup = new CompanionSetup(this);
    this.knowledge = new LearningRegistry(this);
    this.claims = new AppWorkClaims(this, options.clock);
    this.artifacts = new ArtifactLibrary(this);
    this.attachments = new AttachmentInputs(this);
    this.voice = new VoiceInputs(this, options.clock);
    this.search = new SavedSearch(this);
    this.peerLinks = new PeerLinks(this, options.clock);
    this.peerContexts = new PeerContexts(this, options.clock);
    this.peers = new AppPeers(this, options.clock);
    this.modelPolicies = new AppModelPolicies(this);
    this.gmailDrafts = new GmailDrafts(this);
    this.messageDrafts = new MessageDrafts(this);
    this.schedules = new ScheduleDefinitions(this, options.clock);
    this.attention = new AppAttention(this);
    this.notificationPolicy = new NotificationPolicy(this, options.clock);
    this.noticeDeliveries = new NoticeDeliveries(this, options.clock);
    this.watches = new WatchDefinitions(this, options.clock);
    this.watchAnalysis = new WatchAnalysisState(this);
    this.triggerHandoffs = new TriggerHandoffStore(this, options.clock);
    this.ruleDrafts = new RuleDrafts(this);
    this.directoryGate = new AppDirectoryGate(this, options.installRoot ?? root, options.clock);
    this.environment = new AppEnvironment(this);
    this.integrationRoutes = new IntegrationRoutes(this);
    this.extensions = new AppExtensions(this);
    this.automaticMemory = new AutomaticMemory(this);
    this.chatStopCommands = new ChatStopCommands(this);
    this.debugHistory = new DebugHistory(this.db, root, this.installationId);
    this.chatInteractions = new ChatInteractions(this);
    this.customCards = new AppCustomCards(this);
    // The implicit rowid suffix supplies history order without a temporary sort.
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS app_messages_by_thread_row ON app_messages(thread_id);
      CREATE INDEX IF NOT EXISTS app_runs_queued ON app_runs(status) WHERE status='queued';
      CREATE INDEX IF NOT EXISTS app_versions_by_run ON app_artifact_versions(run_id);
      CREATE INDEX IF NOT EXISTS app_card_answers ON app_custom_cards(answer_run_id) WHERE answer_run_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS app_choice_answers ON app_chat_questions(answer_run_id) WHERE answer_run_id IS NOT NULL;
    `);
    this.runRecovery = new AppRunRecovery(this);
    this.minionDeletions = new MinionDeletions(this);
  }
  hasPendingTaskOwnerGate(
    taskId: string | null | undefined,
    threadId: string | null | undefined,
    latestRunId: string | null | undefined,
  ): boolean {
    if (!taskId || !threadId) return false;
    if (latestRunId && this.browserHandoffs?.pendingTask(taskId, latestRunId)) return true;
    if (
      this.db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='app_task_capability_requests'")
        .get()
    ) {
      const waitingCap = this.db
        .prepare(
          `SELECT id FROM app_task_capability_requests WHERE task_id=?
           AND integrity_blocked=0 AND custody_blocked=0
           AND (status IN ('pending','approved','applying','uncertain','granted','resuming')
                OR (status IN ('denied','failed','expired') AND resume_status='pending'))
           LIMIT 1`,
        )
        .get(taskId);
      if (waitingCap) return true;
    } else if (this.taskCapabilities?.hasPendingForTask(taskId)) {
      return true;
    }
    if (this.customCards.pendingTaskCard(threadId)) return true;
    if (
      this.db
        .prepare("SELECT 1 FROM app_environment_setups WHERE thread_id=? AND status='pending' LIMIT 1")
        .get(threadId)
    )
      return true;
    if (
      latestRunId &&
      this.db
        .prepare(
          "SELECT 1 FROM app_composio_actions WHERE source_run=? AND authorization='owner-review' AND status IN ('pending','running') LIMIT 1",
        )
        .get(latestRunId)
    )
      return true;

    return false;
  }
  isTaskBusy(taskId: string): boolean {
    const task = this.db
      .prepare('SELECT id,thread_id,latest_run_id FROM app_tasks WHERE id=?')
      .get(taskId) as { id: string; thread_id: string; latest_run_id: string | null } | undefined;
    if (!task) return false;
    if (
      this.db
        .prepare(
          "SELECT 1 FROM app_runs WHERE thread_id=? AND status IN ('queued','running','cancel_requested') LIMIT 1",
        )
        .get(task.thread_id)
    )
      return true;
    if (
      task.latest_run_id &&
      this.db
        .prepare(
          "SELECT 1 FROM app_chat_questions q JOIN app_runs r ON r.id=q.run_id WHERE q.run_id=? AND q.selected IS NULL AND r.status='completed' LIMIT 1",
        )
        .get(task.latest_run_id)
    )
      return true;
    if (this.hasPendingTaskOwnerGate(task.id, task.thread_id, task.latest_run_id)) return true;
    if (
      this.db
        .prepare(
          "SELECT 1 FROM app_peer_roots p WHERE p.source_thread_id=? AND (p.status='active' OR NOT EXISTS(SELECT 1 FROM app_peer_returns pr WHERE pr.source_run_id=p.source_run_id AND pr.status IN ('delivered','failed','cancelled'))) LIMIT 1",
        )
        .get(task.thread_id)
    )
      return true;
    return false;
  }
  resumeTaskFromOwnerGate(
    threadId: string,
    text: string,
    requestKey: string,
    options?: { grantApproved?: boolean; fallbackThreadId?: string },
  ) {
    let thread;
    try {
      thread = this.thread(threadId);
    } catch {
      if (options?.fallbackThreadId) return this.admit(options.fallbackThreadId, text, requestKey);
      return null;
    }
    if (thread.kind !== 'task') {
      return this.admit(threadId, text, requestKey);
    }
    const task = this.db
      .prepare('SELECT id,thread_id,delegator_id,executor_id,latest_run_id FROM app_tasks WHERE thread_id=?')
      .get(threadId) as
      | {
          id: string;
          thread_id: string;
          delegator_id: string;
          executor_id: string;
          latest_run_id: string | null;
        }
      | undefined;
    if (
      !task ||
      this.minionDeletions.isDeleted(task.executor_id) ||
      this.agent(task.executor_id).status !== 'active' ||
      this.watchAnalysis.forThread(threadId) ||
      this.peers.isPeerThread(threadId)
    ) {
      if (options?.fallbackThreadId) return this.admit(options.fallbackThreadId, text, requestKey);
      return null;
    }

    return this.admit(task.thread_id, text, requestKey, {
      origin: 'task',
      taskId: task.id,
      senderAgentId: task.delegator_id,
      ...(task.latest_run_id ? { taskContinuationSource: task.latest_run_id } : {}),
    });
  }
  resumeTaskFromCapabilityDecision(
    request: TaskCapabilityRequest,
    continuationKey: string,
    assertCurrent: () => void,
  ) {
    return this.db
      .transaction(() => {
        assertCurrent();
        const task = this.db
          .prepare('SELECT id,thread_id,delegator_id,executor_id,latest_run_id FROM app_tasks WHERE id=?')
          .get(request.taskId) as
          | {
              id: string;
              thread_id: string;
              delegator_id: string;
              executor_id: string;
              latest_run_id: string | null;
            }
          | undefined;
        if (!task || task.thread_id !== request.threadId)
          throw new AppError(409, 'Task continuation target changed');
        const approved =
          request.status === 'granted' ||
          request.status === 'approved' ||
          (request.status === 'resuming' && !!request.grantReceipt);
        if (
          approved &&
          request.resource.driver === 'workspace-grant' &&
          request.grantReceipt?.receiptId
        ) {
          this.triggerHandoffs.advanceAuthorityForApprovedWorkspaceGrant(
            task.id,
            task.executor_id,
            request.grantReceipt.receiptId,
            request.resource,
            request.binding.parentGrantRevisions,
          );
        }
        const prompt = approved
          ? `Owner approved capability request ${request.id} (${request.resource.driver}). Continue your task with the granted scope.`
          : request.status === 'expired'
            ? `Capability request ${request.id} (${request.resource.driver}) expired before an owner decision; no permission was granted. Continue without it or report what remains blocked.`
            : request.status === 'failed'
              ? `Owner-reviewed operation ${request.id} (${request.resource.driver}) failed definitively (receipt: ${request.grantReceipt?.receiptId ?? 'none'}); do not retry automatically. Inspect or report the failure.`
              : `Owner declined capability request ${request.id} (${request.resource.driver}); no permission was granted. Do not retry without owner request; continue or report what remains blocked.`;
        const admitted = this.admit(task.thread_id, prompt, continuationKey, {
          origin: 'task',
          taskId: task.id,
          senderAgentId: task.delegator_id,
          ...(task.latest_run_id ? { taskContinuationSource: task.latest_run_id } : {}),
        });
        return { runId: admitted.run.id };
      })
      .immediate();
  }
  closeTaskFromBlockedCapability(
    request: { id: string; taskId: string; threadId: string; status: string },
    blockingReason: 'integrity' | 'custody' | null,
    cancelSignal?: (runId: string) => void,
  ) {
    if (
      request.status !== 'stale' &&
      request.status !== 'cancelled' &&
      blockingReason === null
    )
      return;
    const toSignal: string[] = [];
    this.db
      .transaction(() => {
        const capRow = this.db
          .prepare('SELECT continuation_key FROM app_task_capability_requests WHERE id=?')
          .get(request.id) as { continuation_key: string } | undefined;
        const activeRuns = this.db
          .prepare(
            `SELECT id,status FROM app_runs WHERE status IN ('queued','running','cancel_requested')
             AND (thread_id=? OR (? IS NOT NULL AND request_key=?))`,
          )
          .all(
            request.threadId,
            capRow?.continuation_key ?? null,
            capRow?.continuation_key ?? null,
          ) as { id: string; status: string }[];
        const reason =
          blockingReason === 'integrity'
            ? 'Stopped because capability approval custody could not be verified'
            : blockingReason === 'custody'
              ? 'Stopped because task or source custody changed before capability continuation'
              : `Task closed after capability request became ${request.status}`;
        for (const r of activeRuns) {
          if (r.status === 'queued') {
            this.transition(r.id, 'cancelled', { error: reason });
          } else if (r.status === 'running') {
            this.transition(r.id, 'cancel_requested', { error: reason });
            toSignal.push(r.id);
          }
        }
        const task = this.db
          .prepare(
            'SELECT id,title,executor_id,delegator_id,thread_id,latest_run_id FROM app_tasks WHERE id=?',
          )
          .get(request.taskId) as
          | {
              id: string;
              title: string;
              executor_id: string;
              delegator_id: string;
              thread_id: string;
              latest_run_id: string | null;
            }
          | undefined;
        if (task?.latest_run_id) {
          const latest = this.run(task.latest_run_id);
          const hasResult = this.db
            .prepare("SELECT 1 FROM app_coordination WHERE kind='result' AND source_run_id=?")
            .get(latest.id);
          if (
            !hasResult &&
            ['completed', 'failed', 'cancelled', 'interrupted'].includes(latest.status)
          ) {
            const content = JSON.stringify({
              taskId: task.id,
              sourceRunId: latest.id,
              status: 'cancelled',
              title: task.title,
              executorId: task.executor_id,
              output: latest.output.slice(0, 24_000),
              outputTruncated: latest.output.length > 24_000,
              error: reason,
              fileEffects: [],
              artifacts: this.artifacts.createdByTask(task.id, latest.id),
              gmailDrafts: this.gmailDrafts.byRun(latest.id),
            });
            this.db
              .prepare(
                `INSERT OR IGNORE INTO app_coordination(id,task_id,kind,sender_id,recipient_id,source_run_id,request_key,status,content,created_at)
                 VALUES(?,?,'result',?,?,?,?,'pending',?,?)`,
              )
              .run(
                uuid(),
                task.id,
                task.executor_id,
                task.delegator_id,
                latest.id,
                `closed-cap:${request.id}:${latest.id}`,
                content,
                now(),
              );
          }
        }
      })
      .immediate();
    for (const id of toSignal) cancelSignal?.(id);
  }
  close() {
    this.extensions.close();
    this.changes.close();
    this.expiredEventStatement = undefined;
    this.streamingStatement = undefined;
    this.cursorStatement = undefined;
    this.watermarkStatement = undefined;
    this.eventPageStatement = undefined;
    this.runRequestStatement = undefined;
    this.db.close();
  }
  event(type: string, data: unknown, agentId?: string, threadId?: string, runId?: string) {
    return this.db.transaction(() => {
      const seq = Number(
        this.db
          .prepare(
            'INSERT INTO app_events(type,agent_id,thread_id,run_id,data_json,created_at) VALUES(?,?,?,?,?,?)',
          )
          .run(type, agentId ?? null, threadId ?? null, runId ?? null, JSON.stringify(data), now())
          .lastInsertRowid,
      );
      captureAttention(this.db, type, data, runId, { root: this.root, id: this.installationId });
      this.pruneEvents();
      this.changes.note(type);
      return seq;
    })();
  }
  cursor() {
    this.cursorStatement ??= this.db.prepare(
      "SELECT COALESCE((SELECT seq FROM sqlite_sequence WHERE name='app_events'),0) AS seq",
    );
    return (this.cursorStatement.get() as { seq: number }).seq;
  }
  pruneEvents() {
    this.db.transaction(() => {
      // MAX(seq) alone invites a reverse rowid scan of the entire fresh window.
      // Seek only expired events, retaining the same floor even after clock skew.
      this.expiredEventStatement ??= this.db.prepare(
        'SELECT COALESCE(MAX(seq),0) AS seq FROM app_events INDEXED BY app_events_age WHERE created_at<?',
      );
      const expires = new Date(Date.now() - APP_LIMITS.eventRetentionSeconds * 1000).toISOString();
      const age = (this.expiredEventStatement.get(expires) as { seq: number }).seq;
      const cutoff = Math.max(age, this.cursor() - APP_LIMITS.retainedEvents, 0);
      if (!cutoff) return;
      this.db.prepare('DELETE FROM app_events WHERE seq<=?').run(cutoff);
      this.db
        .prepare('UPDATE app_event_watermark SET pruned_through=MAX(pruned_through,?) WHERE id=1')
        .run(cutoff);
    })();
  }
  validateCursor(after: number) {
    this.watermarkStatement ??= this.db.prepare(
      'SELECT pruned_through AS seq FROM app_event_watermark WHERE id=1',
    );
    const floor = (this.watermarkStatement.get() as { seq: number }).seq;
    if (after < floor || after > this.cursor())
      throw new AppError(
        409,
        'Event cursor is no longer available. Fetch a snapshot.',
        'snapshot_required',
      );
  }
  events(after: number, limit = 100) {
    this.validateCursor(after);
    this.eventPageStatement ??= this.db.prepare(
      'SELECT * FROM app_events WHERE seq>? ORDER BY seq LIMIT ?',
    );
    return (
      this.eventPageStatement.all(after, limit) as {
        seq: number;
        type: string;
        agent_id: string | null;
        thread_id: string | null;
        run_id: string | null;
        data_json: string;
        created_at: string;
      }[]
    ).map((row) => ({
      seq: row.seq,
      type: row.type,
      agentId: row.agent_id,
      threadId: row.thread_id,
      runId: row.run_id,
      data: JSON.parse(row.data_json),
      at: row.created_at,
    }));
  }
  hasAcceptedRunRequest(requestKey: string): boolean {
    this.runRequestStatement ??= this.db.prepare('SELECT 1 FROM app_runs WHERE request_key=?');
    return !!this.runRequestStatement.get(requestKey);
  }
  hasBrowserHandoffsTable(): boolean {
    if (this.browserHandoffsTablePresent) return true;
    const present = !!this.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='app_browser_handoffs'")
      .get();
    if (present) this.browserHandoffsTablePresent = true;
    return present;
  }
  browserHandoffContinuationId(runId: string): string | undefined {
    const pending = this.pendingBrowserContinuationHandoffs.get(runId);
    if (pending) return pending;
    if (!this.hasBrowserHandoffsTable()) return undefined;
    const row = this.db
      .prepare('SELECT id FROM app_browser_handoffs WHERE resumed_run_id=? LIMIT 1')
      .get(runId) as { id: string } | undefined;
    return row?.id;
  }
  isBrowserHandoffContinuationRun(runId: string): boolean {
    return this.browserHandoffContinuationId(runId) !== undefined;
  }
  agents() {
    return (
      this.db
        .prepare(
          "SELECT a.*,t.id AS main_thread_id FROM app_agents a JOIN app_threads t ON t.agent_id=a.id AND t.kind='main' WHERE NOT EXISTS(SELECT 1 FROM app_deleted_minions d WHERE d.agent_id=a.id) ORDER BY a.created_at,a.id",
        )
        .all() as any[]
    ).map((row) => this.decodeAgent(row));
  }
  agent(id: string, tombstone = false): AppAgent {
    const row = this.db
      .prepare(
        "SELECT a.*,t.id AS main_thread_id FROM app_agents a JOIN app_threads t ON t.agent_id=a.id AND t.kind='main' WHERE a.id=?",
      )
      .get(id) as any;
    if (!row) throw new AppError(404, 'Identity not found');
    if (!tombstone && this.db.prepare('SELECT 1 FROM app_deleted_minions WHERE agent_id=?').get(id))
      throw new AppError(410, 'This Minion was permanently deleted and is no longer available');
    return this.decodeAgent(row);
  }
  private decodeAgent(row: any): AppAgent {
    return {
      id: row.id,
      role: row.role,
      parentId: row.parent_id,
      name: row.name,
      purpose: row.purpose,
      soul: row.soul,
      instructions: row.instructions,
      appearance: JSON.parse(row.appearance_json),
      model: row.model,
      thinking: row.thinking,
      status: row.status,
      revision: row.revision,
      mainThreadId: row.main_thread_id,
    };
  }
  createAgent(input: {
    role?: 'companion' | 'minion';
    name: string;
    purpose: string;
    model: string;
    soul?: string;
    instructions?: string;
    appearance?: Appearance;
  }) {
    return this.db.transaction(() => {
      const id = uuid();
      const role = input.role ?? 'minion';
      const parent =
        role === 'minion' ? this.agents().find((a) => a.role === 'companion')?.id : null;
      if (role === 'minion' && !parent) throw new AppError(409, 'Companion setup required');
      const appearance = input.appearance ?? {
        mode: 'character',
        shape: role === 'companion' ? 'apple' : 'pear',
        color: role === 'companion' ? '#F4A66A' : '#B5CBB7',
        face: 'quiet',
      };
      this.db
        .prepare(
          `INSERT INTO app_agents(id,role,parent_id,name,purpose,soul,instructions,appearance_json,model,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          id,
          role,
          parent ?? null,
          input.name,
          input.purpose,
          input.soul ?? '',
          input.instructions ?? '',
          JSON.stringify(appearance),
          input.model,
          now(),
        );
      this.db
        .prepare('INSERT INTO app_threads(id,agent_id,kind,title,created_at) VALUES(?,?,?,?,?)')
        .run(uuid(), id, 'main', input.name, now());
      const agent = this.agent(id);
      this.event('agent.created', agent, id);
      return agent;
    })();
  }
  createMinion(input: Parameters<AppStore['createAgent']>[0], requestKey: string) {
    return this.db.transaction(() => {
      const payloadHash = hash(JSON.stringify(input));
      const previous = this.db
        .prepare('SELECT payload_hash,target_id FROM app_mutations WHERE request_key=?')
        .get(requestKey) as { payload_hash: string; target_id: string } | undefined;
      if (previous) {
        if (previous.payload_hash !== payloadHash)
          throw new AppError(409, 'Request key was already used with different content');
        return this.agent(previous.target_id);
      }
      if (this.agents().length >= APP_LIMITS.identities)
        throw new AppError(409, 'This installation supports up to 32 identities');
      const agent = this.createAgent(input);
      this.db
        .prepare('INSERT INTO app_mutations VALUES(?,?,?)')
        .run(requestKey, payloadHash, agent.id);
      return agent;
    })();
  }
  updateAgent(
    id: string,
    revision: number,
    patch: Partial<
      Pick<
        AppAgent,
        | 'name'
        | 'purpose'
        | 'soul'
        | 'instructions'
        | 'appearance'
        | 'model'
        | 'thinking'
        | 'status'
      >
    >,
  ) {
    return this.db.transaction(() => {
      const previous = this.agent(id);
      if (previous.revision !== revision)
        throw new AppError(409, 'Identity changed. Refresh before saving.');
      if (previous.role === 'companion' && patch.status && patch.status !== 'active')
        throw new AppError(400, 'The Companion cannot be paused or archived');
      if (
        patch.appearance?.mode === 'image' &&
        !this.db
          .prepare('SELECT id FROM app_appearance_images WHERE id=? AND agent_id=?')
          .get(patch.appearance.imageId ?? '', id)
      )
        throw new AppError(400, 'Choose an image uploaded for this identity');
      const next = { ...previous, ...patch };
      this.db
        .prepare(
          `UPDATE app_agents SET name=?,purpose=?,soul=?,instructions=?,appearance_json=?,model=?,thinking=?,status=?,revision=revision+1 WHERE id=? AND revision=?`,
        )
        .run(
          next.name,
          next.purpose,
          next.soul,
          next.instructions,
          JSON.stringify(next.appearance),
          next.model,
          next.thinking,
          next.status,
          id,
          revision,
        );
      if (patch.name)
        this.db
          .prepare("UPDATE app_threads SET title=? WHERE agent_id=? AND kind='main'")
          .run(next.name, id);
      const saved = this.agent(id);
      this.event('agent.updated', saved, id);
      if (next.status === 'archived') this.archiveWork(id);
      return saved;
    })();
  }
  private archiveWork(agentId: string) {
    const pending = this.db
      .prepare(
        "SELECT id,status FROM app_runs WHERE agent_id=? AND status IN ('queued','running') ORDER BY rowid",
      )
      .all(agentId) as { id: string; status: string }[];
    for (const run of pending)
      this.transition(run.id, run.status === 'queued' ? 'cancelled' : 'cancel_requested', {
        error:
          run.status === 'queued'
            ? 'Cancelled before start because this Minion was archived.'
            : 'Stop requested because this Minion was archived. Already dispatched effects may settle.',
      });
  }
  lifecycle(id: string) {
    return this.db.transaction(() => {
      const agent = this.agent(id);
      const counts = { queued: 0, running: 0, stopping: 0 };
      for (const row of this.db
        .prepare(
          "SELECT status,count(*) AS n FROM app_runs WHERE agent_id=? AND status IN ('queued','running','cancel_requested') GROUP BY status",
        )
        .all(id) as { status: string; n: number }[])
        counts[
          row.status === 'cancel_requested' ? 'stopping' : (row.status as 'queued' | 'running')
        ] = row.n;
      return { agent, counts };
    })();
  }
  thread(id: string) {
    const row = this.db
      .prepare(
        'SELECT t.id,t.agent_id AS agentId,t.kind,t.title,t.session_path AS sessionPath,a.id AS taskId FROM app_threads t LEFT JOIN app_tasks a ON a.thread_id=t.id WHERE t.id=?',
      )
      .get(id) as
      | {
          id: string;
          agentId: string;
          kind: string;
          title: string;
          sessionPath: string | null;
          taskId: string | null;
        }
      | undefined;
    if (!row) throw new AppError(404, 'Thread not found');
    if (this.minionDeletions.isDeleted(row.agentId))
      throw new AppError(410, 'This Minion was deleted and is no longer available');
    return row;
  }
  threads(agentId?: string) {
    if (agentId) this.agent(agentId);
    return this.db
      .prepare(
        `SELECT t.id,t.agent_id AS agentId,t.kind,t.title,a.id AS taskId FROM app_threads t LEFT JOIN app_tasks a ON a.thread_id=t.id
      WHERE NOT EXISTS (SELECT 1 FROM app_deleted_minions d WHERE d.agent_id=t.agent_id) AND (? IS NULL OR t.agent_id=?) AND (t.kind='main' OR t.id IN (SELECT id FROM app_threads WHERE NOT EXISTS (SELECT 1 FROM app_deleted_minions d WHERE d.agent_id=app_threads.agent_id) ORDER BY rowid DESC LIMIT 100)
        OR t.id IN (SELECT thread_id FROM app_runs WHERE status IN ('queued','running','cancel_requested'))) ORDER BY t.rowid DESC`,
      )
      .all(agentId ?? null, agentId ?? null);
  }
  messagePage(threadId: string, before?: string, around?: string) {
    return this.db.transaction(() => this.readMessagePage(threadId, before, around))();
  }
  private readMessagePage(threadId: string, before?: string, around?: string) {
    this.thread(threadId);
    if (before && around)
      throw new AppError(400, 'Use either an earlier cursor or a source message');
    const cursorId = before ?? around;
    const cursor = cursorId
      ? (this.db
          .prepare('SELECT rowid FROM app_messages WHERE id=? AND thread_id=?')
          .get(cursorId, threadId) as { rowid: number } | undefined)
      : undefined;
    if (cursorId && !cursor)
      throw new AppError(400, 'History cursor does not belong to this thread');
    if (around && this.chatInteractions.isDeletedMessage(around))
      throw new AppError(404, 'This message was deleted');
    const hideSyntheticContinuationSql = this.hasBrowserHandoffsTable()
      ? " AND NOT (m.role='user' AND m.run_id IS NOT NULL AND EXISTS (SELECT 1 FROM app_browser_handoffs h WHERE h.resumed_run_id=m.run_id))"
      : '';
    // Presence probes are part of the page read, not new sources of authority.
    // Resolve real relationships through their normal checks in this same snapshot.
    // Returns may refer to an entirely different run's outputs, even on retry.
    const rows = this.db
      .prepare(
        `SELECT m.id,m.thread_id AS threadId,m.run_id AS runId,m.role,m.content,m.created_at AS createdAt,r.task_id AS taskId,
        EXISTS(SELECT 1 FROM app_chat_reactions WHERE message_id=m.id) AS reacts,
        EXISTS(SELECT 1 FROM app_message_replies WHERE message_id=m.id) AS replies,
        EXISTS(SELECT 1 FROM app_run_attachments WHERE run_id=m.run_id) AS attached,
        EXISTS(SELECT 1 FROM app_run_voice_refs WHERE run_id=m.run_id) AS spoken,
        EXISTS(SELECT 1 FROM app_custom_cards WHERE answer_run_id=m.run_id) AS card,
        EXISTS(SELECT 1 FROM app_chat_questions WHERE answer_run_id=m.run_id) AS choice,
        (r.task_id IS NOT NULL OR EXISTS(SELECT 1 FROM app_artifact_versions WHERE run_id=m.run_id)
          OR NOT EXISTS(SELECT 1 FROM app_runs u WHERE u.id=m.run_id AND u.thread_id=m.thread_id
            AND NOT EXISTS(SELECT 1 FROM app_deleted_minions d WHERE d.agent_id=u.agent_id))) AS checkOutputs
      FROM app_messages m LEFT JOIN app_message_task_refs r ON r.message_id=m.id
      WHERE m.thread_id=? ${cursor ? 'AND m.rowid<?' : ''} AND NOT EXISTS (SELECT 1 FROM app_deleted_messages dm WHERE dm.message_id=m.id)${hideSyntheticContinuationSql} ORDER BY m.rowid DESC LIMIT ?`,
      )
      .all(threadId, ...(cursor ? [cursor.rowid + (around ? 1 : 0)] : []), APP_LIMITS.pageSize + 1) as any[];
    const selected: any[] = [];
    let bytes = 1024;
    for (const entry of rows.slice(0, APP_LIMITS.pageSize)) {
      const { reacts, replies, attached, spoken, card, choice, checkOutputs, ...row } = entry;
      row.reactions = reacts ? this.chatInteractions.reactions(row.id) : [];
      const replyTo = replies ? this.chatInteractions.replyPreview(row.id) : undefined;
      if (replyTo) row.replyTo = replyTo;
      if (row.runId && row.role === 'assistant')
        row.outputs = checkOutputs
          ? this.artifacts.forMessage(row.runId, threadId, row.taskId)
          : { count: 0, versions: [], truncated: false };
      if (row.runId && ['user', 'guidance', 'assignment'].includes(row.role))
        row.attachments = attached ? this.attachments.forRun(row.runId) : [];
      if (row.runId && ['user', 'guidance'].includes(row.role)) {
        const voice = spoken ? this.voice.sourceForRun(row.runId) : null;
        if (voice) row.voiceSource = voice;
        if (
          (card && this.customCards.isCardAcknowledgement(row.runId, row.content)) ||
          (choice && this.chatInteractions.isChoiceAcknowledgement(row.runId, row.content))
        ) {
          row.cardAcknowledgement = true;
        }
      }
      const size = Buffer.byteLength(JSON.stringify(row), 'utf8') + 1;
      if (bytes + size > APP_LIMITS.historyPageBytes) break;
      bytes += size;
      selected.push(row);
    }
    if (rows.length && !selected.length)
      throw new AppError(500, 'One history record exceeds the supported page size');
    const more = selected.length < rows.length;
    const messages = selected.reverse();
    return {
      messages,
      nextBefore: more ? messages[0].id : null,
      ...(around ? { anchorId: around } : {}),
    };
  }
  messages(threadId: string, before?: string) {
    return this.messagePage(threadId, before).messages;
  }
  // Per-fragment live check; never cache status or hydrate prompt, output and recovery.
  acceptsStreamText(id: string) {
    this.streamingStatement ??= this.db.prepare(`SELECT r.status,
      EXISTS(SELECT 1 FROM app_deleted_minions WHERE agent_id=r.agent_id) AS deleted,
      EXISTS(SELECT 1 FROM app_chat_reaction_replies WHERE run_id=r.id) AS reaction
      FROM app_runs r WHERE r.id=?`);
    const row = this.streamingStatement.get(id) as
      | { status: string; deleted: number; reaction: number }
      | undefined;
    if (!row) throw new AppError(404, 'Run not found');
    if (row.deleted) throw new AppError(410, 'This Minion was deleted and is no longer available');
    return row.status === 'running' && !row.reaction;
  }
  run(id: string): AppRun {
    const row = this.db
      .prepare(
        'SELECT r.*,m.origin,m.task_id,m.sender_agent_id,m.model_pinned,m.model_reason FROM app_runs r LEFT JOIN app_run_meta m ON m.run_id=r.id WHERE r.id=?',
      )
      .get(id) as any;
    if (!row) throw new AppError(404, 'Run not found');
    if (this.minionDeletions.isDeleted(row.agent_id))
      throw new AppError(410, 'This Minion was deleted and is no longer available');
    const isBrowserContinuation = this.isBrowserHandoffContinuationRun(row.id);
    const run: AppRun = {
      id: row.id,
      threadId: row.thread_id,
      agentId: row.agent_id,
      status: row.status,
      input: isBrowserContinuation ? BROWSER_HANDOFF_VISIBLE_RUN_INPUT : row.input,
      requestKey: row.request_key,
      requestedModel: row.requested_model,
      effectiveModel: row.effective_model,
      output: row.output,
      error: row.error,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      origin: row.origin ?? 'owner',
      taskId: row.task_id ?? null,
      senderAgentId: row.sender_agent_id ?? null,
      modelPinned: !!row.model_pinned,
      modelReason: row.model_reason ?? null,
      modelPolicy: this.modelPolicies.info(id),
    };
    return {
      ...run,
      recovery: this.runRecovery?.view(run),
      retryOf: this.runRecovery?.retryOf(id),
    };
  }
  runs(agentId?: string) {
    if (agentId) this.agent(agentId);
    const ids = this.db
      .prepare(
        `SELECT id FROM app_runs WHERE NOT EXISTS(SELECT 1 FROM app_deleted_minions d WHERE d.agent_id=app_runs.agent_id) AND (? IS NULL OR agent_id=?) AND
      (id IN (SELECT id FROM app_runs WHERE NOT EXISTS (SELECT 1 FROM app_deleted_minions d WHERE d.agent_id=app_runs.agent_id) AND (? IS NULL OR agent_id=?) ORDER BY rowid DESC LIMIT 100) OR status IN ('queued','running','cancel_requested')) ORDER BY rowid DESC`,
      )
      .all(agentId ?? null, agentId ?? null, agentId ?? null, agentId ?? null) as { id: string }[];
    return ids.map(({ id }) => this.run(id));
  }
  runSummaries(agentId?: string) {
    return this.runs(agentId).map((run) => ({
      ...run,
      input: run.input.slice(0, APP_LIMITS.inputPreviewCharacters),
      output: run.output.slice(0, APP_LIMITS.runPreviewCharacters),
      inputTruncated: run.input.length > APP_LIMITS.inputPreviewCharacters,
      outputTruncated: run.output.length > APP_LIMITS.runPreviewCharacters,
    }));
  }
  queuedRuns() {
    const rows = this.db
      .prepare("SELECT id FROM app_runs WHERE status='queued' ORDER BY rowid LIMIT ?")
      .all(APP_LIMITS.queuedAndActiveRuns) as { id: string }[];
    return rows.map(({ id }) => this.run(id));
  }
  admit(threadId: string, text: string, requestKey: string, options: RunAdmissionOptions = {}) {
    return this.db.transaction(() => {
      if (this.minionDeletions?.pending())
        throw new AppError(
          503,
          'Minion deletion cleanup is in progress. Try again after its receipt completes',
        );
      const { internalBrowserHandoffId, directChat, ...persistedOptions } = options;
      // Keep the original owner-message hash compatible with in-flight client retries.
      const payloadHash = hash(
        JSON.stringify(
          Object.keys(persistedOptions).length
            ? { threadId, text, options: persistedOptions }
            : { threadId, text },
        ),
      );
      const previous = this.db
        .prepare('SELECT id,payload_hash FROM app_runs WHERE request_key=?')
        .get(requestKey) as { id: string; payload_hash: string } | undefined;
      if (previous) {
        if (previous.payload_hash !== payloadHash)
          throw new AppError(409, 'Request key was already used with different content');
        return { run: this.run(previous.id), created: false };
      }
      if (!internalBrowserHandoffId && (!options.origin || options.origin === 'owner'))
        rejectAuthChatInput(text);
      const thread = this.thread(threadId);
      const agent = this.agent(thread.agentId);
      if (this.peers.isPeerThread(threadId)) {
        const peer = options.peerWorkId
          ? this.db
              .prepare('SELECT id FROM app_peer_work WHERE id=? AND thread_id=? AND recipient_id=?')
              .get(options.peerWorkId, threadId, agent.id)
          : null;
        if (!peer || options.origin !== 'task')
          throw new AppError(
            403,
            'This peer thread is inspectable. Send a new request in the Minion main chat to change its shared context.',
          );
      } else if (options.peerWorkId)
        throw new AppError(403, 'Peer execution requires its recorded work thread');
      const task = this.db
        .prepare(
          'SELECT id,thread_id,executor_id,return_thread_id,model_pin,thinking_pin FROM app_tasks WHERE id=? OR thread_id=?',
        )
        .get(options.taskId ?? '', threadId) as
        | {
            id: string;
            thread_id: string;
            executor_id: string;
            return_thread_id: string;
            model_pin: string | null;
            thinking_pin: string | null;
          }
        | undefined;
      const origin = options.origin ?? 'owner';
      const taskId = task?.id ?? null;
      if (this.watchAnalysis.forThread(threadId))
        throw new AppError(
          409,
          'This is a closed watch-analysis thread. Change its reviewed rule or ask in the main conversation for a new task',
        );
      if (
        thread.kind === 'task' &&
        (!task || task.thread_id !== threadId || task.executor_id !== agent.id)
      )
        throw new AppError(409, 'Task context is not bound to its executor');
      if (origin === 'task' && thread.kind !== 'task')
        throw new AppError(403, 'Assignments require a task thread');
      if (
        origin === 'return' &&
        (!task || task.return_thread_id !== threadId || options.senderAgentId !== task.executor_id)
      )
        throw new AppError(403, 'Invalid result return route');
      if (options.taskId && task?.id !== options.taskId)
        throw new AppError(403, 'Task context does not match this run');
      if (origin !== 'return' && task && thread.kind !== 'task')
        throw new AppError(403, 'Task context requires its own thread');
      if (agent.status !== 'active') throw new AppError(409, 'This identity is paused or archived');
      if (options.replyToMessageId)
        this.chatInteractions.assertReplyTarget(threadId, options.replyToMessageId);
      if (
        (
          this.db
            .prepare(
              "SELECT count(*) AS n FROM app_runs WHERE status IN ('queued','running','cancel_requested')",
            )
            .get() as { n: number }
        ).n >= APP_LIMITS.queuedAndActiveRuns
      )
        throw new AppError(429, 'The work queue is full. Wait for a task to finish.');
      const id = uuid();
      const timestamp = now();
      const modelPin =
        options.modelPin ?? (thread.kind === 'task' ? task?.model_pin : null) ?? undefined;
      const thinkingPin =
        options.thinkingPin ?? (thread.kind === 'task' ? task?.thinking_pin : null) ?? undefined;
      let admittedPinned = !!modelPin;
      const configuration = {
        ...agent,
        model: modelPin ?? agent.model,
        thinking: thinkingPin ?? agent.thinking,
      };
      this.db
        .prepare(
          `INSERT INTO app_runs(id,thread_id,agent_id,status,input,request_key,payload_hash,requested_model,created_at,updated_at) VALUES(?,?,?,'queued',?,?,?,?,?,?)`,
        )
        .run(
          id,
          threadId,
          agent.id,
          text,
          requestKey,
          payloadHash,
          configuration.model,
          timestamp,
          timestamp,
        );
      let modelReason: string | undefined;
      if (task && thread.kind === 'task' && !options.peerWorkId) {
        const caps = this.db
          .prepare('SELECT max_seconds,max_tool_calls FROM app_tasks WHERE id=?')
          .get(task.id) as { max_seconds: number; max_tool_calls: number };
        let selected = this.modelPolicies.admit(
          id,
          agent.id,
          task.id,
          configuration.model,
          configuration.thinking,
          !!(modelPin || thinkingPin),
          caps.max_seconds,
          caps.max_tool_calls,
        );
        const continuationSourceId = options.peerReturnSource ?? options.taskContinuationSource;
        if (
          continuationSourceId &&
          (this.schedules.occurrences.forRun(continuationSourceId) ||
            this.triggerHandoffs.taskOutputBinding(task.id))
        ) {
          const source = this.run(continuationSourceId);
          if (source.threadId !== threadId || source.taskId !== task.id)
            throw new AppError(403, 'Scheduled continuation does not match its original task');
          selected = this.modelPolicies.inheritScheduled(id, source.id);
          admittedPinned = !!source.modelPinned;
        }
        configuration.model = selected.model;
        configuration.thinking = selected.thinking;
        modelReason = selected.reason;
        this.db.prepare('UPDATE app_runs SET requested_model=? WHERE id=?').run(selected.model, id);
      }
      this.db
        .prepare('INSERT INTO app_run_config VALUES(?,?)')
        // Pin restricted turns at admission. Queue delay, Resume and transport retries
        // must never upgrade a conversation started during control into a tool run.
        .run(id, JSON.stringify(directChat && this.desktopWork?.blocked && origin === 'owner' &&
          !taskId && !internalBrowserHandoffId && threadId === agent.mainThreadId
          ? { ...configuration, desktopChatOnly: true } : configuration));
      this.db
        .prepare(
          'INSERT INTO app_run_meta(run_id,origin,task_id,sender_agent_id,model_pinned) VALUES(?,?,?,?,?)',
        )
        .run(id, origin, taskId, options.senderAgentId ?? null, admittedPinned ? 1 : 0);
      if (modelReason)
        this.db
          .prepare('UPDATE app_run_meta SET model_reason=? WHERE run_id=?')
          .run(modelReason, id);
      if (origin !== 'return' && !internalBrowserHandoffId) {
        const messageId = uuid();
        this.db
          .prepare('INSERT INTO app_messages VALUES(?,?,?,?,?,?)')
          .run(
            messageId,
            threadId,
            id,
            origin === 'task' ? 'assignment' : thread.kind === 'task' ? 'guidance' : 'user',
            text,
            timestamp,
          );
        if (taskId)
          this.db.prepare('INSERT INTO app_message_task_refs VALUES(?,?)').run(messageId, taskId);
        if (options.replyToMessageId)
          this.chatInteractions.recordMessageReply(
            messageId,
            options.replyToMessageId,
            threadId,
            timestamp,
          );
      }
      if (options.attachmentVersionIds?.length)
        this.attachments.recordOwner(id, options.attachmentVersionIds);
      if (options.voiceSource) this.voice.recordSend(id, options.voiceSource, text);
      if (task && thread.kind === 'task')
        this.db
          .prepare('UPDATE app_tasks SET latest_run_id=?,updated_at=? WHERE id=?')
          .run(id, timestamp, task.id);
      if (internalBrowserHandoffId)
        this.pendingBrowserContinuationHandoffs.set(id, internalBrowserHandoffId);
      try {
        const run = this.run(id);
        this.event('run.accepted', run, agent.id, threadId, id);
        return { run, created: true };
      } finally {
        if (internalBrowserHandoffId) this.pendingBrowserContinuationHandoffs.delete(id);
      }
    })();
  }
  runConfiguration(runId: string): AppAgent & { readonly desktopChatOnly?: true } {
    const row = this.db
      .prepare('SELECT agent_json FROM app_run_config WHERE run_id=?')
      .get(runId) as { agent_json: string } | undefined;
    // Pre-snapshot development records retain their existing identity mapping.
    return row ? JSON.parse(row.agent_json) : this.agent(this.run(runId).agentId);
  }
  transition(
    runId: string,
    status: string,
    fields: { output?: string; error?: string; effectiveModel?: string; modelReason?: string } = {},
  ) {
    return this.db.transaction(() => {
      const run = this.run(runId);
      const claim = this.claims.row(runId);
      if (
        claim &&
        (['running', 'completed', 'failed', 'cancelled'].includes(status) ||
          (status === 'interrupted' && (currentWorkerClaim() || claim.status !== 'lost')))
      )
        this.claims.assertWorker(runId);
      if (['completed', 'failed', 'cancelled', 'interrupted'].includes(run.status)) {
        if (run.status === status) return run;
        throw new AppError(409, 'This run is already finished');
      }
      if (
        run.status === 'cancel_requested' &&
        !['cancel_requested', 'cancelled', 'interrupted'].includes(status)
      )
        throw new AppError(409, 'Cancellation is already in progress');
      const reactionReply = status === 'completed' && this.chatInteractions.reactionOnly(runId);
      if (reactionReply) fields = { ...fields, output: '' };
      this.db
        .prepare(
          'UPDATE app_runs SET status=?,output=?,error=?,effective_model=?,updated_at=? WHERE id=?',
        )
        .run(
          status,
          fields.output ?? run.output,
          fields.error ?? run.error,
          fields.effectiveModel ?? run.effectiveModel,
          now(),
          runId,
        );
      if (fields.modelReason)
        this.db
          .prepare('UPDATE app_run_meta SET model_reason=? WHERE run_id=?')
          .run(fields.modelReason, run.id);
      if (status === 'completed' && !reactionReply) {
        const messageId = uuid();
        const completedAt = now();
        this.db
          .prepare('INSERT INTO app_messages VALUES(?,?,?,?,?,?)')
          .run(messageId, run.threadId, run.id, 'assistant', fields.output ?? '', completedAt);
        if (run.taskId)
          this.db
            .prepare('INSERT INTO app_message_task_refs VALUES(?,?)')
            .run(messageId, run.taskId);
        const replyTarget = this.chatInteractions.consumeRunReplyTarget(run.id);
        if (replyTarget)
          this.chatInteractions.recordMessageReply(messageId, replyTarget, run.threadId, completedAt);
      }
      this.onDispatchTransition?.(run, status);
      const saved = this.run(runId);
      this.event('run.updated', saved, run.agentId, run.threadId, runId);
      return saved;
    })();
  }
  recover(includeLegacy = true) {
    return withoutWorkerClaim(() =>
      this.db.transaction(() => {
        const expired = this.claims.expire();
        if (!includeLegacy) {
          for (const id of expired) {
            this.db
              .prepare(
                "UPDATE app_controls SET status='interrupted',error='Worker ownership ended before guidance could be confirmed.' WHERE run_id=? AND status='delivering'",
              )
              .run(id);
            if (['running', 'cancel_requested'].includes(this.run(id).status))
              this.transition(id, 'interrupted', {
                error:
                  'Worker ownership ended during execution. Actions were not automatically repeated.',
              });
          }
          return;
        }
        this.db
          .prepare(
            `UPDATE app_controls SET status='interrupted',error='Guidance delivery was interrupted and was not automatically repeated.' WHERE status='delivering'
      AND (EXISTS(SELECT 1 FROM app_work_claims c WHERE c.run_id=app_controls.run_id AND c.status='lost') OR ? AND NOT EXISTS(SELECT 1 FROM app_work_claims c WHERE c.run_id=app_controls.run_id AND c.status='active' AND c.lease_until>?))`,
          )
          .run(includeLegacy ? 1 : 0, this.claims.clock());
        for (const row of this.db
          .prepare(
            `SELECT r.id FROM app_runs r LEFT JOIN app_work_claims c ON c.run_id=r.id WHERE r.status IN ('running','cancel_requested')
      AND (c.status='lost' OR ? AND c.run_id IS NULL)`,
          )
          .all(includeLegacy ? 1 : 0) as { id: string }[])
          this.transition(row.id, 'interrupted', {
            error:
              'Worker ownership ended during execution. Actions were not automatically repeated.',
          });
        for (const row of this.db
          .prepare("SELECT id FROM app_agents WHERE status='archived'")
          .all() as { id: string }[])
          this.archiveWork(row.id);
      })(),
    );
  }
  control(id: string) {
    const row = this.db
      .prepare(
        'SELECT id,run_id AS runId,request_key AS requestKey,text,status,error FROM app_controls WHERE id=?',
      )
      .get(id) as
      | {
          id: string;
          runId: string;
          requestKey: string;
          text: string;
          status: string;
          error: string | null;
        }
      | undefined;
    if (!row) throw new AppError(404, 'Guidance receipt not found');
    return row;
  }
  admitGuidance(runId: string, text: string, requestKey: string) {
    rejectAuthChatInput(text);
    return this.db.transaction(() => {
      const payloadHash = hash(JSON.stringify({ runId, text }));
      const previous = this.db
        .prepare('SELECT id,payload_hash FROM app_controls WHERE request_key=?')
        .get(requestKey) as { id: string; payload_hash: string } | undefined;
      if (previous) {
        if (previous.payload_hash !== payloadHash)
          throw new AppError(409, 'Request key was already used with different content');
        return { control: this.control(previous.id), created: false };
      }
      const run = this.run(runId);
      if (this.peers.workForRun(runId))
        throw new AppError(
          409,
          'Peer work uses its reviewed context. Send a new request in the Minion main chat instead of steering this thread.',
        );
      if (this.watchAnalysis.forRun(runId))
        throw new AppError(
          409,
          'Watch analysis uses its exact reviewed observation. Change the rule or ask in the main conversation instead of steering this thread',
        );
      if (run.status !== 'running') throw new AppError(409, 'This run is not accepting guidance');
      if (this.agent(run.agentId).status !== 'active')
        throw new AppError(409, 'Resume this Minion before adding guidance');
      const id = uuid();
      this.db
        .prepare("INSERT INTO app_controls VALUES(?,?,?,?,?,'delivering',NULL,?)")
        .run(id, runId, requestKey, payloadHash, text, now());
      return { control: this.control(id), created: true };
    })();
  }
  finishGuidance(
    id: string,
    status: 'delivered' | 'failed' | 'interrupted',
    error: string | null = null,
  ) {
    return this.db.transaction(() => {
      if (status === 'delivered') this.claims.assertWorker(this.control(id).runId);
      this.db
        .prepare("UPDATE app_controls SET status=?,error=? WHERE id=? AND status='delivering'")
        .run(status, error, id);
      const control = this.control(id);
      const run = this.run(control.runId);
      this.event('run.guidance', control, run.agentId, run.threadId, run.id);
      return control;
    })();
  }
  pairingWindow() {
    return pairingWindow(this);
  }
  openPairingWindow(requestKey: string = uuid()) {
    return openPairingWindow(this, requestKey);
  }
  closePairingWindow(windowId: string) {
    return closePairingWindow(this, windowId);
  }
  /** Trusted local seeding may omit enrollment; the public HTTP route always requires it. */
  requestPairing(name: string, enrollment = false) {
    if (enrollment) pairingWindow(this); // Commit expiry/clock closure even if admission is rejected.
    return this.db
      .transaction(() => {
        const window = enrollment ? requirePairingWindow(this) : null;
        const at = Date.now();
        const expiresAt = Math.min(at + 300_000, window?.expiresAt ?? Infinity);
        const active = (
          this.db
            .prepare(
              "SELECT count(*) AS n FROM app_devices WHERE status='pending' AND expires_at>?",
            )
            .get(at) as { n: number }
        ).n;
        if (active >= APP_HTTP_LIMITS.pendingPairings)
          throw new AppError(429, 'Too many pending devices. Try again later.');
        // Only expired, never-approved challenges can be discarded. Approved (including
        // expired/revoked) credentials and explicitly revoked challenges remain intact.
        this.db
          .prepare(
            `DELETE FROM app_devices WHERE id IN (
        SELECT id FROM app_devices WHERE status='pending' AND approved_at IS NULL AND expires_at<=?
        ORDER BY rowid DESC LIMIT -1 OFFSET ?)`,
          )
          .run(at, APP_HTTP_LIMITS.expiredPendingPairings);
        const retained = (
          this.db.prepare('SELECT count(*) AS n FROM app_devices').get() as { n: number }
        ).n;
        if (retained >= APP_HTTP_LIMITS.retainedDevices)
          throw new AppError(
            429,
            'Retained device history needs owner review before pairing another device.',
          );
        const id = uuid();
        const token = crypto.randomBytes(32).toString('base64url');
        const code = crypto.randomBytes(5).toString('hex').toUpperCase();
        this.db
          .prepare(
            'INSERT INTO app_devices(id,name,token_hash,approval_code,status,expires_at,created_at,pairing_window_id) VALUES(?,?,?,?,?,?,?,?)',
          )
          .run(id, name, hash(token), code, 'pending', expiresAt, now(), window?.windowId ?? null);
        this.event('device.updated', { id, status: 'pending' });
        return {
          id,
          token,
          code,
          installationId: this.installationId,
          expiresInSeconds: Math.max(1, Math.floor((expiresAt - at) / 1000)),
        };
      })
      .immediate();
  }
  pairing(id: string, token: string) {
    const row = this.db
      .prepare('SELECT id,status,expires_at FROM app_devices WHERE id=? AND token_hash=?')
      .get(id, hash(token)) as { id: string; status: string; expires_at: number } | undefined;
    if (!row) throw new AppError(401, 'Invalid pairing session');
    return {
      id: row.id,
      status:
        ['pending', 'active'].includes(row.status) && row.expires_at < Date.now()
          ? 'expired'
          : row.status,
      installationId: this.installationId,
    };
  }
  approve(code: string) {
    pairingWindow(this);
    return this.db
      .transaction(() => {
        pairingWindow(this);
        const row = this.db
          .prepare(
            "SELECT id,name FROM app_devices WHERE approval_code=? AND status='pending' AND expires_at>?",
          )
          .get(code.toUpperCase(), Date.now()) as { id: string; name: string } | undefined;
        if (!row) throw new AppError(404, 'No current pairing request with that code');
        this.db
          .prepare(
            "UPDATE app_devices SET status='active',approval_code=NULL,approved_at=?,expires_at=? WHERE id=?",
          )
          .run(now(), Date.now() + APP_LIMITS.deviceLifetimeSeconds * 1000, row.id);
        this.event('device.updated', { id: row.id, status: 'active' });
        return row;
      })
      .immediate();
  }
  authenticate(token: string, recordContact = false) {
    const device = this.db
      .prepare(
        "SELECT id,name,last_seen_at AS lastSeenAt FROM app_devices WHERE token_hash=? AND status='active' AND expires_at>?",
      )
      .get(hash(token), Date.now()) as
      { id: string; name: string; lastSeenAt: string | null } | undefined;
    if (!device) throw new AppError(401, 'Pair this device or renew its access');
    // Only fresh HTTP requests count. Rechecking a cached stream/download token is not phone contact.
    if (
      recordContact &&
      (!device.lastSeenAt || Date.now() - Date.parse(device.lastSeenAt) >= 60_000)
    )
      this.db.prepare('UPDATE app_devices SET last_seen_at=? WHERE id=?').run(now(), device.id);
    return { id: device.id, name: device.name };
  }
  renew(token: string) {
    const device = this.authenticate(token);
    const expiresAt = Date.now() + APP_LIMITS.deviceLifetimeSeconds * 1000;
    this.db
      .prepare("UPDATE app_devices SET expires_at=? WHERE id=? AND status='active'")
      .run(expiresAt, device.id);
    return { deviceId: device.id, expiresAt, installationId: this.installationId };
  }
  devices() {
    return this.db
      .prepare(
        'SELECT id,name,status,created_at AS createdAt,approved_at AS approvedAt FROM app_devices ORDER BY rowid DESC LIMIT 100',
      )
      .all();
  }
  devicePage(currentDeviceId: string, before?: string) {
    return devicePage(this, currentDeviceId, before);
  }
  device(id: string) {
    return getDevice(this, id);
  }
  revoke(id: string) {
    return revokeDevice(this, id);
  }
  learn(agentId: string, content: string, threadId?: string) {
    return this.knowledge.createOwner(
      agentId,
      { content, requestKey: uuid() },
      threadId ? { threadId } : undefined,
    ).memory.id;
  }
  learning(actorId: string, query = '') {
    return this.knowledge.page(actorId, { query }).memories;
  }
}
