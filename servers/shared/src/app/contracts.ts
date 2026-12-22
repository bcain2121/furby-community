import {
  minionDeletionReviewRequestSchema,
  minionDeletionReviewSchema,
  minionDeletionRequestSchema,
  minionDeletionReceiptSchema,
} from './minion-deletion-contracts.js';
import { runRecoverySchema, runRetryRequestSchema } from './run-recovery-contracts.js';
import {
  presentCustomCardSchema,
  respondCustomCardSchema,
  cancelCustomCardTaskSchema,
} from './custom-card-contracts.js';
import {
  reactionRequestSchema,
  askChoicesSchema,
  repostCardSchema,
  chooseCardSchema,
  cancelTaskChoiceSchema,
  deleteMessageRequestSchema,
  messageReplyPreviewSchema,
} from './chat-interaction-contracts.js';
import { prepareChatConnectionSchema } from './chat-connection-requests.js';
import { extensionRequestSchema, extensionViewSchema } from './extension-contracts.js';
import {
  composioActionViewSchema,
  editComposioActionSchema,
  approveComposioActionSchema,
} from './composio-actions.js';
import { composioRequestSchema, integrationOperationSchema } from './composio-contracts.js';
import { pluginSchema, pluginPageSchema, pluginDetailSchema } from './plugins.js';
import * as browser from './browser-contracts.js';
import * as browserStorage from './browser-storage-contracts.js';
import { z } from 'zod';
import { validationIssueSchema } from './validation-contracts.js';
import {
  serviceStatusSchema,
  serviceDoctorSchema,
  createRestartReviewSchema,
  restartReviewSchema,
  createServiceRestartSchema,
  serviceCommandSchema,
  serviceRestartAcceptedSchema,
} from './service-contracts.js';
import {
  telegramChannelStatusSchema,
  telegramInputPageRequestSchema,
  telegramInputSchema,
  telegramInputPageSchema,
  telegramDeliverySchema,
  telegramDeliveryPageSchema,
} from './telegram-channel-contracts.js';
import {
  createTelegramControlReviewSchema,
  telegramControlReviewSchema,
  createTelegramControlSchema,
  telegramControlReceiptSchema,
  telegramControlAcceptedSchema,
} from './telegram-control-contracts.js';
import { runtimeStatusSchema } from './runtime-status.js';
import characterCatalog from './character-catalog.json' with { type: 'json' };
import {
  ENVIRONMENT_LIMITS,
  writeEnvironmentSchema,
  removeEnvironmentSchema,
  shareEnvironmentSchema,
  environmentEntrySchema,
  environmentSetupSchema,
  environmentCatalogSchema,
  environmentReceiptSchema,
  abandonEnvironmentSchema,
} from './environment-contracts.js';
import {
  DEBUG_HISTORY_LIMITS,
  debugHistoryRequestSchema,
  chatStopRequestSchema,
  chatStopReceiptSchema,
  debugInputSchema,
  debugHistoryPageSchema,
} from './debug-contracts.js';
import {
  MESSAGE_DRAFT_LIMITS,
  prepareMessageDraftSchema,
  inspectMessageDraftSchema,
  messageDraftSchema,
  messageDraftSummarySchema,
  messageDraftPageSchema,
  conversationDraftPageSchema,
  messageDraftAcceptedSchema,
  messageReviewSchema,
  messageActionSchema,
  messageCheckSchema,
  draftCatalogSchema,
} from './message-draft-contracts.js';
import {
  NOTICE_LIMITS,
  notificationFieldsSchema,
  notificationPolicySchema,
  notificationPreviewRequestSchema,
  notificationChangeSchema,
  notificationPreviewSchema,
  notificationAcceptedSchema,
  noticeNextRequestSchema,
  noticeReceiptRequestSchema,
  noticeBatchSchema,
  noticeNextSchema,
  noticeItemsSchema,
  noticeHistorySchema,
} from './notification-policy-contracts.js';
import * as watch from './watch-contracts.js';
import { CURRENT_BACKEND_GENERATION } from '../operations/backend-state-compatibility.js';
// Readers 3+ may ask; older ones are told to update. Derived so a new generation can never be left out.
const SERVICE_READER_GENERATIONS = Array.from(
  { length: CURRENT_BACKEND_GENERATION - 2 },
  (_, index) => index + 3,
);
import * as watchAnalysis from './watch-analysis-contracts.js';
import * as ruleDraft from './rule-draft-contracts.js';
import {
  directoryCatalogSchema,
  directoryRequestSchema,
  directoryGrantSchema,
  directoryDecisionSchema,
  directoryRevokeSchema,
} from './directory-contracts.js';
import {
  attentionRouteRequestSchema,
  attentionPageRequestSchema,
  attentionSourceRequestSchema,
  attentionItemsRequestSchema,
  attentionRouteSchema,
  attentionItemSchema,
  attentionPageSchema,
} from './attention.js';
import {
  createScheduleSchema,
  editScheduleSchema,
  scheduleRevisionRequestSchema,
  activateScheduleSchema,
  scheduleLocalTimeRequestSchema,
  scheduleSchema,
  scheduleSummarySchema,
  schedulePageSchema,
  scheduleOccurrenceSchema,
  scheduleHistorySchema,
  scheduleAcceptedSchema,
  scheduleRunAcceptedSchema,
  scheduleReviewSchema,
  scheduleTaskInfoSchema,
} from './schedule-contracts.js';
import {
  gmailCatalogSchema,
  gmailAuthSchema,
  startGmailAuthSchema,
  GMAIL_AUTH_LIMITS,
} from './gmail-contracts.js';
import { gmailContentSchema } from './gmail-message.js';
import {
  GMAIL_ACTION_LIMITS,
  createGmailDraftSchema,
  editGmailDraftSchema,
  gmailRevisionRequestSchema,
  gmailActionRequestSchema,
  gmailDraftSchema,
  gmailDraftPageSchema,
  gmailDraftAcceptedSchema,
  gmailReviewSchema,
  gmailActionSchema,
  gmailCheckSchema,
  gmailActionPageSchema,
} from './gmail-draft-contracts.js';
import {
  deviceSchema,
  devicePageSchema,
  deviceDetailSchema,
  pairingWindowSchema,
  openPairingWindowSchema,
  closePairingWindowSchema,
  approvePairingSchema,
} from './device-contracts.js';
import {
  providerSchema,
  providerCatalogSchema,
  startProviderAuthSchema,
  providerAttemptSchema,
  providerInputSchema,
  providerRefreshSchema,
  providerTestRequestSchema,
  providerTestSchema,
  PROVIDER_LIMITS,
} from './provider-contracts.js';
import {
  CONNECTION_LIMITS,
  connectionSchema,
  connectionCatalogSchema,
  connectionOperationSchema,
  connectionManifestSchema,
  connectionAccessSchema,
  importConnectionsSchema,
  changeConnectionSchema,
  connectionActionSchema,
  approveConnectionSchema,
  startConnectionOperationSchema,
} from './connection-contracts.js';
import {
  modelRouteSchema,
  modelRunSchema,
  modelPolicySchema,
  changeModelPolicySchema,
  modelPolicyAcceptedSchema,
  modelDescriptorSchema,
  changeModelDefaultSchema,
  changeTaskModelSchema,
  taskModelSelectionSchema,
  taskModelAcceptedSchema,
} from './model-policy-contracts.js';
import {
  createAccessSchema,
  updateAccessSchema,
  revokeAccessSchema,
  accessSchema,
  fileEffectSchema,
  WORKSPACE_LIMITS,
} from './access-contracts.js';
import {
  createLearningSchema,
  changeLearningSchema,
  deleteLearningSchema,
  learningSchema,
  learningPageSchema,
  procedureSchema,
  LEARNING_LIMITS,
} from './learning-contracts.js';
import {
  ARTIFACT_LIMITS,
  artifactVersionSchema,
  artifactSchema,
  artifactPageSchema,
  artifactAcceptedSchema,
  artifactTextSchema,
  artifactUploadSchema,
} from './artifact-contracts.js';
import {
  ATTACHMENT_LIMITS,
  attachmentIdsSchema,
  attachmentSchema,
  revokeAttachmentSchema,
} from './attachment-contracts.js';
import {
  VOICE_LIMITS,
  voiceSourceSchema,
  voiceJobSchema,
  voiceUploadSchema,
  voiceActionSchema,
  voiceMessagePageSchema,
} from './voice-contracts.js';
import {
  SEARCH_LIMITS,
  searchRequestSchema,
  searchHitSchema,
  searchPageSchema,
} from './search-contracts.js';
import {
  PEER_LIMITS,
  peerLinkSchema,
  peerLinkPageRequestSchema,
  peerLinkPageSchema,
  peerLinkAcceptedSchema,
  createPeerLinkSchema,
  changePeerLinkSchema,
  revokePeerLinkSchema,
  peerTaskInfoSchema,
  peerConversationSchema,
} from './peer-contracts.js';

export const APP_PROTOCOL = 1;
export const APP_LIMITS = Object.freeze({
  messageCharacters: 32_000,
  guidanceCharacters: 8_000,
  requestBytes: 65_536,
  pageSize: 100,
  activeRuns: 2,
  queuedAndActiveRuns: 10,
  identities: 32,
  outputCharacters: 200_000,
  eventStreams: 16,
  retainedEvents: 10_000,
  eventRetentionSeconds: 7 * 86_400,
  deviceLifetimeSeconds: 30 * 86_400,
  responseBytes: 16 * 1024 * 1024,
  historyPageBytes: 2 * 1024 * 1024,
  eventBytes: 2 * 1024 * 1024,
  runPreviewCharacters: 8000,
  inputPreviewCharacters: 2000,
  appearanceUploadBytes: 8 * 1024 * 1024,
  appearancePixels: 16_000_000,
  appearanceStoredBytes: 256 * 1024 * 1024,
  appearanceImages: 256,
  appearanceWorkers: 2,
  taskBriefCharacters: 16_000,
  taskOutputCharacters: 64_000,
  taskFanOut: 3,
});
const id = z.uuid();
const revision = z.number().int().positive();
const nullableId = id.nullable();
export const characterShapeIds = [
  'pebble',
  'bean',
  'cloud',
  ...characterCatalog.shapes.map((shape) => shape.id),
] as [string, ...string[]];
const characterFields = {
  shape: z.enum(characterShapeIds),
  // Retain legacy RGB values on the wire; the editor offers only the catalog's 16 colors.
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  face: z.enum(characterCatalog.faces.map((face) => face.id) as [string, ...string[]]),
  glasses: z
    .enum(characterCatalog.glasses.map((item) => item.id) as [string, ...string[]])
    .optional(),
};
export const characterAppearanceSchema = z
  .object({ mode: z.literal('character'), ...characterFields })
  .strict();
export const appearanceSchema = z.discriminatedUnion('mode', [
  characterAppearanceSchema,
  z.object({ mode: z.literal('image'), ...characterFields, imageId: id }).strict(),
]);
export const appearanceCropSchema = z
  .object({
    horizontal: z.coerce.number().min(0).max(1).default(0.5),
    vertical: z.coerce.number().min(0).max(1).default(0.5),
    zoom: z.coerce.number().min(1).max(4).default(1),
  })
  .strict();
export const appearanceImageSchema = z.looseObject({
  id,
  agentId: id,
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  crop: appearanceCropSchema,
});
const agentFields = z.object({
  name: z.string().trim().min(1).max(80),
  purpose: z.string().trim().max(500),
  soul: z.string().max(12_000),
  instructions: z.string().max(32_000),
  model: z.string().min(1).max(200),
  thinking: z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']),
  appearance: appearanceSchema,
  status: z.enum(['active', 'paused', 'archived']),
});
export const pairingRequestSchema = z.object({ name: agentFields.shape.name }).strict();
export const createAgentSchema = agentFields
  .pick({
    name: true,
    purpose: true,
    soul: true,
    instructions: true,
    model: true,
    appearance: true,
  })
  .partial({ soul: true, instructions: true, appearance: true })
  .extend({ requestKey: id, appearance: characterAppearanceSchema.optional() })
  .strict();
export const updateAgentSchema = agentFields.partial().extend({ revision }).strict();
export const stopAgentRequestSchema = z.object({ revision, includeQueued: z.boolean() }).strict();
export const messageRequestSchema = z
  .object({
    text: z.string().trim().max(APP_LIMITS.messageCharacters),
    requestKey: id,
    attachmentVersionIds: attachmentIdsSchema.optional(),
    voiceSource: voiceSourceSchema.optional(),
    replyToMessageId: id.optional(),
  })
  .strict()
  .refine(
    (value) => value.text.length > 0 || !!value.attachmentVersionIds?.length,
    'Write a message or attach a file',
  );
export const steerRequestSchema = z
  .object({ text: z.string().trim().min(1).max(APP_LIMITS.guidanceCharacters), requestKey: id })
  .strict();
export const memoryRequestSchema = createLearningSchema;
export const taskFieldsSchema = z
  .object({
    title: z.string().trim().min(1).max(160),
    brief: z.string().trim().min(1).max(APP_LIMITS.taskBriefCharacters),
    executorId: id.optional(),
    modelPin: z.string().trim().min(1).max(200).optional(),
    thinkingPin: agentFields.shape.thinking.optional(),
    modelRoute: modelRouteSchema.optional(),
    maxSeconds: z.number().int().min(30).max(3600).default(1800),
    maxToolCalls: z.number().int().min(1).max(500).default(128),
  })
  .strict();
