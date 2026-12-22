import { FIXTURE_FEATURES } from '../offline-fixture.js';
import { ENVIRONMENT_LIMITS } from '../environment-contracts.js';
import { DEBUG_HISTORY_LIMITS } from '../debug-contracts.js';
import { MESSAGE_DRAFT_LIMITS } from '../message-draft-contracts.js';
import { WATCH_LIMITS } from '../watch-contracts.js';
import { WATCH_ANALYSIS_LIMITS } from '../watch-analysis-contracts.js';
import { NOTICE_LIMITS } from '../notification-policy-contracts.js';
import { APP_PROTOCOL, APP_LIMITS } from '../contracts.js';
import { ARTIFACT_LIMITS } from '../artifact-contracts.js';
import { ATTACHMENT_LIMITS } from '../attachment-contracts.js';
import { VOICE_LIMITS } from '../voice-contracts.js';
import { SEARCH_LIMITS } from '../search-contracts.js';
import { PEER_LIMITS, peerPolicyStatus } from '../peer-contracts.js';
import { PROVIDER_LIMITS } from '../provider-contracts.js';
import { GMAIL_AUTH_LIMITS } from '../gmail-contracts.js';
import { SCHEDULE_LIMITS } from '../schedule-contracts.js';
import { GMAIL_ACTION_LIMITS } from '../gmail-draft-contracts.js';
import { defineRoute, send, type RouteEntry } from '../http-routing.js';
import type { RouteServices } from '../route-services.js';

export function createCapabilityRoutes({
  store,
  fixture,
  publicOrigin,
  providers,
  connections,
  watchEnabled,
  voiceWorker,
  desktopTakeoverReady,
  ownerDesktopReady,
}: Pick<
  RouteServices,
  | 'store'
  | 'fixture'
  | 'publicOrigin'
  | 'providers'
  | 'connections'
  | 'watchEnabled'
  | 'voiceWorker'
  | 'desktopTakeoverReady'
  | 'ownerDesktopReady'
>): RouteEntry[] {
  return [
    defineRoute({ path: '/v1/capabilities', method: 'GET' }, async ({ response }) => {
      return send(response, 200, {
        publicOrigin: fixture ? null : (publicOrigin ?? null),
        executionMode: fixture ? 'fixture' : 'live',
        protocol: APP_PROTOCOL,
        installationId: store.installationId,
        features: [
          ...(store.browserHandoffs?.exposed ? ['browser-handoff-v1', 'browser-handoff-check-v1'] : []),
          ...(store.browserHandoffs?.exposed && store.browserHandoffs.liveTrial ? ['browser-live-credit-v1'] : []),
          ...(store.browserHandoffs?.exposed && store.browserHandoffs.liveViewportTrial ? ['browser-live-viewport-fixture-v1'] : []),
          ...(!fixture && ownerDesktopReady?.() === true ? ['desktop-open-v1'] : []),
          ...(!fixture && store.browserHandoffs?.exposed && desktopTakeoverReady?.() === true
            ? ['desktop-takeover-v1']
            : []),
          ...(!fixture
            ? [
                'camoufox-browser-v1',
                'browser-start-progress-v1',
                'browser-storage-v1',
                'plugins-v1',
                'integration-catalog-v1',
                'extensions-v1',
                'composio-platform-v1',
              ]
            : []),
          'voice-messages-v1',
          'in-app-notices-v1',
          'telegram-delivery-controls-v1',
          'telegram-channel-v1',
          'service-admin-v1',
          'service-reader-10',
          'companion-setup-v1',
          'watch-attention-v1',
          'runtime-status-v1',
          'rule-drafts-v1',
          'chat-owner-actions-v1',
          'custom-cards-v1',
          'chat-check-controls-v1',
          'watch-analysis-v1',
          'watch-intake-v1',
          'attention-policy-v1',
          'message-drafts-v1',
          'debug-history-v1',
          'environment-v1',
          'produce-appearance-v1',
          'directory-access-v1',
          'chat-interactions-v1',
          'chat-message-replies-v1',
          'chat-message-delete-v1',
          'attention-v1',
          'schedules-v1',
          'gmail-auth-v1',
          'gmail-drafts-v1',
          'chat',
          'agents',
          'character-appearance',
          'image-appearance',
          'memory',
          'events',
          'devices',
          'devices-v2',
          'pairing-enrollment-v1',
          'task-threads',
          'task-coordination',
          'workspace-access',
          'workspace-text',
          'file-effects',
          'identity-lifecycle',
          'minion-deletion-v1',
          'trigger-handoff-v1',
          'task-capability-requests-v1',
          'learning-v2',
          'learned-procedures',
          'artifacts-v1',
          'attachments-v1',
          'voice-v1',
          'search-v1',
          'peer-policy-v1',
          'peer-delivery-v1',
          'model-policy-v1',
          'task-model-v1',
          ...(providers ? ['providers-v1'] : []),
          ...(connections ? ['connections-v1'] : []),
        ].filter((feature) => !fixture || FIXTURE_FEATURES.has(feature)),
        limits: APP_LIMITS,
        watchLimits: WATCH_LIMITS,
        watchAnalysisLimits: WATCH_ANALYSIS_LIMITS,
        watchIntake: {
          enabled: watchEnabled,
          operations: fixture ? [] : ['record', 'analyze', 'prepare'],
          analysis: !fixture,
          preparation: !fixture,
        },
        noticeLimits: NOTICE_LIMITS,
        messageDraftLimits: MESSAGE_DRAFT_LIMITS,
        debugHistoryLimits: DEBUG_HISTORY_LIMITS,
        environmentLimits: ENVIRONMENT_LIMITS,
        scheduleLimits: SCHEDULE_LIMITS,
        artifactLimits: ARTIFACT_LIMITS,
        attachmentLimits: ATTACHMENT_LIMITS,
        voiceLimits: VOICE_LIMITS,
        voice: fixture
          ? { ready: false, provider: 'none', model: 'none', language: 'en' }
          : voiceWorker.engine.status(),
        searchLimits: SEARCH_LIMITS,
        peerLimits: PEER_LIMITS,
        peerPolicy: peerPolicyStatus,
        ...(providers ? { providerLimits: PROVIDER_LIMITS } : {}),
        gmailAuthLimits: GMAIL_AUTH_LIMITS,
        gmailActionLimits: GMAIL_ACTION_LIMITS,
      });
    }),
  ];
}
