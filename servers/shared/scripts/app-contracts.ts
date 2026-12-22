import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { appOpenApi, appSchemas } from '../src/app/contracts.js';

const identity = '10000000-0000-4000-8000-000000000001';
const thread = '10000000-0000-4000-8000-000000000002';
const runId = '10000000-0000-4000-8000-000000000003';
const agent = {
  id: identity,
  role: 'companion',
  parentId: null,
  name: 'Fixture Companion',
  purpose: 'Synthetic contract test only',
  soul: '',
  instructions: '',
  appearance: { mode: 'character', shape: 'pebble', color: '#F4A66A', face: 'quiet' },
  model: 'fixture/model',
  thinking: 'medium',
  status: 'active',
  revision: 1,
  mainThreadId: thread,
};
const run = {
  id: runId,
  threadId: thread,
  agentId: identity,
  status: 'completed',
  input: 'Synthetic request',
  requestKey: '10000000-0000-4000-8000-000000000004',
  requestedModel: 'fixture/model',
  effectiveModel: 'fixture/model',
  output: 'Synthetic response',
  error: null,
  createdAt: '2026-11-02T00:00:00.000Z',
  updatedAt: '2026-11-02T00:00:01.000Z',
};
const taskId = '10000000-0000-4000-8000-000000000008';
const task = {
  id: taskId,
  delegatorId: identity,
  executorId: identity,
  sourceRunId: runId,
  sourceThreadId: thread,
  threadId: '10000000-0000-4000-8000-000000000009',
  returnThreadId: thread,
  title: 'Synthetic work thread',
  brief: 'Fixture brief only',
  briefTruncated: false,
  modelPin: 'fixture/model',
  thinkingPin: 'medium',
  maxSeconds: 900,
  maxToolCalls: 24,
  latestRunId: '10000000-0000-4000-8000-000000000010',
  status: 'completed',
  requestedModel: 'fixture/model',
  effectiveModel: 'fixture/model',
  modelReason: 'Task model is pinned',
  reportStatus: 'delivered',
  createdAt: run.createdAt,
  updatedAt: run.updatedAt,
};
export function appContractFiles() {
  const fixture = {
    fixtureOnly: true,
    snapshot: {
      installationId: '10000000-0000-4000-8000-000000000005',
      cursor: 1,
      agents: [agent],
      threads: [{ id: thread, agentId: identity, kind: 'main', title: 'Fixture Companion' }],
      runs: [run],
      tasks: [task],
      futureOptionalField: 'ignored',
    },
    admission: { run, created: false, cursor: 1 },
    agentLifecycle: { agent, counts: { queued: 2, running: 1, stopping: 0 } },
    messagePage: {
      thread: { id: thread, agentId: identity, kind: 'main', title: 'Fixture Companion' },
      messages: [
        {
          id: '10000000-0000-4000-8000-000000000006',
          threadId: thread,
          runId,
          role: 'assistant',
          content: run.output,
          createdAt: run.updatedAt,
        },
      ],
      nextBefore: null,
    },
    unknownEvent: {
      seq: 2,
      type: 'future.optional',
      agentId: identity,
      threadId: thread,
      runId: null,
      data: { futureValue: true },
      at: run.updatedAt,
    },
    scalarOptionalEvent: {
      seq: 3,
      type: 'future.scalar',
      agentId: null,
      threadId: null,
      runId: null,
      data: 'Optional scalar payload',
      at: run.updatedAt,
    },
    taskRun: {
      ...run,
      id: task.latestRunId,
      threadId: task.threadId,
      origin: 'task',
      taskId,
      senderAgentId: identity,
      modelPinned: true,
      modelReason: 'Task model is pinned',
    },
    assignment: {
      id: '10000000-0000-4000-8000-000000000011',
      threadId: task.threadId,
      runId: task.latestRunId,
      role: 'assignment',
      content: task.brief,
      taskId,
      createdAt: run.createdAt,
    },
    coordination: {
      id: '10000000-0000-4000-8000-000000000012',
      taskId,
      kind: 'result',
      senderId: identity,
      recipientId: identity,
      sourceRunId: task.latestRunId,
      returnRunId: runId,
      status: 'delivered',
      content: 'Synthetic saved result',
      createdAt: run.updatedAt,
    },
    workspaceGrant: {
      id: '10000000-0000-4000-8000-000000000013',
      agentId: identity,
      resourceAgentId: identity,
      parentId: null,
      path: 'notes',
      scope: 'directory',
      operations: ['list', 'read', 'write'],
      maxBytes: 32768,
      expiresAt: null,
      delegableTo: [],
      status: 'active',
      revision: 1,
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
    },
    fileEffect: {
      id: '10000000-0000-4000-8000-000000000014',
      runId,
      agentId: identity,
      grantId: '10000000-0000-4000-8000-000000000013',
      resourceAgentId: identity,
      path: 'notes/fixture.md',
      status: 'completed',
      error: null,
      result: { hash: 'a'.repeat(64), bytes: 14, reconciled: true },
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
    },
    learning: {
      id: '10000000-0000-4000-8000-000000000015',
      agentId: identity,
      kind: 'procedure',
      title: 'Synthetic review procedure',
      content: 'Contract fixture only',
      procedure: {
        when: 'Only in an isolated test',
        steps: ['Read the supplied fixture', 'Return the expected test marker'],
        outcome: 'An isolated assertion',
      },
      revision: 2,
      deleted: false,
      sourceThreadId: thread,
      sourceRunId: runId,
      changedBy: identity,
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
    },
    artifact: {
      id: '10000000-0000-4000-8000-000000000016',
      artifactId: '10000000-0000-4000-8000-000000000017',
      agentId: identity,
      revision: 2,
      latestRevision: 2,
      name: 'fixture-notes.md',
      mime: 'text/markdown',
      category: 'document',
      bytes: 128,
      sha256: 'a'.repeat(64),
      source: 'generated',
      threadId: thread,
      runId,
      jobId: null,
      preview: 'text',
      availability: 'available',
      createdAt: run.createdAt,
      taskId: null,
      sourceTitle: 'Fixture Companion',
    },
  };
  appSchemas.Snapshot.parse(fixture.snapshot);
  appSchemas.Admission.parse(fixture.admission);
  appSchemas.AgentLifecycle.parse(fixture.agentLifecycle);
  appSchemas.MessagePage.parse(fixture.messagePage);
  appSchemas.Event.parse(fixture.unknownEvent);
  appSchemas.Run.parse(fixture.taskRun);
  appSchemas.Message.parse(fixture.assignment);
  appSchemas.Coordination.parse(fixture.coordination);
  appSchemas.Access.parse(fixture.workspaceGrant);
  appSchemas.FileEffect.parse(fixture.fileEffect);
  appSchemas.Learning.parse(fixture.learning);
  appSchemas.Artifact.parse(fixture.artifact);
  const browserStorageUsage = { files: 2, bytes: 2048, allocatedBytes: 8192, present: true };
  const browserStorageInfo = {
    installationId: fixture.snapshot.installationId,
    runtime: browserStorageUsage,
    engine: browserStorageUsage,
    engineShared: true,
    profile: browserStorageUsage,
    cache: browserStorageUsage,
    running: false,
    sessionId: null,
  };
  const browserStorageReview = {
    id: '10000000-0000-4000-8000-000000000101',
    installationId: fixture.snapshot.installationId,
    kind: 'profile',
    sessionId: null,
    bytes: 4096,
    createdAt: run.createdAt,
    expiresAt: '2026-11-02T00:05:00.000Z',
    removesLogins: true,
  };
  const browserStorageReceipt = {
    id: '10000000-0000-4000-8000-000000000102',
    installationId: fixture.snapshot.installationId,
    requestKey: '10000000-0000-4000-8000-000000000103',
    reviewId: browserStorageReview.id,
    kind: 'profile',
    status: 'completed',
    reason: null,
    files: 2,
    bytes: 4096,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
  };
  appSchemas.BrowserStorageInfo.parse(browserStorageInfo);
  appSchemas.BrowserStorageReview.parse(browserStorageReview);
  appSchemas.BrowserStorageReceipt.parse(browserStorageReceipt);
  Object.assign(fixture, { browserStorageInfo, browserStorageReview, browserStorageReceipt });
  const attachedMessage = {
    ...fixture.messagePage.messages[0],
    role: 'user',
    content: 'Read this selected fixture',
    attachments: [
      { ...fixture.artifact, referenceRevision: 1, referenceStatus: 'active', inputKind: 'text' },
    ],
  };
  appSchemas.Message.parse(attachedMessage);
  Object.assign(fixture, { attachedMessage });
  const voiceJob = {
    id: '10000000-0000-4000-8000-000000000018',
    agentId: identity,
    threadId: thread,
    revision: 3,
    status: 'ready',
    bytes: 25644,
    durationMs: 800,
    sha256: 'a'.repeat(64),
    transcript: 'Synthetic voice review only',
    provider: 'fixture-asr',
    model: 'fixture-model',
    language: 'en',
    error: null,
    attempts: 1,
    appliedRunId: null,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
  };
  appSchemas.VoiceJob.parse(voiceJob);
  Object.assign(fixture, { voiceJob });
  const voiceMessage = {
    ...voiceJob,
    mode: 'message',
    audioAvailable: true,
    stopCommandId: null,
    appliedRunId: runId,
  };
  const voiceMessagePage = { messages: [voiceMessage], nextBefore: null };
  appSchemas.VoiceMessagePage.parse(voiceMessagePage);
  Object.assign(fixture, { voiceMessagePage });
  const searchPage = {
    scope: { mode: 'owner', agentId: null },
    query: 'Synthetic',
    type: 'messages',
    results: [
      {
        id: fixture.messagePage.messages[0].id,
        kind: 'message',
        agentId: identity,
        agentName: agent.name,
        threadId: thread,
        taskId: null,
        runId,
        messageId: fixture.messagePage.messages[0].id,
        artifactVersionId: null,
        role: 'assistant',
        title: agent.name,
        snippet: 'Synthetic response',
        snippetTruncated: false,
        createdAt: run.updatedAt,
        availability: null,
      },
    ],
    nextBefore: null,
  };
  appSchemas.SearchPage.parse(searchPage);
  Object.assign(fixture, { searchPage });
  const peerLink = {
    id: '10000000-0000-4000-8000-000000000019',
    senderId: identity,
    recipientId: '10000000-0000-4000-8000-000000000020',
    parentId: null,
    parentRevision: null,
    purpose: 'Review explicitly approved fixture inputs',
    sourceKinds: ['owner-request'],
    artifactVersionIds: [],
    ownerNote: 'Synthetic policy only',
    expiresAt: null,
    maxHops: 2,
    maxMessages: 2,
    maxSeconds: 30,
    maxToolCalls: 2,
    maxOutputTokens: 500,
    allowCompanionAllocation: false,
    status: 'active',
    revision: 1,
    authorityStamp: 'b'.repeat(64),
    createdAt: run.createdAt,
    updatedAt: run.createdAt,
  };
  appSchemas.PeerLink.parse(peerLink);
  appSchemas.PeerLinkPage.parse({ links: [peerLink], nextBefore: null });
  Object.assign(fixture, { peerLink });
  const peerLinkUpdatedEvent = {
    seq: 6,
    type: 'peer-link.updated',
    agentId: identity,
    threadId: null,
    runId: null,
    data: {
      id: peerLink.id,
      senderId: identity,
      recipientId: peerLink.recipientId,
      revision: peerLink.revision,
      status: peerLink.status,
    },
    at: run.updatedAt,
  };
  appSchemas.Event.parse(peerLinkUpdatedEvent);
  Object.assign(fixture, { peerLinkUpdatedEvent });
  const peerTask = {
    ...task,
    executorId: peerLink.recipientId,
    status: 'waiting',
    peer: {
      id: '10000000-0000-4000-8000-000000000021',
      rootId: '10000000-0000-4000-8000-000000000022',
      rootRevision: 2,
      senderId: identity,
      recipientId: peerLink.recipientId,
      status: 'waiting',
      replyStatus: 'none',
      readOnlyReason:
        'This peer thread uses an approved shared context. Return to the requesting identity chat to change the request.',
    },
  };
  const peerCoordination = {
    ...fixture.coordination,
    senderId: identity,
    recipientId: peerLink.recipientId,
    kind: 'assignment',
    status: 'waiting',
    channel: 'peer',
    peerRootId: peerTask.peer.rootId,
    peerThreadId: task.threadId,
    content: JSON.stringify({
      instruction: 'Fixture peer instruction',
      approvedContext: {
        sourceKind: 'owner-request',
        brief: 'Only the approved fixture brief',
        ownerNote: 'Fixture shared note',
        files: [],
      },
    }),
  };
  appSchemas.Task.parse(peerTask);
  appSchemas.Coordination.parse(peerCoordination);
  Object.assign(fixture, { peerTask, peerCoordination });
  const peerUpdatedEvent = {
    seq: 4,
    type: 'peer.updated',
    agentId: identity,
    threadId: thread,
    runId: null,
    data: { id: peerTask.peer.rootId, status: 'active', revision: 2 },
    at: run.updatedAt,
  };
  const peerRequestEvent = {
    seq: 5,
    type: 'peer.request.saved',
    agentId: identity,
    threadId: thread,
    runId: null,
    data: {
      id: peerTask.peer.id,
      rootId: peerTask.peer.rootId,
      senderId: identity,
      recipientId: peerLink.recipientId,
      taskId,
      threadId: task.threadId,
    },
    at: run.updatedAt,
  };
  appSchemas.Event.parse(peerUpdatedEvent);
  appSchemas.Event.parse(peerRequestEvent);
  Object.assign(fixture, { peerUpdatedEvent, peerRequestEvent });
  const configuredModel = {
    id: 'fixture/model',
    name: 'Synthetic configured model',
    provider: 'fixture',
    thinkingLevels: ['off', 'medium', 'high'],
    input: ['text'],
    contextWindow: 65536,
    maxOutputTokens: 8192,
    taskCompatible: true,
  };
  const modelPolicy = {
    agentId: identity,
    revision: 2,
    automatic: true,
    allowed: [{ model: configuredModel.id, thinking: ['medium', 'high'] }],
    maxSeconds: 120,
    maxToolCalls: 4,
    maxOutputTokens: 1024,
    maxProviderCalls: 5,
    maxContextBytes: 65536,
  };
  const modelRun = {
    mode: 'automatic',
    policyRevision: 2,
    requestedThinking: 'high',
    effectiveThinking: 'high',
    maxSeconds: 120,
    maxToolCalls: 4,
    maxOutputTokens: 1024,
    maxProviderCalls: 5,
    maxContextBytes: 65536,
    providerCalls: 2,
    outputTokens: 42,
    reservedTokens: 0,
    inputTokens: 100,
    uncertainCalls: 0,
  };
  const modelPolicyEvent = {
    seq: 7,
    type: 'model-policy.updated',
    agentId: identity,
    threadId: null,
    runId: null,
    data: { agentId: identity, revision: 2 },
    at: run.updatedAt,
  };
  appSchemas.Model.parse(configuredModel);
  appSchemas.ModelPolicy.parse(modelPolicy);
  appSchemas.ModelRun.parse(modelRun);
  appSchemas.Event.parse(modelPolicyEvent);
  Object.assign(fixture, {
    configuredModel,
    modelPolicy,
    modelRun,
    modelPolicyEvent,
    modelTask: {
      ...task,
      modelPin: null,
      thinkingPin: null,
      modelReason: 'Companion choice within executor policy revision 2',
      modelPolicy: modelRun,
    },
    modelTaskRun: { ...fixture.taskRun, modelPolicy: modelRun },
  });
  const taskModelSelection = {
    taskId,
    executorId: identity,
    revision: 0,
    mode: 'automatic',
    modelPin: null,
    thinkingPin: null,
    route: { model: configuredModel.id, thinking: 'high', policyRevision: 2 },
  };
  const taskPinReceipt = {
    selection: {
      ...taskModelSelection,
      revision: 1,
      mode: 'pin',
      modelPin: configuredModel.id,
      thinkingPin: 'medium',
    },
    acceptedRevision: 1,
    replayed: false,
  };
  appSchemas.TaskModelSelection.parse(taskModelSelection);
  appSchemas.TaskModelAccepted.parse(taskPinReceipt);
  Object.assign(fixture, {
    taskModelSelection,
    taskPinReceipt,
    modelTask: { ...(fixture as any).modelTask, modelSelection: taskModelSelection },
  });
  const device = {
    id: '10000000-0000-4000-8000-000000000023',
    name: 'Synthetic phone',
    status: 'active',
    createdAt: run.createdAt,
    approvedAt: run.createdAt,
    revokedAt: null,
    expiresAt: 1796256000000,
    lastSeenAt: null,
  };
  const devicePage = {
    devices: [device],
    currentDeviceId: device.id,
    installationId: fixture.snapshot.installationId,
    nextBefore: null,
    serverTime: run.updatedAt,
  };
  appSchemas.Device.parse(device);
  appSchemas.DevicePage.parse(devicePage);
  appSchemas.DeviceDetail.parse({ ...devicePage, device });
  Object.assign(fixture, { device, devicePage });
  const provider = {
    id: 'fixture',
    name: 'Synthetic provider',
    configured: false,
    source: null,
    storedType: null,
    methods: ['api_key', 'oauth'],
    chatModels: 1,
  };
  const providerAttempt = {
    id: '10000000-0000-4000-8000-000000000025',
    providerId: 'fixture',
    operation: 'login',
    method: 'api_key',
    status: 'waiting',
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    expiresAt: 1796256000000,
    refreshNeeded: false,
    prompt: {
      id: '10000000-0000-4000-8000-000000000026',
      type: 'secret',
      message: 'Synthetic key entry',
    },
    link: null,
    reason: null,
  };
  appSchemas.Provider.parse(provider);
  appSchemas.ProviderAttempt.parse(providerAttempt);
  Object.assign(fixture, { provider, providerAttempt });
  const providerTest = {
    id: '10000000-0000-4000-8000-000000000027',
    providerId: 'fixture',
    model: 'fixture/model',
    status: 'succeeded',
    inputTokens: 8,
    outputTokens: 1,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
  };
  appSchemas.ProviderTest.parse(providerTest);
  Object.assign(fixture, { providerTest });
  const connectionManifest = {
    tools: [
      {
        key: 'echo',
        name: 'mcp__fixture__echo',
        description: 'Synthetic read-only echo',
        declaration: {
          name: 'mcp__fixture__echo',
          parameters: { type: 'object', properties: { text: { type: 'string' } } },
        },
        fingerprint: 'c'.repeat(64),
      },
    ],
    resources: [{ uri: 'fixture://hello', name: 'hello', mimeType: 'text/plain' }],
    templates: [],
  };
  const connectionOperation = {
    id: '10000000-0000-4000-8000-000000000030',
    connectionId: '10000000-0000-4000-8000-000000000029',
    kind: 'discover',
    status: 'connected',
    configHash: 'd'.repeat(64),
    manifest: connectionManifest,
    reason: null,
    prompt: null,
    link: null,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    expiresAt: 1796256000000,
  };
  const connection = {
    id: connectionOperation.connectionId,
    name: 'fixture',
    config: { url: 'https://fixture.invalid/mcp' },
    revision: 1,
    status: 'saved',
    configHash: connectionOperation.configHash,
    access: null,
    latestOperation: connectionOperation,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
  };
  appSchemas.Connection.parse(connection);
  appSchemas.ConnectionOperation.parse(connectionOperation);
  Object.assign(fixture, { connection, connectionOperation });
  const gmailCatalog = {
    clientConfigured: true,
    installed: true,
    version: '0.2.0',
    problem: null,
    accounts: [],
    suggestedAccounts: ['owner@example.invalid'],
    checkedAt: run.createdAt,
  };
  const gmailAuthorization = {
    id: '10000000-0000-4000-8000-000000000031',
    account: 'owner@example.invalid',
    status: 'waiting',
    reason: null,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    expiresAt: 1796256000000,
    prompt: {
      id: '10000000-0000-4000-8000-000000000032',
      type: 'manual_code',
      message: 'Complete Google callback URL',
    },
    link: {
      type: 'auth_url',
      url: 'https://accounts.google.com/o/oauth2/v2/auth?state=synthetic-fixture-only',
    },
  };
  appSchemas.GmailCatalog.parse(gmailCatalog);
  appSchemas.GmailAuthorization.parse(gmailAuthorization);
  Object.assign(fixture, { gmailCatalog, gmailAuthorization });
  const gmailContent = {
    account: 'owner@example.invalid',
    to: ['owner@example.invalid'],
    cc: [],
    bcc: [],
    subject: 'Synthetic reviewed message',
    body: 'Contract fixture only. No message was sent.',
    attachmentVersionIds: [],
  };
  const gmailDraft = {
    id: '10000000-0000-4000-8000-000000000033',
    revision: 2,
    status: 'pending',
    source: { kind: 'agent', agentId: identity, threadId: thread, runId, taskId: null },
    content: gmailContent,
    contentHash: 'e'.repeat(64),
    attachments: [],
    actionId: null,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
  };
  const { content: omittedContent, attachments: omittedAttachments, ...summaryFields } = gmailDraft;
  const gmailDraftPage = {
    drafts: [
      {
        ...summaryFields,
        subject: gmailContent.subject,
        account: gmailContent.account,
        to: gmailContent.to,
        excerpt: gmailContent.body,
      },
    ],
    nextBefore: null,
  };
  const gmailReview = {
    id: '10000000-0000-4000-8000-000000000034',
    draft: gmailDraft,
    packetHash: 'f'.repeat(64),
    accountRevision: 'd'.repeat(64),
    expiresAt: 1796256000000,
    executor: 'owner-approved-gmail',
    recipientPolicy: 'self-recipient-pilot',
    createdAt: run.updatedAt,
  };
  const gmailAction = {
    id: '10000000-0000-4000-8000-000000000035',
    draftId: gmailDraft.id,
    reviewId: gmailReview.id,
    revision: 2,
    status: 'uncertain',
    account: gmailContent.account,
    messageId: null,
    threadId: null,
    reason: 'provider-outcome-unknown',
    confirmedAt: null,
    checkedAt: null,
    checkReason: null,
    createdAt: run.updatedAt,
    updatedAt: run.updatedAt,
  };
  const gmailCheck = {
    id: '10000000-0000-4000-8000-000000000036',
    actionId: gmailAction.id,
    status: 'completed',
    reason: 'message-not-observed',
    createdAt: run.updatedAt,
    updatedAt: run.updatedAt,
  };
  appSchemas.GmailDraft.parse(gmailDraft);
  appSchemas.GmailDraftPage.parse(gmailDraftPage);
  appSchemas.GmailReview.parse(gmailReview);
  appSchemas.GmailAction.parse(gmailAction);
  appSchemas.GmailCheck.parse(gmailCheck);
  Object.assign(fixture, { gmailDraft, gmailDraftPage, gmailReview, gmailAction, gmailCheck });
  const scheduleId = '10000000-0000-4000-8000-000000000037';
  const scheduleOccurrence = {
    id: '10000000-0000-4000-8000-000000000038',
    scheduleId,
    definitionRevision: 1,
    trigger: 'scheduled',
    status: 'completed',
    fromAt: '2026-11-02T09:00:00.000Z',
    scheduledAt: '2026-11-02T09:00:00.000Z',
    coalesced: false,
    skippedEarlier: false,
    taskId,
    runId: task.latestRunId,
    threadId: task.threadId,
    returnThreadId: thread,
    returnStatus: 'delivered',
    reason: null,
    model: configuredModel.id,
    thinking: 'high',
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
  };
  const schedule = {
    id: scheduleId,
    revision: 2,
    definitionRevision: 1,
    status: 'active',
    fields: {
      title: 'Synthetic scheduled work',
      brief: 'Contract fixture only. This is not an activated job.',
      executorId: identity,
      timing: {
        kind: 'calendar',
        localTime: '09:00',
        weekdays: [1, 2, 3, 4, 5, 6, 7],
        timeZone: 'UTC',
      },
      contextPolicy: 'continue',
      returnTo: 'companion',
      catchUp: 'coalesce',
      graceSeconds: 60,
      modelPin: configuredModel.id,
      thinkingPin: 'high',
      maxSeconds: 120,
      maxToolCalls: 4,
    },
    nextAt: '2026-11-03T09:00:00.000Z',
    latestTaskId: taskId,
    latestThreadId: task.threadId,
    lastOccurrence: scheduleOccurrence,
    blockReason: null,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
  };
  const scheduleReview = {
    id: '10000000-0000-4000-8000-000000000039',
    schedule,
    expiresAt: 1796256000000,
    preview: ['2026-11-03T09:00:00.000Z', '2026-11-04T09:00:00.000Z', '2026-11-05T09:00:00.000Z'],
    overdue: null,
    plannedNextAt: schedule.nextAt,
    queuedWork: 0,
    replacesQueuedWork: false,
    model: configuredModel.id,
    thinking: 'high',
    policyRevision: 2,
    maxSeconds: 120,
    maxToolCalls: 4,
    maxOutputTokens: 2000,
    maxProviderCalls: 4,
    maxContextBytes: 65536,
    returnAgentId: identity,
    returnThreadId: thread,
    capabilities: ['Own registered files'],
    workspaceGrants: [],
    peerPermissions: [],
    createdAt: run.updatedAt,
  };
  const scheduledTask = {
    ...task,
    schedule: {
      scheduleId,
      occurrenceId: scheduleOccurrence.id,
      scheduledAt: scheduleOccurrence.scheduledAt,
      trigger: 'scheduled',
      contextPolicy: 'continue',
      managedModel: true,
    },
  };
  appSchemas.Schedule.parse(schedule);
  appSchemas.ScheduleOccurrence.parse(scheduleOccurrence);
  appSchemas.ScheduleReview.parse(scheduleReview);
  appSchemas.Task.parse(scheduledTask);
  Object.assign(fixture, { schedule, scheduleOccurrence, scheduleReview, scheduledTask });
  const environmentEntry = {
    id: '10000000-0000-4000-8000-000000000040',
    agentId: identity,
    name: 'EXAMPLE_API_KEY',
    label: 'Synthetic service',
    revision: 1,
    status: 'saved',
    masked: '••••••••',
    sharedWith: [],
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
  };
  const environmentSetup = {
    id: '10000000-0000-4000-8000-000000000041',
    agentId: identity,
    requestedBy: identity,
    threadId: thread,
    runId,
    name: 'EXAMPLE_API_KEY',
    label: 'Synthetic service',
    purpose: 'Offline contract setup only',
    status: 'pending',
    entryId: null,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
  };
  const environmentCatalog = {
    agentId: identity,
    ownerAgentId: identity,
    ownerChoices: [],
    entries: [environmentEntry],
    requests: [environmentSetup],
    usage: 'interactive-companion-shell',
    limits: { entriesPerAgent: 64, valueBytes: 8192, selectedKeys: 8 },
  };
  const environmentReceipt = {
    requestKey: '10000000-0000-4000-8000-000000000042',
    entryId: environmentEntry.id,
    agentId: identity,
    operation: 'save',
    recipientId: null,
    acceptedRevision: 1,
    createdAt: run.updatedAt,
  };
  appSchemas.EnvironmentCatalog.parse(environmentCatalog);
  appSchemas.EnvironmentReceipt.parse(environmentReceipt);
  Object.assign(fixture, { environmentCatalog, environmentReceipt });
  const debugInput = {
    id: 'm:10000000-0000-4000-8000-000000000043',
    sourceId: '10000000-0000-4000-8000-000000000043',
    kind: 'message',
    agentId: identity,
    agentName: agent.name,
    agentNameAtSend: agent.name,
    threadId: thread,
    threadKind: 'main',
    taskId: null,
    runId,
    requestKey: run.requestKey,
    text: run.input,
    at: run.createdAt,
    status: run.status,
    requestedModel: run.requestedModel,
    effectiveModel: run.effectiveModel,
    error: null,
    attachmentVersionIds: [],
    voiceSourceId: null,
    targets: [],
    textWithheld: false,
    textRedacted: false,
  };
  const debugHistoryPage = {
    installationId: fixture.snapshot.installationId,
    agentId: null,
    entries: [debugInput],
    nextBefore: null,
    observedAt: run.updatedAt,
    redaction: 'known-patterns-and-current-keys',
    coverage: {
      acceptedMessages: true,
      guidance: true,
      recordedStops: true,
      historicalStopText: false,
      phoneAttempts: false,
    },
  };
  const chatStopReceipt = {
    id: '10000000-0000-4000-8000-000000000044',
    threadId: thread,
    requestKey: '10000000-0000-4000-8000-000000000045',
    text: 'stop',
    createdAt: run.updatedAt,
    runs: [{ id: runId, threadId: thread, status: 'completed' }],
  };
  const debugInputEvent = {
    seq: 8,
    type: 'debug.input',
    agentId: identity,
    threadId: thread,
    runId: null,
    data: { id: chatStopReceipt.id, kind: 'stop' },
    at: run.updatedAt,
  };
  const environmentEvent = {
    seq: 9,
    type: 'environment.updated',
    agentId: identity,
    threadId: null,
    runId: null,
    data: { agentId: identity },
    at: run.updatedAt,
  };
  appSchemas.DebugHistoryPage.parse(debugHistoryPage);
  appSchemas.ChatStopReceipt.parse(chatStopReceipt);
  appSchemas.Event.parse(debugInputEvent);
  appSchemas.Event.parse(environmentEvent);
  Object.assign(fixture, { debugHistoryPage, chatStopReceipt, debugInputEvent, environmentEvent });
  const messageDraft = { ...gmailDraft, service: 'gmail', format: 'email', action: null };
  const conversationDraftPage = {
    threadId: thread,
    scope: 'companion',
    drafts: [messageDraft],
    nextBefore: null,
  };
  const messageDraftPage = {
    ...gmailDraftPage,
    drafts: gmailDraftPage.drafts.map((d) => ({
      ...d,
      service: 'gmail',
      format: 'email',
      action: null,
    })),
  };
  const messageReview = { ...gmailReview, service: 'gmail', format: 'email', draft: messageDraft };
  const draftCatalog = {
    services: [
      {
        id: 'gmail',
        label: 'Gmail',
        format: 'email',
        operations: ['prepare', 'edit', 'review', 'approve', 'dismiss', 'receipt', 'verify'],
        recipientPolicy: 'self-recipient-pilot',
      },
    ],
    limits: { conversationPage: 5, page: 20 },
  };
  appSchemas.MessageDraft.parse(messageDraft);
  appSchemas.ConversationDraftPage.parse(conversationDraftPage);
  appSchemas.MessageDraftPage.parse(messageDraftPage);
  appSchemas.MessageReview.parse(messageReview);
  appSchemas.DraftCatalog.parse(draftCatalog);
  Object.assign(fixture, {
    messageDraft,
    conversationDraftPage,
    messageDraftPage,
    messageReview,
    draftCatalog,
  });
  const notificationPolicy = {
    revision: 0,
    fields: {
      routine: 'immediate',
      needsInput: true,
      digestMinutes: 30,
      quiet: { enabled: false, start: '22:00', end: '07:00', timeZone: 'UTC' },
      needsInputDuringQuiet: false,
      attribution: 'companion',
      showNames: false,
    },
    updatedAt: run.createdAt,
  };
  const noticeBatch = {
    id: '10000000-0000-4000-8000-000000000046',
    routeRevision: 1,
    policyRevision: 0,
    category: 'routine',
    mode: 'immediate',
    count: 1,
    availableCount: 1,
    firstSeq: 1,
    lastSeq: 1,
    createdAt: run.updatedAt,
    state: 'ready',
    outcome: null,
    outcomeAt: null,
    displayAgentId: identity,
    displayName: agent.name,
    showNames: false,
  };
  const noticeNext = {
    batch: noticeBatch,
    nextCheckAt: null,
    serverTime: run.updatedAt,
    policy: notificationPolicy,
  };
  const noticeItems = {
    batch: noticeBatch,
    items: [
      {
        seq: 1,
        kind: 'run',
        id: runId,
        agentId: identity,
        threadId: thread,
        category: 'routine',
        createdAt: run.updatedAt,
        available: true,
      },
    ],
    nextAfter: null,
  };
  const notificationPreview = {
    revision: 0,
    fields: notificationPolicy.fields,
    observedAt: run.updatedAt,
    quietNow: false,
    nextRoutineAt: run.updatedAt,
    nextNeedsInputAt: run.updatedAt,
    pending: { routine: 1, needsInput: 0 },
  };
  appSchemas.NoticeNext.parse(noticeNext);
  appSchemas.NoticeItems.parse(noticeItems);
  appSchemas.NotificationPreview.parse(notificationPreview);
  Object.assign(fixture, {
    notificationPolicy,
    notificationPreview,
    noticeBatch,
    noticeNext,
    noticeItems,
  });
  const watchRule = {
    id: '10000000-0000-4000-8000-000000000047',
    revision: 1,
    definitionRevision: 1,
    status: 'draft',
    approvalEpoch: 0,
    approvedReviewId: null,
    fields: {
      title: 'Synthetic source rule',
      executorId: identity,
      operation: 'record',
      source: {
        account: 'fixture@example.invalid',
        labelId: 'INBOX',
        subjectContains: '',
        includeBody: false,
      },
      cadenceMinutes: 15,
    },
    phase: 'inactive',
    nextAt: null,
    lastCheckedAt: null,
    baselineAt: null,
    gapSince: null,
    pending: 0,
    observed: 0,
    reason: null,
    createdAt: run.createdAt,
    updatedAt: run.createdAt,
  };
  const watchReview = {
    id: '10000000-0000-4000-8000-000000000048',
    watch: watchRule,
    start: 'new-only',
    executorName: agent.name,
    returnAgentId: identity,
    accountStatus: 'configured',
    intakeEnabled: false,
    blockedReason: 'Native intake is disabled in this synthetic installation',
    capabilities: ['Native read/record only; no analysis, preparation or send'],
    gap: null,
    expiresAt: 1793822400000,
    createdAt: run.createdAt,
    replayed: false,
  };
  const watchHistory = { receipts: [], nextBefore: null };
  const watchObservations = { observations: [], nextBefore: null };
  appSchemas.Watch.parse(watchRule);
  appSchemas.WatchReview.parse(watchReview);
  appSchemas.WatchHistory.parse(watchHistory);
  appSchemas.WatchObservations.parse(watchObservations);
  Object.assign(fixture, { watchRule, watchReview, watchHistory, watchObservations });
  const watchAttention = {
    seq: 2,
    kind: 'watch',
    id: watchRule.id,
    agentId: identity,
    threadId: thread,
    category: 'needs-input',
    createdAt: run.createdAt,
    available: true,
  };
  const watchNoticeItems = {
    batch: { ...noticeBatch, category: 'needs-input', firstSeq: 2, lastSeq: 2 },
    items: [watchAttention],
    nextAfter: null,
  };
  appSchemas.AttentionItem.parse(watchAttention);
  appSchemas.NoticeItems.parse(watchNoticeItems);
  Object.assign(fixture, { watchAttention, watchNoticeItems });
  const watchAnalysisFields = {
    brief: 'Synthetic owner rule: notify only for a new useful request.',
    model: configuredModel.id,
    thinking: configuredModel.thinkingLevels[0],
    maxSeconds: 120,
    maxToolCalls: 2,
    maxOutputTokens: 1024,
    maxProviderCalls: 3,
    maxContextBytes: 65536,
    perHour: 3,
    perDay: 12,
    dailyOutputTokens: 8192,
  };
  const analysisWatchRule = {
    ...watchRule,
    id: '10000000-0000-4000-8000-000000000049',
    revision: 2,
    status: 'active',
    phase: 'watching',
    approvalEpoch: 1,
    approvedReviewId: watchReview.id,
    baselineAt: run.createdAt,
    fields: { ...watchRule.fields, operation: 'analyze', analysis: watchAnalysisFields },
  };
  const watchAnalysisRecord = {
    id: '10000000-0000-4000-8000-000000000050',
    watchId: analysisWatchRule.id,
    candidateId: 'synthetic_message',
    definitionRevision: 1,
    approvalEpoch: 1,
    reviewId: watchReview.id,
    taskId,
    runId,
    threadId: task.threadId,
    executorId: identity,
    status: 'attention',
    runStatus: 'completed',
    decision: { disposition: 'notify', summary: 'Synthetic saved watch update.' },
    draftId: null,
    outputReservation: 1024,
    accountedTokens: 20,
    reason: null,
    createdAt: run.createdAt,
  };
  const watchAnalysisPage = {
    items: [watchAnalysisRecord],
    nextBefore: null,
    pending: 0,
    waitingReason: null,
  };
  const watchWorkTask = {
    ...task,
    watch: {
      analysisId: watchAnalysisRecord.id,
      watchId: analysisWatchRule.id,
      quiet: false,
      failed: false,
      draftId: null,
      summary: 'Synthetic saved watch update.',
    },
  };
  appSchemas.Watch.parse(analysisWatchRule);
  appSchemas.WatchAnalysisRecord.parse(watchAnalysisRecord);
  appSchemas.WatchAnalysisPage.parse(watchAnalysisPage);
  appSchemas.Task.parse(watchWorkTask);
  Object.assign(fixture, {
    analysisWatchRule,
    watchAnalysisRecord,
    watchAnalysisPage,
    watchWorkTask,
  });
  const ruleDraft = {
    id: '10000000-0000-4000-8000-000000000051',
    kind: 'watch',
    ruleId: watchRule.id,
    title: watchRule.fields.title,
    executorId: identity,
    status: 'draft',
    revision: 1,
    preparedRevision: 1,
    sourceAgentId: identity,
    sourceThreadId: agent.mainThreadId,
    sourceRunId: run.id,
    createdAt: run.createdAt,
  };
  const scheduledRuleDraft = {
    ...ruleDraft,
    id: '10000000-0000-4000-8000-000000000052',
    kind: 'schedule',
    ruleId: schedule.id,
    title: schedule.fields.title,
  };
  const ruleDraftPage = {
    threadId: agent.mainThreadId,
    drafts: [ruleDraft, scheduledRuleDraft],
    nextBefore: null,
  };
  appSchemas.RuleDraft.parse(ruleDraft);
  appSchemas.RuleDraft.parse(scheduledRuleDraft);
  appSchemas.RuleDraftPage.parse(ruleDraftPage);
  Object.assign(fixture, { ruleDraft, scheduledRuleDraft, ruleDraftPage });
  const companionSetup = {
    installationId: fixture.snapshot.installationId,
    agent,
    required: true,
    completedAt: null,
    requestKey: null,
  };
  const completeCompanionSetup = {
    requestKey: '10000000-0000-4000-8000-000000000053',
    agentId: identity,
    revision: agent.revision,
    name: 'Peach',
    appearance: {
      mode: 'character',
      shape: 'peach',
      color: '#F4A66A',
      face: 'quiet',
      glasses: 'round',
    },
  };
  appSchemas.CompanionSetup.parse(companionSetup);
  appSchemas.CompleteCompanionSetupRequest.parse(completeCompanionSetup);
  Object.assign(fixture, { companionSetup, completeCompanionSetup });
  const serviceBuild = {
    releaseId: '10000000-0000-4000-8000-000000000054',
    sourceCommit: 'a'.repeat(40),
    manifestSha256: 'b'.repeat(64),
    stateGeneration: 2,
  };
  const serviceStatus = {
    installationId: fixture.snapshot.installationId,
    instanceId: '10000000-0000-4000-8000-000000000055',
    runtime: {
      installationId: fixture.snapshot.installationId,
      backend: serviceBuild,
      startedAt: run.createdAt,
      observedAt: run.createdAt,
      transport: 'app',
      work: { queued: 0, running: 0, stopping: 0 },
      automation: { activeSchedules: 0, activeWatches: 0, sourceIntakeEnabled: false },
      notifications: { enabled: false },
    },
    restart: { supported: true, reason: 'available' },
  };
  const serviceDoctor = {
    installationId: fixture.snapshot.installationId,
    instanceId: serviceStatus.instanceId,
    observedAt: run.createdAt,
    cached: false,
    checks: [
      { id: 'sqlite-quick-check', passed: true },
      { id: 'foreign-key-check', passed: true },
    ],
  };
  const restartReview = {
    id: '10000000-0000-4000-8000-000000000056',
    requestKey: '10000000-0000-4000-8000-000000000057',
    installationId: fixture.snapshot.installationId,
    instanceId: serviceStatus.instanceId,
    managerId: '10000000-0000-4000-8000-000000000058',
    backend: serviceBuild,
    work: serviceStatus.runtime.work,
    impact: 'interrupt-active-retain-queued-v1',
    createdAt: run.createdAt,
    expiresAt: new Date(Date.parse(run.createdAt) + 120000).toISOString(),
  };
  const serviceRestartReceipt = {
    id: '10000000-0000-4000-8000-000000000059',
    requestKey: '10000000-0000-4000-8000-000000000060',
    reviewId: restartReview.id,
    installationId: fixture.snapshot.installationId,
    oldInstanceId: serviceStatus.instanceId,
    newInstanceId: '10000000-0000-4000-8000-000000000061',
    backend: serviceBuild,
    status: 'completed',
    reason: null,
    createdAt: run.createdAt,
    updatedAt: run.createdAt,
  };
  appSchemas.ServiceStatus.parse(serviceStatus);
  appSchemas.ServiceDoctor.parse(serviceDoctor);
  appSchemas.RestartReview.parse(restartReview);
  appSchemas.ServiceCommand.parse(serviceRestartReceipt);
  Object.assign(fixture, { serviceStatus, serviceDoctor, restartReview, serviceRestartReceipt });
  const telegramChannel = {
    installationId: fixture.snapshot.installationId,
    configured: false,
    bindingId: null,
    botId: null,
    state: 'not-configured',
    polling: false,
    defaultAgentId: identity,
    defaultThreadId: agent.mainThreadId,
    pendingInputs: 0,
    pendingDeliveries: 0,
    uncertainDeliveries: 0,
    blockedDeliveries: 0,
    capabilities: [],
    limits: {
      updates: 10000,
      pending: 64,
      batch: 16,
      outbox: 10000,
      page: 50,
      deliveryAttempts: 3,
    },
  };
  const telegramInputs = {
    installationId: fixture.snapshot.installationId,
    items: [
      {
        id: '10000000-0000-4000-8000-000000000062',
        updateId: 1001,
        messageId: 1,
        replyToMessageId: null,
        kind: 'message',
        status: 'admitted',
        agentId: identity,
        threadId: agent.mainThreadId,
        runId: run.id,
        text: 'Synthetic Telegram input',
        createdAt: run.createdAt,
        reason: null,
        control: null,
      },
    ],
    nextBefore: null,
    redaction: 'known-patterns-and-current-keys',
  };
  appSchemas.TelegramChannelStatus.parse(telegramChannel);
  appSchemas.TelegramInputPage.parse(telegramInputs);
  Object.assign(fixture, { telegramChannel, telegramInputs });
  const telegramDeliveries = {
    installationId: fixture.snapshot.installationId,
    items: [
      {
        id: '10000000-0000-4000-8000-000000000063',
        source: { kind: 'run', id: run.id },
        runId: run.id,
        part: 0,
        status: 'sent',
        messageId: 1001,
        attempts: 1,
        retryAt: null,
        reason: null,
        bodySha256: 'c'.repeat(64),
        createdAt: run.createdAt,
        updatedAt: run.createdAt,
      },
    ],
    nextBefore: null,
  };
  appSchemas.TelegramDeliveryPage.parse(telegramDeliveries);
  Object.assign(fixture, { telegramDeliveries });
  const controlHtml = '<b>Fixture Companion</b>\nSaved synthetic reply.';
  const telegramControlReview = {
    id: '10000000-0000-4000-8000-000000000066',
    requestKey: '10000000-0000-4000-8000-000000000065',
    installationId: fixture.snapshot.installationId,
    bindingId: '10000000-0000-4000-8000-000000000064',
    deliveryId: telegramDeliveries.items[0].id,
    action: 'retry-part',
    part: 0,
    status: 'uncertain',
    bodyHtml: controlHtml,
    bodySha256: crypto.createHash('sha256').update(controlHtml).digest('hex'),
    remainingParts: 2,
    requiresDuplicateAcknowledgement: true,
    createdAt: run.createdAt,
    expiresAt: new Date(Date.parse(run.createdAt) + 120000).toISOString(),
  };
  const telegramControlReceipt = {
    id: '10000000-0000-4000-8000-000000000067',
    requestKey: '10000000-0000-4000-8000-000000000068',
    reviewId: telegramControlReview.id,
    installationId: fixture.snapshot.installationId,
    bindingId: telegramControlReview.bindingId,
    deliveryId: telegramControlReview.deliveryId,
    action: 'retry-part',
    outcome: 'retry-queued',
    affectedParts: 1,
    createdAt: run.createdAt,
  };
  appSchemas.TelegramControlReview.parse(telegramControlReview);
  appSchemas.TelegramControlReceipt.parse(telegramControlReceipt);
  Object.assign(fixture, { telegramControlReview, telegramControlReceipt });
  return {
    'contracts/app-v1.openapi.json': JSON.stringify(appOpenApi(), null, 2) + '\n',
    'contracts/fixtures/app-v1.json': JSON.stringify(fixture, null, 2) + '\n',
  };
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const [filename, content] of Object.entries(appContractFiles())) {
    if (process.argv.includes('--check')) {
      if (!fs.existsSync(filename) || fs.readFileSync(filename, 'utf8') !== content)
        throw Error(`Regenerate ${filename} with npm run contracts:app`);
    } else {
      fs.mkdirSync(path.dirname(filename), { recursive: true });
      fs.writeFileSync(filename, content);
    }
  }
  console.log(
    process.argv.includes('--check')
      ? 'App contracts match the server schemas.'
      : 'Generated app contracts and synthetic Android fixtures.',
  );
}