export const createTaskSchema = taskFieldsSchema.extend({ requestKey: id }).strict();
export const agentSchema = z.looseObject({
  ...agentFields.shape,
  id,
  role: z.enum(['companion', 'minion']),
  parentId: nullableId,
  revision,
  mainThreadId: id,
});
export const completeCompanionSetupSchema = z
  .object({
    requestKey: id,
    agentId: id,
    revision,
    name: agentFields.shape.name,
    appearance: appearanceSchema,
  })
  .strict();
export const companionSetupSchema = z.looseObject({
  installationId: id,
  agent: agentSchema,
  required: z.boolean(),
  completedAt: z.iso.datetime().nullable(),
  requestKey: nullableId,
});
export const lifecycleSchema = z.looseObject({
  agent: agentSchema,
  counts: z.object({
    queued: z.number().int().nonnegative(),
    running: z.number().int().nonnegative(),
    stopping: z.number().int().nonnegative(),
  }),
});
export const runStatusSchema = z.enum([
  'queued',
  'running',
  'cancel_requested',
  'completed',
  'failed',
  'cancelled',
  'interrupted',
]);
export const runSchema = z.looseObject({
  id,
  threadId: id,
  agentId: id,
  status: runStatusSchema,
  input: z.string(),
  requestKey: id,
  requestedModel: z.string(),
  effectiveModel: z.string().nullable(),
  output: z.string(),
  error: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  inputTruncated: z.boolean().optional(),
  outputTruncated: z.boolean().optional(),
  origin: z.enum(['owner', 'task', 'return']).optional(),
  taskId: nullableId.optional(),
  senderAgentId: nullableId.optional(),
  modelPinned: z.boolean().optional(),
  modelReason: z.string().nullable().optional(),
  modelPolicy: modelRunSchema.nullable().optional(),
  recovery: runRecoverySchema.optional(),
  retryOf: nullableId.optional(),
});
export const runRetryAcceptedSchema = z.object({
  requestKey: id,
  originalRunId: id,
  run: runSchema,
  created: z.boolean(),
});
export const messageSchema = z.looseObject({
  id,
  threadId: id,
  runId: nullableId,
  role: z.enum(['user', 'assistant', 'assignment', 'guidance', 'coordination']),
  content: z.string(),
  reactions: z
    .array(z.object({ actor: z.string(), emoji: z.string().max(32) }))
    .max(2)
    .optional(),
  createdAt: z.string(),
  taskId: nullableId.optional(),
  attachments: z.array(attachmentSchema).max(ATTACHMENT_LIMITS.perMessage).optional(),
  outputs: z
    .object({
      count: z.number().int().nonnegative(),
      versions: z.array(artifactVersionSchema).max(8),
      truncated: z.boolean(),
    })
    .optional(),
  voiceSource: voiceSourceSchema
    .extend({
      durationMs: z.number().int().positive(),
      provider: z.string(),
      model: z.string(),
      audioAvailable: z.boolean().optional(),
    })
    .optional(),
  cardAcknowledgement: z.boolean().optional(),
  replyTo: messageReplyPreviewSchema.optional(),
});
export const stoppedAgentSchema = z.looseObject({
  agentId: id,
  revision,
  runs: z.array(runSchema),
});
export const threadSchema = z.looseObject({
  id,
  agentId: id,
  kind: z.enum(['main', 'task']),
  title: z.string(),
  taskId: nullableId.optional(),
});
export const taskSchema = z.looseObject({
  id,
  delegatorId: id,
  executorId: id,
  sourceRunId: nullableId,
  sourceThreadId: id,
  threadId: id,
  returnThreadId: id,
  title: z.string(),
  brief: z.string(),
  briefTruncated: z.boolean(),
  modelPin: z.string().nullable(),
  thinkingPin: z.string().nullable(),
  maxSeconds: z.number().int(),
  hasTimeLimit: z.boolean().optional(),
  maxToolCalls: z.number().int(),
  latestRunId: nullableId,
  status: z.enum([...runStatusSchema.options, 'waiting', 'reply_blocked', 'expired']),
  requestedModel: z.string().nullable(),
  effectiveModel: z.string().nullable(),
  modelReason: z.string().nullable(),
  reportStatus: z.enum(['none', 'pending', 'queued', 'delivered', 'failed']),
  createdAt: z.string(),
  updatedAt: z.string(),
  peer: peerTaskInfoSchema.nullable().optional(),
  modelPolicy: modelRunSchema.nullable().optional(),
  modelSelection: taskModelSelectionSchema.nullable().optional(),
  schedule: scheduleTaskInfoSchema.nullable().optional(),
});
export const coordinationSchema = z.looseObject({
  id,
  taskId: id,
  kind: z.enum(['assignment', 'result']),
  senderId: nullableId,
  recipientId: id,
  sourceRunId: nullableId,
  returnRunId: nullableId,
  status: z.string(),
  content: z.string(),
  createdAt: z.string(),
  channel: z.enum(['peer']).optional(),
  peerRootId: id.optional(),
  peerThreadId: id.optional(),
});
export const controlSchema = z.looseObject({
  id,
  runId: id,
  requestKey: id,
  text: z.string(),
  status: z.enum(['delivering', 'delivered', 'interrupted', 'failed']),
  error: z.string().nullable(),
});
export const eventSchema = z.looseObject({
  seq: z.number().int().positive(),
  type: z.string(),
  agentId: nullableId,
  threadId: nullableId,
  runId: nullableId,
  data: z.unknown(),
  at: z.string(),
});
export const snapshotSchema = z.looseObject({
  installationId: id,
  cursor: z.number().int().nonnegative(),
  agents: z.array(agentSchema),
  threads: z.array(threadSchema),
  runs: z.array(runSchema),
  tasks: z.array(taskSchema).optional(),
  companionSetup: companionSetupSchema.optional(),
  progress: z.record(z.string(), z.string().max(80)).optional(),
});
export const messagePageSchema = z.looseObject({
  thread: threadSchema,
  messages: z.array(messageSchema).max(APP_LIMITS.pageSize),
  nextBefore: id.nullable(),
  anchorId: id.optional(),
});
export const admissionSchema = z.looseObject({
  run: runSchema,
  created: z.boolean(),
  cursor: z.number().int().nonnegative(),
});
export const pairingSchema = z.looseObject({
  id,
  token: z.string(),
  code: z.string(),
  installationId: id,
  expiresInSeconds: z.number(),
  executionMode: z.enum(['live', 'fixture']).optional(),
});
export const pairingStateSchema = z.looseObject({
  id,
  status: z.enum(['pending', 'active', 'expired', 'revoked']),
  installationId: id,
});
export const errorSchema = z.looseObject({
  error: z.string(),
  code: z.string().optional(),
  issues: z.array(validationIssueSchema).max(8).optional(),
});

/** These schemas also generate the checked-in OpenAPI and Android contract fixtures. */
export const chatReactionSchema = z.object({ actor: z.string(), emoji: z.string().max(32) });
export const chatChoiceSchema = z.object({
  id: z.uuid(),
  threadId: z.uuid(),
  agentId: z.uuid(),
  runId: z.uuid(),
  title: z.string(),
  body: z.string(),
  options: z
    .array(z.object({ id: z.string(), label: z.string() }))
    .min(1)
    .max(8),
  selected: z.string().nullable(),
  canCancelTask: z.boolean().optional(),
  createdAt: z.string(),
  answer: runSchema.nullable().optional(),
});
export const chatPostSchema = z.object({
  id: z.uuid(),
  threadId: z.uuid(),
  kind: z.enum(['choice', 'message-draft', 'rule-draft', 'directory']),
  referenceId: z.uuid(),
  createdAt: z.string(),
  value: z.unknown(),
});
export const chatPageSchema = z.object({
  threadId: z.uuid(),
  cards: z.array(chatPostSchema).max(20),
  nextBefore: z.uuid().nullable(),
  recentReactions: z.array(z.string().max(32)).max(4).optional(),
});
export const ownerActionSchema = z.object({
  id: z.string().min(1).max(100),
  threadId: z.uuid(),
  kind: z.enum([
    'choice',
    'message-draft',
    'rule-draft',
    'directory',
    'key-setup',
    'integration',
    'connection-setup',
    'run-result',
    'notice-group',
    'composio-action',
    'custom-card',
  ]),
  referenceId: z.uuid(),
  createdAt: z.iso.datetime(),
  value: z.record(z.string(), z.unknown()),
});
export const ownerActionPageSchema = z.object({
  threadId: z.uuid(),
  cards: z.array(ownerActionSchema).max(20),
  nextBefore: z.string().max(768).nullable(),
  recentReactions: z.array(z.string().max(32)).max(4),
});
export const resolveChatActionSchema = z.object({
  threadId: z.uuid(),
  source: z.object({
    kind: z.enum([
      'gmail-draft',
      'watch',
      'schedule',
      'directory',
      'key-setup',
      'run',
      'notice-group',
      'composio-action',
      'choice',
      'custom-card',
    ]),
    id: z.uuid(),
  }),
  card: ownerActionSchema,
});
export const appSchemas = {
  OwnerAction: ownerActionSchema,
  OwnerActionPage: ownerActionPageSchema,
  ResolvedChatAction: resolveChatActionSchema,
  PrepareChatConnectionRequest: prepareChatConnectionSchema,
  ReactionRequest: reactionRequestSchema,
  ChatReaction: chatReactionSchema,
  AskChoicesRequest: askChoicesSchema,
  ChatChoice: chatChoiceSchema,
  RepostCardRequest: repostCardSchema,
  ChooseCardRequest: chooseCardSchema,
  CancelTaskChoiceRequest: cancelTaskChoiceSchema,
  PresentCustomCardRequest: presentCustomCardSchema,
  RespondCustomCardRequest: respondCustomCardSchema,
  CancelCustomCardTaskRequest: cancelCustomCardTaskSchema,
  ChatPost: chatPostSchema,
  ChatPage: chatPageSchema,
  ExtensionRequest: extensionRequestSchema,
  Extension: extensionViewSchema,
  ExtensionPage: z.object({ extensions: z.array(extensionViewSchema) }),
  ComposioAction: composioActionViewSchema,
  EditComposioAction: editComposioActionSchema,
  ApproveComposioAction: approveComposioActionSchema,
  DeclineComposioAction: z.object({ revision: z.number().int().positive() }).strict(),
  ComposioRequest: composioRequestSchema,
  IntegrationOperation: integrationOperationSchema,
  Plugin: pluginSchema,
  PluginPage: pluginPageSchema,
  PluginDetail: pluginDetailSchema,
  BrowserAction: browser.browserActionSchema,
  BrowserStartRequest: browser.browserStartSchema,
  BrowserSessionRequest: browser.browserSessionSchema,
  BrowserControlRequest: browser.browserControlSchema,
  BrowserActionRequest: browser.browserRequestSchema,
  BrowserPage: browser.browserPageSchema,
  BrowserStatus: browser.browserStatusSchema,
  BrowserStorageInfo: browserStorage.browserStorageInfo,
  BrowserStorageReviewRequest: browserStorage.browserStorageReviewRequest,
  BrowserStorageReview: browserStorage.browserStorageReview,
  BrowserStorageClearRequest: browserStorage.browserStorageClearRequest,
  BrowserStorageReceipt: browserStorage.browserStorageReceipt,
  PrepareWatchRuleRequest: ruleDraft.prepareWatchRuleSchema,
  PrepareScheduledWorkRequest: ruleDraft.prepareScheduledWorkSchema,
  RuleDraft: ruleDraft.ruleDraftSchema,
  RuleDraftPageRequest: ruleDraft.ruleDraftPageRequestSchema,
  RuleDraftPage: ruleDraft.ruleDraftPageSchema,
  RuleDraftAccepted: ruleDraft.ruleDraftAcceptedSchema,
  AttentionRouteRequest: attentionRouteRequestSchema,
  AttentionSourceRequest: attentionSourceRequestSchema,
  AttentionItemsRequest: attentionItemsRequestSchema,
  AttentionPageRequest: attentionPageRequestSchema,
  AttentionRoute: attentionRouteSchema,
  AttentionItem: attentionItemSchema,
  AttentionPage: attentionPageSchema,
  CreateSchedule: createScheduleSchema,
  EditSchedule: editScheduleSchema,
  ScheduleRevisionRequest: scheduleRevisionRequestSchema,
  ActivateSchedule: activateScheduleSchema,
  ScheduleLocalTimeRequest: scheduleLocalTimeRequestSchema,
  Schedule: scheduleSchema,
  ScheduleSummary: scheduleSummarySchema,
  SchedulePage: schedulePageSchema,
  ScheduleOccurrence: scheduleOccurrenceSchema,
  ScheduleHistory: scheduleHistorySchema,
  ScheduleAccepted: scheduleAcceptedSchema,
  ScheduleRunAccepted: scheduleRunAcceptedSchema,
  ScheduleReview: scheduleReviewSchema,
  ScheduleTaskInfo: scheduleTaskInfoSchema,
  GmailCatalog: gmailCatalogSchema,
  GmailAuthorization: gmailAuthSchema,
  StartGmailAuthRequest: startGmailAuthSchema,
  GmailContent: gmailContentSchema,
  GmailDraft: gmailDraftSchema,
  GmailDraftPage: gmailDraftPageSchema,
  GmailDraftAccepted: gmailDraftAcceptedSchema,
  GmailReview: gmailReviewSchema,
  GmailAction: gmailActionSchema,
  GmailCheck: gmailCheckSchema,
  GmailActionPage: gmailActionPageSchema,
  CreateGmailDraftRequest: createGmailDraftSchema,
  EditGmailDraftRequest: editGmailDraftSchema,
  GmailRevisionRequest: gmailRevisionRequestSchema,
  GmailActionRequest: gmailActionRequestSchema,
  Appearance: appearanceSchema,
  PairingRequest: pairingRequestSchema,
  Pairing: pairingSchema,
  PairingState: pairingStateSchema,
  RuntimeStatus: runtimeStatusSchema,
  CompanionSetup: companionSetupSchema,
  CompleteCompanionSetupRequest: completeCompanionSetupSchema,
  MinionDeletionReviewRequest: minionDeletionReviewRequestSchema,
  MinionDeletionReview: minionDeletionReviewSchema,
  MinionDeletionRequest: minionDeletionRequestSchema,
  MinionDeletionReceipt: minionDeletionReceiptSchema,
  CreateAgent: createAgentSchema,
  UpdateAgent: updateAgentSchema,
  Agent: agentSchema,
  Run: runSchema,
  RunRecovery: runRecoverySchema,
  RunRetryRequest: runRetryRequestSchema,
  RunRetryAccepted: runRetryAcceptedSchema,
  Message: messageSchema,
  MessageReplyPreview: messageReplyPreviewSchema,
  DeleteMessageRequest: deleteMessageRequestSchema,
  AgentLifecycle: lifecycleSchema,
  StopAgentRequest: stopAgentRequestSchema,
  StoppedAgent: stoppedAgentSchema,
  MessageRequest: messageRequestSchema,
  SteerRequest: steerRequestSchema,
  Control: controlSchema,
  MemoryRequest: memoryRequestSchema,
  Thread: threadSchema,
  Event: eventSchema,
  Snapshot: snapshotSchema,
  MessagePage: messagePageSchema,
  Admission: admissionSchema,
  Error: errorSchema,
  AppearanceCrop: appearanceCropSchema,
  AppearanceImage: appearanceImageSchema,
  CreateTask: createTaskSchema,
  Task: taskSchema,
  Coordination: coordinationSchema,
  Model: modelDescriptorSchema,
  ModelPolicy: modelPolicySchema,
  ChangeModelPolicy: changeModelPolicySchema,
  ModelPolicyAccepted: modelPolicyAcceptedSchema,
  ModelRun: modelRunSchema,
  ChangeModelDefault: changeModelDefaultSchema,
  ModelDefaultAccepted: z.object({
    agent: agentSchema,
    replayed: z.boolean(),
    acceptedRevision: revision,
  }),
  ChangeTaskModel: changeTaskModelSchema,
  TaskModelSelection: taskModelSelectionSchema,
  TaskModelAccepted: taskModelAcceptedSchema,
  Device: deviceSchema,
  DevicePage: devicePageSchema,
  DeviceDetail: deviceDetailSchema,
  PairingWindow: pairingWindowSchema,
  OpenPairingWindow: openPairingWindowSchema,
  ClosePairingWindow: closePairingWindowSchema,
  ApprovePairing: approvePairingSchema,
  Provider: providerSchema,
  ProviderCatalog: providerCatalogSchema,
  StartProviderAuthRequest: startProviderAuthSchema,
  ProviderAttempt: providerAttemptSchema,
  ProviderInputRequest: providerInputSchema,
  ProviderRefreshRequest: providerRefreshSchema,
  ProviderTestRequest: providerTestRequestSchema,
  ProviderTest: providerTestSchema,
  Connection: connectionSchema,
  ConnectionCatalog: connectionCatalogSchema,
  ConnectionOperation: connectionOperationSchema,
  ConnectionManifest: connectionManifestSchema,
  ConnectionAccess: connectionAccessSchema,
  ImportConnectionsRequest: importConnectionsSchema,
  ChangeConnectionRequest: changeConnectionSchema,
  ConnectionActionRequest: connectionActionSchema,
  ApproveConnectionRequest: approveConnectionSchema,
  StartConnectionOperationRequest: startConnectionOperationSchema,
  CreateAccess: createAccessSchema,
  UpdateAccess: updateAccessSchema,
  RevokeAccess: revokeAccessSchema,
  Access: accessSchema,
  FileEffect: fileEffectSchema,
  Learning: learningSchema,
  LearningPage: learningPageSchema,
  ChangeLearning: changeLearningSchema,
  DeleteLearning: deleteLearningSchema,
  Procedure: procedureSchema,
  Artifact: artifactSchema,
  ArtifactVersion: artifactVersionSchema,
  ArtifactPage: artifactPageSchema,
  ArtifactAccepted: artifactAcceptedSchema,
  ArtifactText: artifactTextSchema,
  ArtifactUploadRequest: artifactUploadSchema,
  Attachment: attachmentSchema,
  RevokeAttachmentRequest: revokeAttachmentSchema,
  VoiceMessagePage: voiceMessagePageSchema,
  VoiceJob: voiceJobSchema,
  VoiceSource: voiceSourceSchema,
  VoiceUploadRequest: voiceUploadSchema,
  VoiceActionRequest: voiceActionSchema,
  SearchRequest: searchRequestSchema,
  SearchHit: searchHitSchema,
  SearchPage: searchPageSchema,
  PeerLink: peerLinkSchema,
  PeerLinkPageRequest: peerLinkPageRequestSchema,
  PeerLinkPage: peerLinkPageSchema,
  PeerLinkAccepted: peerLinkAcceptedSchema,
  CreatePeerLinkRequest: createPeerLinkSchema,
  ChangePeerLinkRequest: changePeerLinkSchema,
  RevokePeerLinkRequest: revokePeerLinkSchema,
  PeerTaskInfo: peerTaskInfoSchema,
  PeerConversation: peerConversationSchema,
  DirectoryCatalog: directoryCatalogSchema,
  DirectoryRequest: directoryRequestSchema,
  DirectoryGrant: directoryGrantSchema,
  DirectoryDecisionRequest: directoryDecisionSchema,
  DirectoryRevokeRequest: directoryRevokeSchema,
  WriteEnvironment: writeEnvironmentSchema,
  RemoveEnvironment: removeEnvironmentSchema,
  ShareEnvironment: shareEnvironmentSchema,
  EnvironmentEntry: environmentEntrySchema,
  EnvironmentSetup: environmentSetupSchema,
  EnvironmentCatalog: environmentCatalogSchema,
  EnvironmentReceipt: environmentReceiptSchema,
  AbandonEnvironment: abandonEnvironmentSchema,
  DebugHistoryRequest: debugHistoryRequestSchema,
  ChatStopRequest: chatStopRequestSchema,
  ChatStopReceipt: chatStopReceiptSchema,
  DebugInput: debugInputSchema,
  DebugHistoryPage: debugHistoryPageSchema,
  PrepareMessageDraft: prepareMessageDraftSchema,
  InspectMessageDraft: inspectMessageDraftSchema,
  MessageDraft: messageDraftSchema,
  MessageDraftSummary: messageDraftSummarySchema,
  MessageDraftPage: messageDraftPageSchema,
  ConversationDraftPage: conversationDraftPageSchema,
  MessageDraftAccepted: messageDraftAcceptedSchema,
  MessageReview: messageReviewSchema,
  MessageAction: messageActionSchema,
  MessageCheck: messageCheckSchema,
  DraftCatalog: draftCatalogSchema,
  NotificationFields: notificationFieldsSchema,
  NotificationPolicy: notificationPolicySchema,
  NotificationPreviewRequest: notificationPreviewRequestSchema,
  NotificationChangeRequest: notificationChangeSchema,
  NotificationPreview: notificationPreviewSchema,
  NotificationAccepted: notificationAcceptedSchema,
  NoticeNextRequest: noticeNextRequestSchema,
  NoticeReceiptRequest: noticeReceiptRequestSchema,
  NoticeBatch: noticeBatchSchema,
  NoticeNext: noticeNextSchema,
  NoticeItems: noticeItemsSchema,
  NoticeHistory: noticeHistorySchema,
  WatchFields: watch.watchFieldsSchema,
  CreateWatchRequest: watch.createWatchSchema,
  EditWatchRequest: watch.editWatchSchema,
  WatchRevisionRequest: watch.watchRevisionRequestSchema,
  WatchReviewRequest: watch.watchReviewRequestSchema,
  ActivateWatchRequest: watch.activateWatchSchema,
  Watch: watch.watchSchema,
  WatchAccepted: watch.watchAcceptedSchema,
  WatchPage: watch.watchPageSchema,
  WatchReview: watch.watchReviewSchema,
  WatchReceipt: watch.watchReceiptSchema,
  WatchObservation: watch.watchObservationSchema,
  WatchHistory: watch.watchHistorySchema,
  WatchObservations: watch.watchObservationsSchema,
  WatchAnalysisFields: watchAnalysis.watchAnalysisFieldsSchema,
  WatchDecision: watchAnalysis.watchDecisionSchema,
  WatchAnalysisReview: watchAnalysis.watchAnalysisReviewSchema,
  WatchAnalysisRecord: watchAnalysis.watchAnalysisRecordSchema,
  WatchAnalysisPage: watchAnalysis.watchAnalysisPageSchema,
  ServiceStatus: serviceStatusSchema,
  ServiceDoctor: serviceDoctorSchema,
  CreateRestartReview: createRestartReviewSchema,
  RestartReview: restartReviewSchema,
  CreateServiceRestart: createServiceRestartSchema,
  ServiceCommand: serviceCommandSchema,
  ServiceRestartAccepted: serviceRestartAcceptedSchema,
  TelegramChannelStatus: telegramChannelStatusSchema,
  TelegramInputPageRequest: telegramInputPageRequestSchema,
  TelegramInput: telegramInputSchema,
  TelegramInputPage: telegramInputPageSchema,
  TelegramDelivery: telegramDeliverySchema,
  TelegramDeliveryPage: telegramDeliveryPageSchema,
  CreateTelegramControlReview: createTelegramControlReviewSchema,
  TelegramControlReview: telegramControlReviewSchema,
  CreateTelegramControl: createTelegramControlSchema,
  TelegramControlReceipt: telegramControlReceiptSchema,
  TelegramControlAccepted: telegramControlAcceptedSchema,
};

export function appOpenApi() {
  const ref = (name: keyof typeof appSchemas) => ({ $ref: `#/components/schemas/${name}` });
  const json = (schema: unknown) => ({ 'application/json': { schema } });
  const operation = (
    response: unknown,
    input?: keyof typeof appSchemas,
    status = 200,
    publicRoute = false,
    idempotent = false,
  ) => ({
    security: publicRoute ? [] : [{ device: [] }],
    ...(input ? { requestBody: { required: true, content: json(ref(input)) } } : {}),
    responses: {
      [status]: { description: 'Successful operation', content: json(response) },
      ...(idempotent
        ? {
            '200': {
              description: 'Existing acceptance or equivalent current grant',
              content: json(response),
            },
          }
        : {}),
      '4XX': {
        description: 'Invalid input, authority, state, cursor or limit',
        headers: {
          'X-Furby-Protocol': {
            description:
              'Furby JSON errors identify their protocol. Opaque or untagged route authorization failures must not clear a phone pairing.',
            schema: { type: 'string', const: String(APP_PROTOCOL) },
          },
        },
        content: json(ref('Error')),
      },
    },
  });
  const object = (properties: Record<string, unknown>, optional: string[] = []) => ({
    type: 'object',
    properties,
    required: Object.keys(properties).filter((key) => !optional.includes(key)),
  });
  const array = (name: keyof typeof appSchemas) => ({ type: 'array', items: ref(name) });
  const pathId = (name: string) => ({
    name,
    in: 'path',
    required: true,
    schema: { type: 'string', format: 'uuid' },
  });
  const schemas = Object.fromEntries(
    Object.entries(appSchemas).map(([name, schema]) => {
      const request =
        name.endsWith('Request') || /^(Create|Update|Change|Delete|Revoke)/u.test(name);
      const { $schema, ...value } = z.toJSONSchema(schema, { io: request ? 'input' : 'output' });
      return [name, value];
    }),
  );
  return {
    openapi: '3.1.0',
    info: {
      title: 'Furby development phone gateway',
      version: '1.0.0-dev',
      description:
        'Implemented development API only. Owner-device access is distinct from Minion executor authority. Pending pairing tokens authorize only pairing status until local approval. No production listener is implied.',
    },
    components: {
      securitySchemes: {
        device: {
          type: 'http',
          scheme: 'bearer',
          description: 'Installation-bound revocable device token. Never send tokens in URLs.',
        },
      },
      schemas,
    },
    'x-furby-limits': APP_LIMITS,
    'x-furby-environment-limits': ENVIRONMENT_LIMITS,
    'x-furby-debug-history-limits': DEBUG_HISTORY_LIMITS,
    'x-furby-message-draft-limits': MESSAGE_DRAFT_LIMITS,
    'x-furby-notice-limits': NOTICE_LIMITS,
    'x-furby-watch-limits': watch.WATCH_LIMITS,
    'x-furby-watch-analysis-limits': watchAnalysis.WATCH_ANALYSIS_LIMITS,
    'x-furby-rule-draft-limits': ruleDraft.RULE_DRAFT_LIMITS,
    'x-furby-gmail-auth-limits': GMAIL_AUTH_LIMITS,
    'x-furby-gmail-action-limits': GMAIL_ACTION_LIMITS,
    'x-furby-workspace-limits': WORKSPACE_LIMITS,
    'x-furby-learning-limits': LEARNING_LIMITS,
    'x-furby-artifact-limits': ARTIFACT_LIMITS,
    'x-furby-attachment-limits': ATTACHMENT_LIMITS,
    'x-furby-voice-limits': VOICE_LIMITS,
    'x-furby-search-limits': SEARCH_LIMITS,
    'x-furby-peer-limits': PEER_LIMITS,
    'x-furby-provider-limits': PROVIDER_LIMITS,
    'x-furby-connection-limits': CONNECTION_LIMITS,
    paths: {
      '/v1/threads/{id}/actions': {
        parameters: [pathId('id')],
        get: {
          ...operation(ref('OwnerActionPage')),
          parameters: [
            { name: 'before', in: 'query', schema: { type: 'string', maxLength: 768 } },
            { name: 'include', in: 'query', schema: { type: 'string', maxLength: 256 } },
          ],
          description:
            'Canonical owner-visible chat cards, drafts, rules, protected key requests and connection setup. Main Companion view includes its child decisions; Minion views do not include siblings. Cursor is opaque and bound to this conversation. Read only; displaying a card never starts an effect.',
        },
      },
      '/v1/chat-actions/resolve': {
        get: {
          ...operation(ref('ResolvedChatAction')),
          parameters: [
            {
              name: 'kind',
              in: 'query',
              required: true,
              schema: {
                type: 'string',
                enum: [
                  'gmail-draft',
                  'watch',
                  'schedule',
                  'directory',
                  'key-setup',
                  'run',
                  'notice-group',
                  'composio-action',
                  'choice',
                  'custom-card',
                ],
              },
            },
            { name: 'id', in: 'query', required: true, schema: { type: 'string', format: 'uuid' } },
            { name: 'threadId', in: 'query', schema: { type: 'string', format: 'uuid' } },
            { name: 'include', in: 'query', schema: { type: 'string', maxLength: 256 } },
          ],
          description:
            'Resolve an exact alert/action into its authorized chat card. Preserves a permitted current conversation; otherwise routes to the Companion. Does not repost, approve, send or create work.',
        },
      },
      '/v1/threads/{id}/integrations/{contextId}': {
        parameters: [pathId('id'), pathId('contextId')],
        get: {
          ...operation({ type: 'object' }),
          description:
            'Paired owner continuation of a model-created integration card. Sign-in links are transient and returned only to the authenticated native UI, never persisted in the chat feed or model result. Native continuation creates its own device-bound search.',
        },
      },
      '/v1/chat-connection-requests/{id}/save': {
        parameters: [pathId('id')],
        post: {
          ...operation(
            object({
              connections: array('Connection'),
              revision: { type: 'integer' },
              acceptedRevision: { type: 'integer' },
              replayed: { type: 'boolean' },
            }),
            'ImportConnectionsRequest',
          ),
          description:
            'Save one exactly reviewed connection configuration inactive from its chat proposal, once. Discovery, OAuth and exact owner tool access use their existing separately reviewed native controls in the same chat card.',
        },
      },
      '/v1/threads/{id}/chat': {
        parameters: [pathId('id')],
        get: {
          ...operation(ref('ChatPage')),
          parameters: [{ name: 'before', in: 'query', schema: { type: 'string', format: 'uuid' } }],
          description:
            'Saved choice and reposted approval references in this exact owner-visible conversation. Each post projects canonical current state; reposting never replays an action.',
        },
      },
      '/v1/threads/{id}/chat/cards/repost': {
        parameters: [pathId('id')],
        post: {
          ...operation(
            object({ post: ref('ChatPost'), replayed: { type: 'boolean' } }),
            'RepostCardRequest',
          ),
          description:
            'Repost one canonical card with an idempotent request key. Does not revive expired file permission, approve or execute anything.',
        },
      },
      '/v1/threads/{id}/chat/messages/{messageId}': {
        parameters: [pathId('id'), pathId('messageId')],
        put: {
          ...operation(
            object({
              messageId: { type: 'string', format: 'uuid' },
              reactions: array('ChatReaction'),
            }),
            'ReactionRequest',
          ),
          description:
            'Set or remove the shared owner reaction. A reaction is never approval and does not start a model turn.',
        },
      },
      '/v1/threads/{id}/chat/messages/{messageId}/delete': {
        parameters: [pathId('id'), pathId('messageId')],
        post: {
          ...operation(
            object({
              deleted: { const: true },
              messageId: { type: 'string', format: 'uuid' },
              threadId: { type: 'string', format: 'uuid' },
              replayed: { type: 'boolean' },
            }),
            'DeleteMessageRequest',
          ),
          description:
            'Idempotently remove a saved chat message from the visible conversation timeline, search, and future context. Refuses active runs.',
        },
      },
      '/v1/threads/{id}/chat/choices/{cardId}': {
        parameters: [pathId('id'), pathId('cardId')],
        post: {
          ...operation(
            object({ card: ref('ChatChoice'), run: ref('Run'), created: { type: 'boolean' } }),
            'ChooseCardRequest',
          ),
          description:
            'Record one saved answer and admit its canonical follow-up once. Repeating the same answer returns the original run; a conflicting answer is rejected.',
        },
      },
      '/v1/threads/{id}/chat/choices/{cardId}/cancel': {
        parameters: [pathId('id'), pathId('cardId')],
        post: {
          ...operation(
            object({ card: ref('ChatChoice'), created: { type: 'boolean' } }),
            'CancelTaskChoiceRequest',
          ),
          description:
            'Cancel only the current ordinary task bound to this saved question. Repeated cancellation reads its canonical cancelled state; an answered or stale question never stops newer work. No continuation is admitted.',
        },
      },
      '/v1/threads/{id}/chat/custom-cards/{cardId}/respond': {
        parameters: [pathId('id'), pathId('cardId')],
        post: {
          ...operation(
            object({ card: { type: 'object' }, run: ref('Run'), created: { type: 'boolean' } }),
            'RespondCustomCardRequest',
          ),
          description:
            'Submit an interactive declarative Furby Card once with an idempotent requestKey and admit its structured continuation.',
        },
      },
      '/v1/threads/{id}/chat/custom-cards/{cardId}/cancel': {
        parameters: [pathId('id'), pathId('cardId')],
        post: {
          ...operation(
            object({ card: { type: 'object' }, created: { type: 'boolean' } }),
            'CancelCustomCardTaskRequest',
          ),
          description:
            'Cancel the waiting ordinary task bound to this pending declarative Furby Card.',
        },
      },
      '/v1/plugins': {
        get: {
          ...operation(ref('PluginPage')),
          parameters: [
            { name: 'q', in: 'query', schema: { type: 'string', maxLength: 200 } },
            {
              name: 'kind',
              in: 'query',
              schema: { type: 'string', enum: ['skill', 'extension', 'built-in'] },
            },
            {
              name: 'offset',
              in: 'query',
              schema: { type: 'integer', minimum: 0, maximum: 10000 },
            },
          ],
          description: 'Metadata only; browsing does not load or install extensions.',
        },
      },
      '/v1/plugins/{id}': {
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            schema: { type: 'string', pattern: '^[a-f0-9]{64}$' },
          },
        ],
        get: operation(ref('PluginDetail')),
      },
      '/v1/extensions': {
        get: {
          ...operation(ref('ExtensionPage')),
          description:
            'Actual app-local Pi extensions, active revisions, tools and load errors. Inventory does not load unrelated global extensions.',
        },
        post: {
          ...operation({}, 'ExtensionRequest'),
          description:
            'Keyed owner extension creation, validation, reload, test, disable and rollback. Trusted server code; validation worker is not an OS sandbox.',
        },
      },
      '/v1/integrations/routes': {
        get: {
          ...operation({ type: 'object' }),
          description:
            'Explicit future source preferences; native Gmail remains the existing drafts/checks default. Preferences grant no access and cannot rewrite or replay an action.',
        },
      },
      '/v1/integrations/composio/status': {
        get: {
          ...operation({ type: 'object' }),
          description:
            'Protected Platform key setup state and retained consumer connection identifiers. No credential values.',
        },
      },
      '/v1/integrations/composio/catalog': {
        get: {
          ...operation({ type: 'object' }),
          parameters: [
            { name: 'q', in: 'query', schema: { type: 'string', maxLength: 200 } },
            { name: 'cursor', in: 'query', schema: { type: 'string', maxLength: 2048 } },
            { name: 'category', in: 'query', schema: { type: 'string', maxLength: 100 } },
            { name: 'connected', in: 'query', schema: { type: 'string', enum: ['true', 'false'] } },
          ],
          description:
            'Current paginated provider toolkit directory; availability and authorization remain separate.',
        },
      },
      '/v1/integrations/composio/actions/{id}': {
        parameters: [pathId('id')],
        get: operation(ref('ComposioAction')),
        patch: operation(ref('ComposioAction'), 'EditComposioAction'),
      },
      '/v1/integrations/composio/actions/{id}/approve': {
        parameters: [pathId('id')],
        post: {
          ...operation(ref('ComposioAction'), 'ApproveComposioAction'),
          description:
            'Paired owner approves the exact source/account/schema/fields revision. Concurrent approvals execute once; uncertain outcomes never resend automatically.',
        },
      },
      '/v1/integrations/composio/actions/{id}/decline': {
        parameters: [pathId('id')],
        post: operation(ref('ComposioAction'), 'DeclineComposioAction'),
      },
      '/v1/integrations/composio': {
        post: {
          ...operation(ref('IntegrationOperation'), 'ComposioRequest'),
          description:
            'Keyed application SDK discovery, current schemas, exact connected accounts, owner-authorized sign-in and Minion sharing. Bounded Calendar reads remain a convenience. Generic app reads and writes use the source/account journal under existing connector grants; outgoing messages and requested reviews use exact native approval. No remote shell/proxy dispatch.',
        },
      },
      '/v1/integrations/composio/{id}': {
        parameters: [pathId('id')],
        get: {
          ...operation(ref('IntegrationOperation')),
          description:
            'Only the initiating phone may retrieve this receipt. Authorization links are transient and never stored in SQLite.',
        },
      },
      '/v1/browser': {
        get: {
          ...operation(ref('BrowserStatus')),
          description:
            'Dedicated Camoufox profile, independent of the owner personal browser. Available only on a live runtime.',
        },
      },
      '/v1/browser/storage': { get: operation(ref('BrowserStorageInfo')) },
      '/v1/browser/storage/reviews': {
        post: operation(ref('BrowserStorageReview'), 'BrowserStorageReviewRequest'),
      },
      '/v1/browser/storage/clear': {
        post: {
          ...operation(ref('BrowserStorageReceipt'), 'BrowserStorageClearRequest'),
          description:
            'Exact reviewed cache/profile cleanup. Stops the affected browser first; replay returns the saved receipt without clearing new data.',
        },
      },
      '/v1/browser/storage/by-request/{requestKey}': {
        get: { ...operation(ref('BrowserStorageReceipt')), parameters: [pathId('requestKey')] },
      },
      '/v1/browser/start': {
        post: {
          ...operation(ref('BrowserStatus'), 'BrowserStartRequest'),
          description:
            'With browser-start-progress-v1, waitForReady:false returns the current startup state promptly. Poll GET /v1/browser until running or error; close the returned session to cancel. Repeated opens share one startup. Omitted/true retains the original wait-for-ready behavior.',
        },
      },
      '/v1/browser/control': {
        post: {
          ...operation(ref('BrowserStatus'), 'BrowserControlRequest'),
          description:
            'Owner takeover prevents queued agent actions. An already dispatched action may finish.',
        },
      },
      '/v1/browser/close': { post: operation(ref('BrowserStatus'), 'BrowserSessionRequest') },
      '/v1/browser/action': {
        post: {
          ...operation(ref('BrowserStatus'), 'BrowserActionRequest'),
          description: 'Owner input is transient. Mutations are never retried automatically.',
        },
      },
      '/v1/browser/frame': {
        get: {
          security: [{ device: [] }],
          parameters: [
            {
              name: 'sessionId',
              in: 'query',
              required: true,
              schema: { type: 'string', format: 'uuid' },
            },
          ],
          responses: {
            '200': {
              description: 'Transient viewport image; Cache-Control: no-store',
              content: { 'image/jpeg': { schema: { type: 'string', contentEncoding: 'binary' } } },
            },
          },
        },
      },
      '/v1/threads/{id}/rule-drafts': {
        get: {
          ...operation(ref('RuleDraftPage')),
          parameters: [
            pathId('id'),
            { name: 'before', in: 'query', schema: { type: 'string', format: 'uuid' } },
          ],
          description:
            'Owner inspection of canonical inactive proposals prepared in this conversation. Current rule state is returned; this route never activates or repeats preparation.',
        },
      },
      '/v1/directory-access': {
        get: {
          ...operation(ref('DirectoryCatalog')),
          description:
            'Owner-only current outside-access requests and revocable app-local standing grants. Input contents are not persisted. A pending shell command is transient and returned only here.',
        },
      },
      '/v1/directory-access/requests/{id}/decision': {
        parameters: [pathId('id')],
        post: {
          ...operation(ref('DirectoryRequest'), 'DirectoryDecisionRequest'),
          description:
            'Allow the exact waiting fenced call once, add standing access to the shown exact file or folder scope, or deny this attempt. A decision never executes a tool. Expiry, cancellation, changed paths and lost worker authority block dispatch.',
        },
      },
      '/v1/directory-access/grants/{id}/revoke': {
        parameters: [pathId('id')],
        post: {
          ...operation(ref('DirectoryCatalog'), 'DirectoryRevokeRequest'),
          description:
            'Remove a standing filesystem grant. A dispatched operation may already be settling; future calls recheck current grants.',
        },
      },
      '/v1/notification-route': {
        get: operation(ref('AttentionRoute')),
        put: {
          ...operation(ref('AttentionRoute'), 'AttentionRouteRequest'),
          description:
            'Enable or stop the authenticated device’s persistent notification connection independently. Paired devices may each receive an important source with separate delivery receipts. Repeating an identical setting is idempotent; changes require this device’s current revision. Enabling starts after existing notices and never disables another device.',
        },
      },
      '/v1/attention': {
        get: {
          ...operation(ref('AttentionPage')),
          parameters: [
            {
              name: 'after',
              in: 'query',
              required: true,
              schema: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
            },
            { name: 'sourceVersion', in: 'query', schema: { type: 'integer', enum: [2, 3] } },
          ],
          description:
            'Selected phone only. Durable content-free references. Clients advertising sourceVersion=2 can open watch review alerts; older clients receive notification_client_update rather than advancing past an unsupported source.',
        },
      },
      '/v1/attention/{seq}': {
        parameters: [
          {
            name: 'seq',
            in: 'path',
            required: true,
            schema: { type: 'integer', minimum: 1, maximum: 999999999999999 },
          },
        ],
        get: {
          ...operation(ref('AttentionItem')),
          parameters: [
            { name: 'sourceVersion', in: 'query', schema: { type: 'integer', enum: [2, 3] } },
          ],
          description:
            'Authenticated saved reference for native navigation. Watch references require sourceVersion=2. Opening performs no action, rebaseline or send approval.',
        },
      },
      '/v1/gmail': {
        get: {
          ...operation(ref('GmailCatalog')),
          description:
            'Local native CLI/account metadata only. Configuration is not proof of live scopes or API access. Drive identities are suggestions; Drive tokens are never imported.',
        },
      },
      '/v1/gmail/authorizations': {
        post: {
          ...operation(ref('GmailAuthorization'), 'StartGmailAuthRequest'),
          description:
            'Explicit initiating-device-bound Google authorization using the existing Gmail client. Native Google S256/state, exact account verification, five-minute bound, no model. Replaying the same key never starts another worker.',
        },
      },
      '/v1/gmail/authorizations/{id}': {
        parameters: [pathId('id')],
        get: {
          ...operation(ref('GmailAuthorization')),
          description:
            'Initiating-phone private view. Transient auth URL/callback prompt are never stored in events or receipt rows.',
        },
      },
      '/v1/gmail/authorizations/{id}/input': {
        parameters: [pathId('id')],
        post: operation(object({ accepted: { const: true } }), 'ProviderInputRequest'),
      },
      '/v1/gmail/authorizations/{id}/cancel': {
        parameters: [pathId('id')],
        post: {
          ...operation(ref('GmailAuthorization')),
          description:
            'Stops the bounded worker. Cancellation cannot undo credentials already installed or revoke a completed Google grant.',
        },
      },
      '/v1/gmail/drafts': {
        get: {
          ...operation(ref('GmailDraftPage')),
          parameters: ['agentId', 'before'].map((name) => ({
            name,
            in: 'query',
            schema: { type: 'string', format: 'uuid' },
          })),
        },
        post: {
          ...operation(ref('GmailDraftAccepted'), 'CreateGmailDraftRequest'),
          description:
            'Local structured owner proposal. Never contacts Google. Identity/thread provenance is derived from the saved thread.',
        },
      },
      '/v1/gmail/drafts/{id}': {
        parameters: [pathId('id')],
        get: {
          ...operation(ref('GmailDraft')),
          parameters: [{ name: 'revision', in: 'query', schema: { type: 'integer', minimum: 1 } }],
        },
        patch: {
          ...operation(ref('GmailDraftAccepted'), 'EditGmailDraftRequest'),
          description:
            'Save an immutable revision with optimistic concurrency and an exact keyed receipt. Saving never sends.',
        },
      },
      '/v1/gmail/drafts/{id}/dismiss': {
        parameters: [pathId('id')],
        post: operation(ref('GmailDraftAccepted'), 'GmailRevisionRequest'),
      },
      '/v1/gmail/drafts/{id}/actions': {
        parameters: [pathId('id')],
        get: {
          ...operation(ref('GmailActionPage')),
          parameters: [{ name: 'before', in: 'query', schema: { type: 'string', format: 'uuid' } }],
        },
      },
      '/v1/gmail/drafts/{id}/reviews': {
        parameters: [pathId('id')],
        post: {
          ...operation(ref('GmailReview'), 'GmailRevisionRequest'),
          description:
            'Freeze exact account credential revision, recipients, saved content and attachment bytes for five minutes on the initiating phone. Exact owner approval covers the reviewed recipients, including To, CC and BCC. No provider call.',
        },
      },
      '/v1/gmail/reviews/{id}': { parameters: [pathId('id')], get: operation(ref('GmailReview')) },
      '/v1/gmail/reviews/{id}/approve': {
        parameters: [pathId('id')],
        post: {
          ...operation(ref('GmailAction'), 'GmailActionRequest'),
          description:
            'Explicit exact-message approval. Atomically claim one action per immutable draft revision, then run a bounded native Gmail worker. Lost responses never start another send. Preparation is separate from Minion execution authority.',
        },
      },
      '/v1/gmail/actions/{id}': { parameters: [pathId('id')], get: operation(ref('GmailAction')) },
      '/v1/gmail/actions/{id}/cancel': {
        parameters: [pathId('id')],
        post: {
          ...operation(ref('GmailAction')),
          description:
            'Stop the actual worker. Dispatch that may have reached Google remains uncertain and cannot be resent automatically.',
        },
      },
      '/v1/gmail/actions/{id}/checks': {
        parameters: [pathId('id')],
        post: {
          ...operation(ref('GmailCheck'), 'GmailActionRequest'),
          description:
            'Explicit bounded GET-only verification using the saved provider receipt, or operation metadata in a bounded submission window after a lost reply. Exact approved account/recipients/subject/MIME content are required; Gmail-assigned Date and RFC Message-ID are retained separately. Missing, changed or ambiguous matches never authorize another send.',
        },
      },
      '/v1/gmail/checks/{id}': { parameters: [pathId('id')], get: operation(ref('GmailCheck')) },
      '/v1/gmail/checks/{id}/cancel': {
        parameters: [pathId('id')],
        post: operation(ref('GmailCheck')),
      },
      '/v1/connections': {
        get: operation(ref('ConnectionCatalog')),
        post: {
          ...operation(
            object({
              connections: array('Connection'),
              revision: { type: 'integer' },
              acceptedRevision: { type: 'integer' },
              replayed: { type: 'boolean' },
            }),
            'ImportConnectionsRequest',
          ),
          description:
            'Explicit reviewed app-local configuration import/replacement. Parsed configurations stay inactive; saving never starts a process, connects or grants a tool. No global/project MCP config is imported.',
        },
      },
      '/v1/connections/validate': {
        post: {
          ...operation(ref('ImportConnectionsRequest'), 'ImportConnectionsRequest'),
          description:
            'Validate and normalize an explicit proposal without saving, connecting, executing or granting. Credential fields accept environment references only.',
        },
      },
      '/v1/connections/{id}': {
        parameters: [pathId('id')],
        get: operation(ref('Connection')),
        patch: operation(
          object({
            connections: array('Connection'),
            revision: { type: 'integer' },
            acceptedRevision: { type: 'integer' },
            replayed: { type: 'boolean' },
          }),
          'ChangeConnectionRequest',
        ),
      },
      '/v1/connections/{id}/actions': {
        parameters: [pathId('id')],
        post: operation(
          object({
            connections: array('Connection'),
            revision: { type: 'integer' },
            acceptedRevision: { type: 'integer' },
            replayed: { type: 'boolean' },
          }),
          'ConnectionActionRequest',
        ),
      },
      '/v1/connections/{id}/access': {
        parameters: [pathId('id')],
        put: {
          ...operation(
            object({
              connections: array('Connection'),
              revision: { type: 'integer' },
              acceptedRevision: { type: 'integer' },
              replayed: { type: 'boolean' },
            }),
            'ApproveConnectionRequest',
          ),
          description:
            'Review exact discovered native tool declarations/exposure and concrete resource URIs for the owner Companion interactive coding purpose only. Minion/background scopes and arbitrary template reads are rejected. New/changed declarations require renewed review.',
        },
      },
      '/v1/connections/{id}/operations': {
        parameters: [pathId('id')],
        post: {
          ...operation(ref('ConnectionOperation'), 'StartConnectionOperationRequest'),
          description:
            'Explicit bounded native discovery/login/logout control worker. No model or chat history. Repeating the device-bound key returns the same operation without restarting it. Auth changes suspend standing access pending a fresh review.',
        },
      },
      '/v1/connection-operations/{id}': {
        parameters: [pathId('id')],
        get: {
          ...operation(ref('ConnectionOperation')),
          description:
            'Initiating-device protected control only. Catalog/detail omit transient sign-in URLs, codes and prompt inputs.',
        },
      },
      '/v1/connection-operations/{id}/input': {
        parameters: [pathId('id')],
        post: operation(object({ accepted: { const: true } }), 'ProviderInputRequest'),
      },
      '/v1/connection-operations/{id}/cancel': {
        parameters: [pathId('id')],
        post: operation(ref('ConnectionOperation')),
      },
      '/v1/providers': {
        get: {
          ...operation(ref('ProviderCatalog')),
          description:
            'Installation provider/auth-method metadata from the actual Pi runtime. Presence is not a network/auth validity test. No credentials, config values, endpoints or raw SDK error strings are returned.',
        },
      },
      '/v1/provider-tests': {
        post: {
          ...operation(ref('ProviderTest'), 'ProviderTestRequest'),
          description:
            'One reviewed physical-model diagnostic: fixed text, no chat/tools, 16 output tokens, 30 seconds, zero retries. A stable request key returns its original receipt without repeating inference. Unknown outcomes remain uncertain. Provider charges may apply.',
        },
      },
      '/v1/provider-tests/{id}': {
        parameters: [pathId('id')],
        get: operation(ref('ProviderTest')),
      },
      '/v1/provider-tests/{id}/cancel': {
        parameters: [pathId('id')],
        post: {
          ...operation(ref('ProviderTest')),
          description:
            'Stop the bounded diagnostic worker. Outcome remains uncertain because an accepted provider request may already have consumed allowance. Cancellation never sends another model request.',
        },
      },
      '/v1/providers/refresh': {
        post: {
          ...operation(object({ refreshed: { const: true } }), 'ProviderRefreshRequest'),
          description:
            'Reload this provider configuration and credential availability without a model request or model-catalog network fetch. Does not verify a provider account by sending inference.',
        },
      },
      '/v1/provider-setups': {
        post: {
          ...operation(ref('ProviderAttempt'), 'StartProviderAuthRequest'),
          description:
            'Reviewed installation-level native Pi login/logout in one bounded no-model/no-MCP worker. Stable device-bound request key never restarts an admitted setup; another key is required after a terminal attempt. Auth URLs/device codes appear only on this initiating device’s protected control responses and are not persisted as ordinary events/history.',
        },
      },
      '/v1/provider-setups/{id}': {
        parameters: [pathId('id')],
        get: operation(ref('ProviderAttempt')),
      },
      '/v1/provider-setups/{id}/input': {
        parameters: [pathId('id')],
        post: {
          ...operation(object({ accepted: { const: true } }), 'ProviderInputRequest'),
          description:
            'Deliver one current native prompt input through private worker IPC. No persistence or automatic resend. Manual callbacks require the complete matching origin/path/state URL and advertised S256 PKCE. Command expressions are rejected. Repeated/old prompt IDs conflict.',
        },
      },
      '/v1/provider-setups/{id}/cancel': {
        parameters: [pathId('id')],
        post: {
          ...operation(ref('ProviderAttempt')),
          description:
            'Idempotent initiating-device cancellation; terminate the worker. Cannot undo a credential exchange already completed. A server restart marks unfinished attempts uncertain and never restarts them.',
        },
      },
      '/v1/peer-conversations/{id}': {
        parameters: [pathId('id')],
        get: {
          ...operation(ref('PeerConversation')),
          description:
            'Owner inspection of the persisted bounded peer request/reply graph and saved source-return delivery. This is not an executor read grant.',
        },
      },
      '/v1/peer-links': {
        get: {
          ...operation(ref('PeerLinkPage')),
          description:
            'Owner policy records only. Saving permission never dispatches a message. Runtime sends use current approved sources and a separate reply direction.',
          parameters: [
            { name: 'agentId', in: 'query', schema: { type: 'string', format: 'uuid' } },
            { name: 'before', in: 'query', schema: { type: 'string', maxLength: 512 } },
          ],
        },
        post: operation(ref('PeerLinkAccepted'), 'CreatePeerLinkRequest', 201, false, true),
      },
      '/v1/peer-links/{id}': {
        parameters: [pathId('id')],
        get: operation(ref('PeerLink')),
        patch: operation(ref('PeerLinkAccepted'), 'ChangePeerLinkRequest'),
        delete: operation(ref('PeerLinkAccepted'), 'RevokePeerLinkRequest'),
      },
      '/v1/search': {
        get: {
          ...operation(ref('SearchPage')),
          description:
            'Owner-authorized saved messages, thread title/brief or latest registered filenames. agentId narrows the owner view; runtime search is independently fixed to the actual executor. Literal Unicode case-insensitive matching; no model/context mutation.',
          parameters: [
            {
              name: 'query',
              in: 'query',
              required: true,
              schema: { type: 'string', minLength: 1, maxLength: SEARCH_LIMITS.queryCharacters },
            },
            {
              name: 'type',
              in: 'query',
              required: true,
              schema: { enum: ['messages', 'threads', 'files'] },
            },
            { name: 'agentId', in: 'query', schema: { type: 'string', format: 'uuid' } },
            {
              name: 'before',
              in: 'query',
              schema: { type: 'string', maxLength: SEARCH_LIMITS.cursorCharacters },
            },
          ],
        },
      },
      '/v1/threads/{id}/voice': {
        parameters: [pathId('id')],
        get: {
          ...operation(ref('VoiceMessagePage')),
          parameters: [{ name: 'before', in: 'query', schema: { type: 'string', format: 'uuid' } }],
        },
        post: {
          ...operation(
            object({ job: ref('VoiceJob'), created: { type: 'boolean' } }),
            undefined,
            202,
            false,
            true,
          ),
          description:
            'Private canonical PCM WAV upload. X-Furby-Voice is base64url VoiceUploadRequest JSON. mode=message records released owner input and admits its transcript once in this exact conversation, retaining playable audio. Omitted/review mode preserves explicit transcript review.',
          parameters: [
            {
              name: 'X-Furby-Voice',
              in: 'header',
              required: true,
              schema: { type: 'string', maxLength: 512 },
            },
          ],
          requestBody: {
            required: true,
            content: { 'audio/wav': { schema: { type: 'string', format: 'binary' } } },
          },
        },
      },
      '/v1/voice/{id}': { parameters: [pathId('id')], get: operation(ref('VoiceJob')) },
      '/v1/voice/{id}/audio': {
        parameters: [pathId('id')],
        get: {
          responses: {
            '200': {
              description: 'Owner-authenticated retained canonical PCM WAV',
              content: { 'audio/wav': { schema: { type: 'string', format: 'binary' } } },
            },
          },
        },
      },
      '/v1/threads/{id}/voice/cancel-upload': {
        parameters: [pathId('id')],
        post: {
          ...operation(
            object({
              cancelled: { const: true },
              jobId: { type: ['string', 'null'], format: 'uuid' },
            }),
            'VoiceUploadRequest',
          ),
          description:
            'Persist cancellation by upload key even when acceptance is unknown. A late upload cannot recreate the discarded recording; accepted conversation messages are retained.',
        },
      },
      ...Object.fromEntries(
        ['retry', 'cancel'].map((action) => [
          '/v1/voice/{id}/' + action,
          { parameters: [pathId('id')], post: operation(ref('VoiceJob'), 'VoiceActionRequest') },
        ]),
      ),
      '/v1/threads/{id}/attachments': {
        parameters: [pathId('id')],
        get: {
          ...operation(
            object({
              attachments: array('Attachment'),
              nextBefore: { type: ['string', 'null'], format: 'uuid' },
            }),
          ),
          parameters: [{ name: 'before', in: 'query', schema: { type: 'string', format: 'uuid' } }],
        },
      },
      '/v1/threads/{id}/attachments/{versionId}': {
        parameters: [pathId('id'), pathId('versionId')],
        delete: {
          ...operation(
            object({ revoked: { const: true }, revision: { type: 'integer', minimum: 1 } }),
            'RevokeAttachmentRequest',
          ),
          description:
            'Remove this conversation reference at its reviewed revision. Owning-identity Files access and historical messages are retained.',
        },
      },
      '/v1/artifacts': {
        get: {
          ...operation(ref('ArtifactPage')),
          parameters: ['agentId', 'category', 'query', 'before'].map((name) => ({
            name,
            in: 'query',
            schema: { type: 'string' },
          })),
        },
      },
      '/v1/artifacts/{id}': { parameters: [pathId('id')], get: operation(ref('Artifact')) },
      '/v1/artifacts/{id}/versions': {
        parameters: [pathId('id')],
        get: operation(object({ versions: array('ArtifactVersion') })),
      },
      '/v1/artifact-versions/{id}': {
        parameters: [pathId('id')],
        get: operation(ref('ArtifactVersion')),
      },
      '/v1/artifact-versions/{id}/text': {
        parameters: [pathId('id')],
        get: {
          ...operation(ref('ArtifactText')),
          parameters: [{ name: 'offset', in: 'query', schema: { type: 'integer', minimum: 0 } }],
        },
      },
      ...Object.fromEntries(
        ['content', 'thumbnail'].map((variant) => [
          '/v1/artifact-versions/{id}/' + variant,
          {
            parameters: [pathId('id')],
            get: {
              security: [{ device: [] }],
              description:
                'Bounded protected download. Reauthenticates while sending; no token-bearing URLs. Original content is always an attachment; thumbnails are normalized PNG.',
              responses: {
                '200': {
                  description: 'Authorized bytes',
                  content: {
                    [variant === 'thumbnail' ? 'image/png' : 'application/octet-stream']: {
                      schema: { type: 'string', format: 'binary' },
                    },
                  },
                },
                '401': { description: 'Device revoked' },
                '404': { description: 'Version bytes unavailable or changed' },
              },
            },
          },
        ]),
      ),
      '/v1/threads/{id}/artifacts': {
        parameters: [pathId('id')],
        post: {
          ...operation(ref('ArtifactAccepted'), undefined, 201, false, true),
          description:
            'Upload raw bytes for this thread identity. X-Furby-Artifact is base64url UTF-8 ArtifactUploadRequest JSON, bounded to 2048 header characters. Upload does not admit a message or start a model. Same key/content returns the original immutable version; another payload conflicts.',
          parameters: [
            {
              name: 'X-Furby-Artifact',
              in: 'header',
              required: true,
              schema: { type: 'string', maxLength: 2048 },
            },
          ],
          requestBody: {
            required: true,
            content: { '*/*': { schema: { type: 'string', format: 'binary' } } },
          },
        },
      },
      '/health': {
        get: operation(
          object({
            status: { const: 'ok' },
            protocol: { const: APP_PROTOCOL },
            telegram: { type: 'boolean' },
          }),
          undefined,
          200,
          true,
        ),
      },
      '/v1/service': {
        get: {
          ...operation(ref('ServiceStatus')),
          parameters: [
            {
              in: 'query',
              name: 'readerGeneration',
              schema: { type: 'integer', enum: SERVICE_READER_GENERATIONS },
            },
          ],
        },
      },
      '/v1/channels/telegram': { get: operation(ref('TelegramChannelStatus')) },
      '/v1/channels/telegram/inputs': {
        get: {
          ...operation(ref('TelegramInputPage')),
          parameters: [
            {
              in: 'query',
              name: 'before',
              schema: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
            },
          ],
        },
      },
      '/v1/channels/telegram/deliveries': {
        get: {
          ...operation(ref('TelegramDeliveryPage')),
          parameters: [
            {
              in: 'query',
              name: 'before',
              schema: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
            },
            { in: 'query', name: 'controlVersion', schema: { type: 'integer', const: 1 } },
          ],
        },
      },
      '/v1/channels/telegram/delivery-reviews': {
        post: operation(ref('TelegramControlReview'), 'CreateTelegramControlReview'),
      },
      '/v1/channels/telegram/delivery-controls': {
        post: operation(ref('TelegramControlAccepted'), 'CreateTelegramControl', 200, false, true),
      },
      '/v1/channels/telegram/control-requests/{requestKey}': {
        get: { ...operation(ref('TelegramControlReceipt')), parameters: [pathId('requestKey')] },
      },
      '/v1/service/doctor': { get: operation(ref('ServiceDoctor')) },
      '/v1/service/restart-reviews': {
        post: operation(ref('RestartReview'), 'CreateRestartReview'),
      },
      '/v1/service/restarts': {
        post: operation(ref('ServiceRestartAccepted'), 'CreateServiceRestart', 202, false, true),
      },
      '/v1/service/restarts/{id}': {
        parameters: [pathId('id')],
        get: operation(ref('ServiceCommand')),
      },
      '/v1/service/restart-requests/{id}': {
        parameters: [pathId('id')],
        get: operation(ref('ServiceCommand')),
      },
      '/v1/runtime': { get: operation(ref('RuntimeStatus')) },
      '/v1/pairing': {
        post: {
          ...operation(ref('Pairing'), 'PairingRequest', 201, true),
          description:
            'Requires an owner-opened five-minute enrollment window. Closed enrollment returns pairing_closed. Pending access authorizes only its own status, never owner actions.',
        },
      },
      '/v1/pairing-window': {
        get: operation(ref('PairingWindow')),
        post: operation(ref('PairingWindow'), 'OpenPairingWindow'),
        delete: operation(ref('PairingWindow'), 'ClosePairingWindow'),
      },
      '/v1/devices/{id}/approve': {
        parameters: [pathId('id')],
        post: operation(ref('DeviceDetail'), 'ApprovePairing'),
      },
      '/v1/pairing/{id}': { parameters: [pathId('id')], get: operation(ref('PairingState')) },
      '/v1/capabilities': {
        get: operation(
          object(
            {
              protocol: { const: APP_PROTOCOL },
              installationId: { type: 'string', format: 'uuid' },
              features: { type: 'array', items: { type: 'string' } },
              limits: { type: 'object' },
              executionMode: {
                enum: ['live', 'fixture'],
                description:
                  'Absent on earlier live v1 servers. Fixture mode requires a debug client and never executes a model or live service.',
              },
              publicOrigin: {
                type: ['string', 'null'],
                format: 'uri',
                description:
                  'Optional operator-configured HTTPS origin for this installation. Never inferred from request headers.',
              },
            },
            ['publicOrigin', 'executionMode'],
          ),
        ),
      },
      '/v1/session/refresh': {
        post: {
          ...operation(
            object({
              deviceId: { type: 'string', format: 'uuid' },
              expiresAt: { type: 'integer' },
              installationId: { type: 'string', format: 'uuid' },
            }),
          ),
          description:
            'Renew an unexpired active device for 30 days using its existing protected bearer. Expired or revoked devices must pair again.',
        },
      },
      '/v1/snapshot': { get: operation(ref('Snapshot')) },
      '/v1/companion-setup': {
        get: operation(ref('CompanionSetup')),
        put: operation(ref('CompanionSetup'), 'CompleteCompanionSetupRequest', 200, false, true),
      },
      '/v1/minion-deletion-reviews': {
        post: operation(
          ref('MinionDeletionReview'),
          'MinionDeletionReviewRequest',
          200,
          false,
          true,
        ),
      },
      '/v1/minion-deletions': {
        post: operation(ref('MinionDeletionReceipt'), 'MinionDeletionRequest', 200, false, true),
      },
      '/v1/minion-deletions/{requestKey}': {
        parameters: [pathId('requestKey')],
        get: operation(ref('MinionDeletionReceipt')),
      },
      '/v1/agents': {
        get: operation(object({ agents: array('Agent') })),
        post: operation(ref('Agent'), 'CreateAgent', 201),
      },
      '/v1/agents/{id}': {
        parameters: [pathId('id')],
        get: operation(ref('Agent')),
        patch: operation(ref('Agent'), 'UpdateAgent'),
      },
      '/v1/agents/{id}/lifecycle': {
        parameters: [pathId('id')],
        get: operation(ref('AgentLifecycle')),
      },
      '/v1/agents/{id}/stop': {
        parameters: [pathId('id')],
        post: {
          ...operation(ref('StoppedAgent'), 'StopAgentRequest'),
          description:
            'Revision-checked stop of work active at acceptance. includeQueued explicitly cancels queued work too; identity status is unchanged. Terminal states wait for native workers and effect receipts to settle.',
        },
      },
      '/v1/agents/{id}/appearance-images': {
        parameters: [pathId('id')],
        post: {
          ...operation(ref('AppearanceImage'), undefined, 201),
          description:
            'Upload a PNG, JPEG or single-frame WebP. Crop uses normalized horizontal/vertical position and 1–4 zoom after orientation/normalization. Metadata is stripped. Upload does not apply the image.',
          parameters: [
            {
              name: 'requestKey',
              in: 'query',
              required: true,
              schema: { type: 'string', format: 'uuid' },
            },
            ...['horizontal', 'vertical', 'zoom'].map((name) => ({
              name,
              in: 'query',
              schema: { type: 'number' },
            })),
          ],
          requestBody: {
            required: true,
            content: Object.fromEntries(
              ['image/png', 'image/jpeg', 'image/webp'].map((type) => [
                type,
                { schema: { type: 'string', format: 'binary' } },
              ]),
            ),
          },
        },
      },
      '/v1/appearance-images/{id}/{variant}': {
        parameters: [
          pathId('id'),
          { name: 'variant', in: 'path', required: true, schema: { enum: ['avatar', 'original'] } },
        ],
        get: {
          security: [{ device: [] }],
          responses: {
            '200': {
              description:
                'Authorized metadata-free PNG. Original is the orientation-corrected normalized source, never an unvalidated raw upload.',
              content: { 'image/png': { schema: { type: 'string', format: 'binary' } } },
            },
            '401': { description: 'Device is no longer authorized' },
            '404': { description: 'Image is unavailable' },
          },
        },
      },
      '/v1/appearance-images/{id}': {
        parameters: [pathId('id')],
        get: operation(ref('AppearanceImage')),
      },
      '/v1/agents/{id}/memory': {
        parameters: [pathId('id')],
        get: {
          ...operation(ref('LearningPage')),
          parameters: [
            { name: 'q', in: 'query', schema: { type: 'string', maxLength: 500 } },
            {
              name: 'kind',
              in: 'query',
              schema: { enum: ['all', 'fact', 'preference', 'procedure'] },
            },
            { name: 'originId', in: 'query', schema: { type: 'string', format: 'uuid' } },
            { name: 'before', in: 'query', schema: { type: 'string', maxLength: 512 } },
          ],
        },
        post: operation(
          object({
            memory: ref('Learning'),
            created: { type: 'boolean' },
            acceptedRevision: { type: 'integer', minimum: 1 },
          }),
          'MemoryRequest',
          201,
          false,
          true,
        ),
      },
      '/v1/learning/{id}': {
        parameters: [pathId('id')],
        get: operation(ref('Learning')),
        patch: operation(
          object({
            memory: ref('Learning'),
            created: { type: 'boolean' },
            acceptedRevision: { type: 'integer', minimum: 1 },
          }),
          'ChangeLearning',
        ),
        delete: operation(
          object({
            memory: ref('Learning'),
            created: { type: 'boolean' },
            acceptedRevision: { type: 'integer', minimum: 1 },
          }),
          'DeleteLearning',
        ),
      },
      '/v1/learning/{id}/versions': {
        parameters: [pathId('id')],
        get: {
          ...operation(object({ versions: { type: 'array', items: { type: 'object' } } })),
          description:
            'Owner-only learning audit. Deletion clears content from all learning revisions; historical conversations/files are retained.',
        },
      },
      '/v1/models': { get: operation(object({ models: { type: 'array', items: ref('Model') } })) },
      '/v1/agents/{id}/model-policy': {
        parameters: [pathId('id')],
        get: operation(ref('ModelPolicy')),
        put: {
          ...operation(ref('ModelPolicyAccepted'), 'ChangeModelPolicy'),
          description:
            'Owner-reviewed revisioned automatic model/thinking allowlist and per-task-run output/call/context/time/tool bounds. Active runs retain their snapshot; queued automatic work rechecks authority before starting. No monetary cap or tool/memory grant is implied.',
        },
      },
      '/v1/agents/{id}/model-default': {
        parameters: [pathId('id')],
        put: {
          ...operation(ref('ModelDefaultAccepted'), 'ChangeModelDefault'),
          description:
            'Owner revision-checked default model and supported thinking choice, with a stable request receipt. Future admissions use the new default; existing run configurations remain unchanged.',
        },
      },
      '/v1/devices': {
        get: {
          ...operation(ref('DevicePage')),
          parameters: [{ name: 'before', in: 'query', schema: { type: 'string', format: 'uuid' } }],
          description:
            'Installation-wide owner credentials, newest first, 50 per page. Status reflects expiry at read time. Last server contact records a fresh authenticated HTTP request at most once a minute and is null until observed. Server-side stream/download authorization checks do not count; it is not human activity or current reachability.',
        },
      },
      '/v1/tasks': {
        get: {
          ...operation(
            object({
              tasks: array('Task'),
              nextBefore: { type: ['string', 'null'], format: 'uuid' },
            }),
          ),
          parameters: [{ name: 'before', in: 'query', schema: { type: 'string', format: 'uuid' } }],
        },
        post: operation(
          object({ task: ref('Task'), created: { type: 'boolean' } }),
          'CreateTask',
          202,
          false,
          true,
        ),
      },
      '/v1/schedules': {
        get: {
          ...operation(ref('SchedulePage')),
          parameters: ['agentId', 'before'].map((name) => ({
            name,
            in: 'query',
            schema: { type: 'string', format: 'uuid' },
          })),
        },
        post: {
          ...operation(ref('ScheduleAccepted'), 'CreateSchedule', 201),
          description:
            'Save an inactive owner draft. Saving creates no task, model request or occurrence.',
        },
      },
      '/v1/schedules/resolve-time': {
        post: {
          ...operation(
            object({
              at: { type: ['string', 'null'], format: 'date-time' },
              ambiguous: { type: 'boolean' },
            }),
            'ScheduleLocalTimeRequest',
          ),
          description:
            'Resolve a named-zone local date/time. Gaps return null; folds return the first instant and an ambiguity flag.',
        },
      },
      '/v1/schedules/{id}': {
        parameters: [pathId('id')],
        get: operation(ref('Schedule')),
        patch: {
          ...operation(ref('ScheduleAccepted'), 'EditSchedule'),
          description:
            'Revisioned edit saves an inactive new definition, cancels unstarted occurrences and clears continuation. Already running work is retained. Review/activate is separate.',
        },
      },
      '/v1/schedules/{id}/occurrences': {
        parameters: [pathId('id')],
        get: {
          ...operation(ref('ScheduleHistory')),
          parameters: [{ name: 'before', in: 'query', schema: { type: 'string', format: 'uuid' } }],
          description:
            'Twenty saved occurrences per page, with source execution and result-return status reported separately.',
        },
      },
      '/v1/schedules/{id}/reviews': {
        parameters: [pathId('id')],
        post: {
          ...operation(ref('ScheduleReview'), 'ScheduleRevisionRequest'),
          description:
            'Frozen five-minute owner/device/revision-bound review of timing, catch-up, continued context, model limits and effective permissions. Creating a review does not activate work.',
        },
      },
      '/v1/schedule-reviews/{id}': {
        parameters: [pathId('id')],
        get: {
          ...operation(ref('ScheduleReview')),
          description:
            'Recover the initiating device’s original review and expiry; recovery never renews or activates it.',
        },
      },
      '/v1/schedules/{id}/activate': {
        parameters: [pathId('id')],
        post: {
          ...operation(ref('ScheduleAccepted'), 'ActivateSchedule'),
          description:
            'Explicitly activate/resume the exact current review after fresh model and permission checks. Changed-authority queued work is replaced only as shown in the review. No immediate run is implied.',
        },
      },
      '/v1/schedules/{id}/pause': {
        parameters: [pathId('id')],
        post: {
          ...operation(ref('ScheduleAccepted'), 'ScheduleRevisionRequest'),
          description:
            'Hold future automatic starts, including queued occurrences. Does not stop running work.',
        },
      },
      '/v1/schedules/{id}/stop': {
        parameters: [pathId('id')],
        post: {
          ...operation(ref('ScheduleAccepted'), 'ScheduleRevisionRequest'),
          description:
            'Stop current/queued work belonging to this schedule; future recurrence is separate. Already completed effects and result receipts are retained.',
        },
      },
      '/v1/schedules/{id}/archive': {
        parameters: [pathId('id')],
        post: {
          ...operation(ref('ScheduleAccepted'), 'ScheduleRevisionRequest'),
          description:
            'Archive after current work has stopped; retain all definitions, occurrences and result evidence.',
        },
      },
      '/v1/schedules/{id}/run-now': {
        parameters: [pathId('id')],
        post: {
          ...operation(ref('ScheduleRunAccepted'), 'ScheduleRevisionRequest', 202),
          description:
            'One explicitly requested occurrence of the currently approved definition, independently keyed from recurrence. Permitted while future work is paused, within current authority and no-overlap limits. Never advances the automatic cursor.',
        },
      },
      '/v1/tasks/{id}': { parameters: [pathId('id')], get: operation(ref('Task')) },
      '/v1/tasks/{id}/model-selection': {
        parameters: [pathId('id')],
        get: operation(ref('TaskModelSelection')),
        put: {
          ...operation(ref('TaskModelAccepted'), 'ChangeTaskModel'),
          description:
            'Owner-only revisioned choice for future admissions in an ordinary work thread. pin preserves an underlying automatic route; resume clears pins and revalidates that route against the current executor policy; default clears pins and the route. No run/message is admitted, and existing accepted configuration/history remain unchanged. Peer work uses separate controls.',
        },
      },
      '/v1/tasks/{id}/stop': { parameters: [pathId('id')], post: operation(ref('Task')) },
      '/v1/tasks/{id}/coordination': {
        parameters: [pathId('id')],
        get: {
          ...operation(
            object({
              messages: array('Coordination'),
              nextBefore: { type: ['string', 'null'], format: 'uuid' },
            }),
          ),
          parameters: [{ name: 'before', in: 'query', schema: { type: 'string', format: 'uuid' } }],
        },
      },
      '/v1/workspace-access': {
        get: {
          ...operation(object({ grants: array('Access') })),
          parameters: [
            { name: 'agentId', in: 'query', schema: { type: 'string', format: 'uuid' } },
          ],
        },
        post: operation(
          object({ grant: ref('Access'), created: { type: 'boolean' } }),
          'CreateAccess',
          201,
          false,
          true,
        ),
      },
      '/v1/workspace-access/{id}': {
        parameters: [pathId('id')],
        patch: operation(ref('Access'), 'UpdateAccess'),
        delete: operation(ref('Access'), 'RevokeAccess'),
      },
      '/v1/runs/{id}/file-effects': {
        parameters: [pathId('id')],
        get: operation(object({ effects: array('FileEffect') })),
      },
      '/v1/file-effects/{id}': { parameters: [pathId('id')], get: operation(ref('FileEffect')) },
      '/v1/file-effects/{id}/reconcile': {
        parameters: [pathId('id')],
        post: {
          ...operation(ref('FileEffect')),
          description:
            'Owner-only read of saved file state after an uncertain write. Matching content reconciles the receipt; this never repeats the write.',
        },
      },
      '/v1/devices/{id}': {
        parameters: [pathId('id')],
        get: operation(ref('DeviceDetail')),
        delete: {
          ...operation(object({ revoked: { const: true } })),
          description:
            'Revoke this exact immutable device credential, including pending or expired access. Repeated revocation succeeds without another transition; a new pairing has a different ID. Revoking the calling phone ends its access. History and execution are retained. Unknown IDs return 404.',
        },
      },
      '/v1/threads/{id}/messages': {
        parameters: [pathId('id')],
        get: {
          ...operation(ref('MessagePage')),
          parameters: [
            {
              name: 'before',
              in: 'query',
              description: 'Exclusive message ID from nextBefore; bound to this thread.',
              schema: { type: 'string', format: 'uuid' },
            },
            {
              name: 'around',
              in: 'query',
              description:
                'Include this canonical source message as the last item of a bounded history page. Mutually exclusive with before; bound to this thread.',
              schema: { type: 'string', format: 'uuid' },
            },
          ],
        },
        post: {
          ...operation(ref('Admission'), 'MessageRequest', 202, false, true),
          description:
            'Same key and content returns existing acceptance with HTTP 200. Changed payload conflicts.',
        },
      },
      '/v1/runs/{id}': { parameters: [pathId('id')], get: operation(ref('Run')) },
      '/v1/runs/{id}/retry': {
        parameters: [pathId('id')],
        post: {
          ...operation(ref('RunRetryAccepted'), 'RunRetryRequest', 202, false, true),
          description:
            'Paired owner only. Explicit retry of an eligible failed/interrupted owner-main request using the immutable saved input and current exact attachment versions. Prospective complete no-effect proof is required; historical, unknown, confirmed or uncertain effects cannot be retried. One original admits at most one retry child across device/request keys. Existing acceptance returns HTTP 200. Rendering and receipt reads never retry work.',
        },
      },
      '/v1/runs/{id}/retries/{requestKey}': {
        parameters: [pathId('id'), pathId('requestKey')],
        get: {
          ...operation(ref('RunRetryAccepted')),
          description:
            'Read only the accepted retry receipt for this original run and exact key. HTTP 404 means no accepted retry is recorded; this GET never admits or repeats work.',
        },
      },
      '/v1/runs/{id}/stop': {
        parameters: [pathId('id')],
        post: {
          ...operation(ref('Run')),
          description:
            'Idempotent stop by stable run ID. Cancellation never claims to undo completed effects.',
        },
      },
      '/v1/runs/{id}/steer': {
        parameters: [pathId('id')],
        post: {
          ...operation(ref('Control'), 'SteerRequest', 202),
          description:
            'Durable request-key receipt. Duplicate guidance is never re-enqueued. Interrupted delivery is not replayed automatically.',
        },
      },
      '/v1/events': {
        get: {
          security: [{ device: [] }],
          parameters: [
            { name: 'after', in: 'query', schema: { type: 'integer', minimum: 0 } },
            { name: 'Last-Event-ID', in: 'header', schema: { type: 'integer', minimum: 0 } },
          ],
          responses: {
            '200': {
              description:
                'Ordered SSE. Each data line is an Event; ignore unknown types. Snapshot cursor closes the subscribe race. Reauthorize active streams.',
              headers: {
                'X-Furby-Replay-Through': {
                  description:
                    'Optional initial stream watermark. Apply all events normally; decorative live transitions may use only sequences above this boundary. Older servers omit it.',
                  schema: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
                },
              },
              content: { 'text/event-stream': { schema: { type: 'string' } } },
            },
            '409': {
              description:
                'Cursor expired or ahead; fetch snapshot and resubscribe, never resubmit work.',
              content: json(ref('Error')),
            },
          },
        },
      },
      '/v1/agents/{agentId}/environment': {
        parameters: [pathId('agentId')],
        get: {
          ...operation(ref('EnvironmentCatalog')),
          description:
            'Masked per-identity service-key metadata and protected setup requests. No value read API. Saving a key does not grant tools or service access.',
        },
      },
      '/v1/agents/{agentId}/environment/{id}': {
        parameters: [pathId('agentId'), pathId('id')],
        put: {
          ...operation(ref('EnvironmentReceipt'), 'WriteEnvironment'),
          description:
            'Protected literal key entry. The Companion always holds the central record; a Minion entry also shares it with that Minion. Expected revision zero creates; replacement requires the current revision and same variable name. Device-bound keyed receipt never returns the secret.',
        },
      },
      '/v1/agents/{agentId}/environment/{id}/remove': {
        parameters: [pathId('agentId'), pathId('id')],
        post: {
          ...operation(ref('EnvironmentReceipt'), 'RemoveEnvironment'),
          description:
            'Reviewed exact-revision removal; erases the encrypted current value and blocks future use. Retained backups may still contain older encrypted values.',
        },
      },
      '/v1/agents/{agentId}/environment/{id}/share': {
        parameters: [pathId('agentId'), pathId('id')],
        post: {
          ...operation(ref('EnvironmentReceipt'), 'ShareEnvironment'),
          description:
            'Share a current main-Companion key downward with one child Minion. No secret is copied and no new tool is enabled.',
        },
      },
      '/v1/agents/{agentId}/environment/{id}/unshare': {
        parameters: [pathId('agentId'), pathId('id')],
        post: {
          ...operation(ref('EnvironmentReceipt'), 'ShareEnvironment'),
          description:
            'Withdraw child use while retaining the Companion key. An already dispatched external operation may settle.',
        },
      },
      '/v1/agents/{agentId}/environment/{id}/dismiss': {
        parameters: [pathId('agentId'), pathId('id')],
        post: {
          ...operation(ref('EnvironmentSetup')),
          description:
            'Dismiss only this protected setup request, without saving a key or changing tool authority. Requires an empty JSON object.',
        },
      },
      '/v1/environment-receipts/{id}': {
        parameters: [pathId('id')],
        get: {
          ...operation(ref('EnvironmentReceipt')),
          description:
            'Recover an accepted key change from its initiating phone without retaining or resubmitting the secret.',
        },
      },
      '/v1/environment-receipts/{id}/abandon': {
        parameters: [pathId('id')],
        post: {
          ...operation(ref('AbandonEnvironment')),
          description:
            'Return an existing device-bound receipt, or durably prevent this unaccepted request key from applying later. Requires an empty JSON object.',
        },
      },
      '/v1/debug/history': {
        get: {
          ...operation(ref('DebugHistoryPage')),
          parameters: [
            { name: 'agentId', in: 'query', schema: { type: 'string', format: 'uuid' } },
            {
              name: 'before',
              in: 'query',
              schema: { type: 'string', maxLength: DEBUG_HISTORY_LIMITS.cursorBytes },
            },
          ],
          description:
            'Paired owner only. Read canonical accepted owner inputs, guidance and recorded Stop commands. Fixed source boundaries prevent new-input paging gaps. Status is observed per page. Current-key/callback redaction is not arbitrary secret detection. No model tool exposes this view.',
        },
      },
      '/v1/debug/history/receipts/{id}': {
        parameters: [pathId('id')],
        get: {
          ...operation(ref('DebugInput')),
          parameters: [
            {
              name: 'kind',
              in: 'query',
              required: true,
              schema: { type: 'string', enum: ['message', 'guidance', 'stop'] },
            },
          ],
          description:
            'Find a canonical accepted input by its stable request key without resubmitting work. A 404 means not observed at this check, not proof that an in-flight request cannot arrive later.',
        },
      },
      '/v1/threads/{id}/stop': {
        parameters: [pathId('id')],
        post: {
          ...operation(ref('ChatStopReceipt'), 'ChatStopRequest'),
          description:
            'Persist the exact typed Stop command and frozen target run IDs atomically with cancellation intents. Retry never targets later work or creates a model turn. Empty targets record a no-work command.',
        },
      },
      '/v1/message-drafts/services': {
        get: {
          ...operation(ref('DraftCatalog')),
          description:
            'Only implemented content/approval/execution adapters. Registration is not account sign-in or a standing identity grant.',
        },
      },
      '/v1/message-drafts': {
        get: {
          ...operation(ref('MessageDraftPage')),
          parameters: ['agentId', 'before'].map((name) => ({
            name,
            in: 'query',
            schema: { type: 'string', format: 'uuid' },
          })),
          description:
            'Paired owner proposal inbox. Existing provider records remain canonical; no copied history.',
        },
      },
      '/v1/threads/{id}/drafts': {
        parameters: [pathId('id')],
        get: {
          ...operation(ref('ConversationDraftPage')),
          parameters: [{ name: 'before', in: 'query', schema: { type: 'string', format: 'uuid' } }],
          description:
            'Owner conversation cards: exact task thread; own work for a Minion main chat; Companion and children for the Companion main chat. This is not a model history tool or sibling grant.',
        },
      },
      '/v1/message-drafts/gmail': {
        post: {
          ...operation(ref('MessageDraftAccepted'), 'CreateGmailDraftRequest'),
          description:
            'Registered email adapter. Preparing never signs in, sends, or grants Gmail access.',
        },
      },
      '/v1/message-drafts/gmail/{id}': {
        parameters: [pathId('id')],
        get: {
          ...operation(ref('MessageDraft')),
          parameters: [{ name: 'revision', in: 'query', schema: { type: 'integer', minimum: 1 } }],
        },
        patch: operation(ref('MessageDraftAccepted'), 'EditGmailDraftRequest'),
      },
      '/v1/message-drafts/gmail/{id}/dismiss': {
        parameters: [pathId('id')],
        post: operation(ref('MessageDraftAccepted'), 'GmailRevisionRequest'),
      },
      '/v1/message-drafts/gmail/{id}/reviews': {
        parameters: [pathId('id')],
        post: {
          ...operation(ref('MessageReview'), 'GmailRevisionRequest'),
          description:
            'Freeze exact revision, account, recipients, body and attachments on the initiating phone. No message sent. Exact owner approval is required for the reviewed To, CC and BCC recipients.',
        },
      },
      '/v1/message-drafts/gmail/{id}/actions': {
        parameters: [pathId('id')],
        get: {
          ...operation(
            object({
              actions: { type: 'array', items: ref('MessageAction') },
              nextBefore: { type: ['string', 'null'] },
            }),
          ),
          parameters: [{ name: 'before', in: 'query', schema: { type: 'string', format: 'uuid' } }],
        },
      },
      '/v1/message-reviews/gmail/{id}': {
        parameters: [pathId('id')],
        get: operation(ref('MessageReview')),
      },
      '/v1/message-reviews/gmail/{id}/approve': {
        parameters: [pathId('id')],
        post: {
          ...operation(ref('MessageAction'), 'GmailActionRequest'),
          description:
            'Explicit owner approval of this exact saved message. Shares the original provider action claim; neither a second route nor a retry can start a duplicate send.',
        },
      },
      '/v1/message-actions/gmail/{id}': {
        parameters: [pathId('id')],
        get: operation(ref('MessageAction')),
      },
      '/v1/message-actions/gmail/{id}/cancel': {
        parameters: [pathId('id')],
        post: operation(ref('MessageAction')),
      },
      '/v1/message-actions/gmail/{id}/checks': {
        parameters: [pathId('id')],
        post: {
          ...operation(ref('MessageCheck'), 'GmailActionRequest'),
          description:
            'Read-only exact-message verification. An uncertain outcome never permits a blind resend.',
        },
      },
      '/v1/message-checks/gmail/{id}': {
        parameters: [pathId('id')],
        get: operation(ref('MessageCheck')),
      },
      '/v1/message-checks/gmail/{id}/cancel': {
        parameters: [pathId('id')],
        post: operation(ref('MessageCheck')),
      },
      '/v1/notification-policy': {
        get: operation(ref('NotificationPolicy')),
        put: {
          ...operation(ref('NotificationAccepted'), 'NotificationChangeRequest'),
          description:
            'Exact keyed owner preferences. Does not enable a destination or change work. Disabled categories settle before re-enabling so muted intervals do not replay.',
        },
      },
      '/v1/notification-policy/preview': {
        post: {
          ...operation(ref('NotificationPreview'), 'NotificationPreviewRequest'),
          description:
            'Read-only IANA civil-time/digest preview with current pending counts. No notification or preference mutation.',
        },
      },
      '/v1/attention/deliveries/next': {
        post: {
          ...operation(ref('NoticeNext'), 'NoticeNextRequest'),
          description:
            'Selected phone claims one durable content-free group. One-time legacy posted floor; independent memberships preserve deferred earlier sources when later review/failure alerts bypass them. No execution is repeated.',
        },
      },
      '/v1/attention/deliveries': {
        get: {
          ...operation(ref('NoticeHistory')),
          parameters: [{ name: 'before', in: 'query', schema: { type: 'string', format: 'uuid' } }],
        },
      },
      '/v1/attention/deliveries/{id}': {
        parameters: [pathId('id')],
        get: operation(ref('NoticeBatch')),
      },
      '/v1/attention/deliveries/{id}/items': {
        parameters: [pathId('id')],
        get: {
          ...operation(ref('NoticeItems')),
          parameters: [
            { name: 'after', in: 'query', schema: { type: 'integer', minimum: 0 } },
            { name: 'sourceVersion', in: 'query', schema: { type: 'integer', enum: [2, 3] } },
          ],
          description:
            'Authenticated saved source references with current availability. Watch references require sourceVersion=2. Opening never grants an action, skips a source interval or repeats work.',
        },
      },
      '/v1/attention/deliveries/{id}/receipt': {
        parameters: [pathId('id')],
        post: {
          ...operation(ref('NoticeBatch'), 'NoticeReceiptRequest'),
          description:
            'Original phone/route-bound OS posting outcome. A late receipt can settle the old group after a destination change without changing the new route; uncertainty is not delivery confirmation.',
        },
      },
      '/v1/watches': {
        get: {
          ...operation(ref('WatchPage')),
          parameters: [
            { name: 'agentId', in: 'query', schema: { type: 'string', format: 'uuid' } },
            { name: 'before', in: 'query', schema: { type: 'string', format: 'uuid' } },
          ],
        },
        post: {
          ...operation(ref('WatchAccepted'), 'CreateWatchRequest'),
          description:
            'Save an inactive source rule. Analysis and local preparation require their own explicit instruction, physical model and budgets. Saving does not activate reads, inference or sends.',
        },
      },
      '/v1/watches/{id}': {
        parameters: [pathId('id')],
        get: operation(ref('Watch')),
        patch: {
          ...operation(ref('WatchAccepted'), 'EditWatchRequest'),
          description:
            'Save a new inactive definition and withhold old pending candidates. Accepted observations retain their original definition; edits never reinterpret them.',
        },
      },
      '/v1/watches/{id}/reviews': {
        parameters: [pathId('id')],
        post: {
          ...operation(ref('WatchReview'), 'WatchReviewRequest'),
          description:
            'Read-only exact device/revision/account review, with explicit new-only, saved-cursor continuation or unrecovered-gap rebaseline policy. No source request occurs.',
        },
      },
      '/v1/watch-reviews/{id}': { parameters: [pathId('id')], get: operation(ref('WatchReview')) },
      '/v1/watches/{id}/activate': {
        parameters: [pathId('id')],
        post: {
          ...operation(ref('WatchAccepted'), 'ActivateWatchRequest'),
          description:
            'Explicitly activate an exact current review only if native intake is operator-enabled. First baseline is pending; no older-mail backfill. Durable source pages commit candidates before their cursor.',
        },
      },
      '/v1/watches/{id}/resume': {
        parameters: [pathId('id')],
        post: operation(ref('WatchAccepted'), 'WatchRevisionRequest'),
      },
      '/v1/watches/{id}/pause': {
        parameters: [pathId('id')],
        post: operation(ref('WatchAccepted'), 'WatchRevisionRequest'),
      },
      '/v1/watches/{id}/revoke': {
        parameters: [pathId('id')],
        post: {
          ...operation(ref('WatchAccepted'), 'WatchRevisionRequest'),
          description:
            'Revoke source authority and withhold pending candidates; accepted private observations remain for owner inspection.',
        },
      },
      '/v1/watches/{id}/archive': {
        parameters: [pathId('id')],
        post: operation(ref('WatchAccepted'), 'WatchRevisionRequest'),
      },
      '/v1/watches/{id}/history': {
        parameters: [pathId('id')],
        get: {
          ...operation(ref('WatchHistory')),
          parameters: [{ name: 'before', in: 'query', schema: { type: 'string', format: 'uuid' } }],
        },
      },
      '/v1/watches/{id}/observations': {
        parameters: [pathId('id')],
        get: {
          ...operation(ref('WatchObservations')),
          parameters: [{ name: 'before', in: 'query', schema: { type: 'string', format: 'uuid' } }],
          description:
            'Owner-only bounded saved observations. Source text is untrusted data; inspection never starts a model or grants the executor mailbox tools.',
        },
      },
      '/v1/watches/{id}/analysis': {
        parameters: [pathId('id')],
        get: {
          ...operation(ref('WatchAnalysisPage')),
          parameters: [{ name: 'before', in: 'query', schema: { type: 'string', format: 'uuid' } }],
          description:
            'Owner-only saved native analysis/quiet/update/proposal outcomes, actual budgets and original source/approval provenance. Inspection never reruns an observation.',
        },
      },
      '/v1/watches/{id}/stop': {
        parameters: [pathId('id')],
        post: {
          ...operation(ref('WatchAccepted'), 'WatchRevisionRequest'),
          description:
            'Stop current and queued analysis for this rule. Future source timing remains unchanged; completed results and effects are retained.',
        },
      },
    },
  };
}
