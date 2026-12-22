import { installOwnerToolOperationSchema, OwnerToolOperations } from './owner-tool-operations.js';
import { createOwnerToolOperationRoutes } from './routes/owner-tool-operation-routes.js';
import { installTaskCapabilitySchema, TaskCapabilityRequests } from './task-capability-requests.js';
import { createTaskCapabilityRoutes } from './routes/task-capability-routes.js';
import { assertTaskBindingCurrent, buildTaskCapabilityDependencies, TaskCapabilityRecoveryLoop } from './task-permission-drivers.js';
import { TriggerHandoffService } from './trigger-handoffs.js';
import { createTriggerHandoffRoutes } from './routes/trigger-handoff-routes.js';
import { requireBackendGeneration } from '../operations/backend-state-compatibility.js';
import { PluginCatalog } from './plugins.js';
import { ComposioIntegrations } from './composio.js';
import {
  ComposioGmailWatchReader,
  RoutedWatchReader,
  withComposioGmail,
} from './composio-gmail-watch-reader.js';
import { BrowserRoutes } from './browser-routes.js';
import { RequestValidationError } from './route-validation.js';
import { sendReceipt } from './sent-evidence.js';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { logEvent } from '../observability/logger.js';
import { capacityMonitor } from '../operations/capacity.js';
import { SharedTelegramChannel, type SharedTelegramOptions } from './telegram-channel.js';
import { CompanionBrowser } from './browser.js';
import {
  createVerifiedProductionIsolationDriver,
  parseStrictIsolationJsonObject,
  type BrowserIsolationDisplayStatus,
  type BrowserIsolationDriver,
} from './browser-isolation.js';
import { browserRuntimePaths } from '../platform/browser-runtime.js';
import { BrowserStorage } from './browser-storage.js';
import { TelegramDeliveryControls } from './telegram-delivery-controls.js';
import { ServiceControl } from './service-control.js';
import { type RuntimeControlHost } from './service-contracts.js';
import { assertFixtureRoot, bindFixtureInstallation } from '../../scripts/fixture-root.mjs';
import { OfflineFixtureExecutor, FIXTURE_MODEL, allowFixtureRequest } from './offline-fixture.js';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import Database from 'better-sqlite3';
import { z } from 'zod';
import { config } from '../config/env.js';
import { normalizePublicOrigin } from '../config/http-origin.js';
import { APP_HTTP_LIMITS, PairingAttempts } from './http-limits.js';
import { MessageDraftRoutes } from './message-draft-routes.js';
import { WatchRules } from './watch-rules.js';
import { WatchIntake, type WatchReader } from './watch-intake.js';
import { WatchRoutes } from './watch-routes.js';
import { GmailWatchReader, type GmailWatchReaderOptions } from './gmail-watch-reader.js';
import { WatchAnalysis } from './watch-analysis.js';
import { AppError, AppStore } from './store.js';
import { runtimeStatus, runtimeBuildSchema, type RuntimeBuild } from './runtime-status.js';
import { PiAppExecutor, type AppExecutor } from './runtime.js';
import { AppRunService } from './runner.js';
import { APP_PROTOCOL, pairingRequestSchema } from './contracts.js';
import { AppearanceImages } from './appearance-images.js';
import { AppTasks } from './tasks.js';
import { WorkspaceAccess, stableOperationId } from './access.js';
import { WorkspaceBroker } from './workspace-broker.js';
import { ArtifactRoutes } from './artifact-routes.js';
import { VoiceWorker } from './voice.js';
import { VoiceRoutes } from './voice-routes.js';
import { LocalPcmTranscriber, type PcmTranscriber } from '../audio/pcm-transcription.js';
import { AppProviders, type ProviderWorkerOptions } from './providers.js';
import { AppConnections } from './connections.js';
import { ConnectionOperations, type ConnectionWorkerOptions } from './connection-operations.js';
import { GmailAuthorizationOperations, type GmailWorkerOptions } from './gmail-authorization.js';
import { GmailActions, type GmailActionOptions } from './gmail-actions.js';
import { ChatActions } from './chat-actions.js';
import { AppSchedules } from './schedules.js';
import { DesktopSessions } from './desktop-sessions.js';
import { OwnerDesktop } from './owner-desktop.js';
import { assertOwnerDesktopReleased, hasOwnerDesktopHold, OwnerDesktopJournal } from './owner-desktop-journal.js';
import { boundOwnerDesktop } from '../operations/owner-desktop-binding.js';
import { selectedLaunch } from '../operations/backend-selection.js';
import { DesktopWorkGate } from './desktop-work-gate.js';
import { DesktopGateway, hasExactSingleHost, hasRawHeader, hasSingleRawHeader, isDesktopViewerHttpPath } from './desktop-gateway.js';
import {
  classifyDesktopWebsockifyTransport,
  handleDesktopWebsockifyUpgrade,
  isRegisteredPinnedDesktopTransport,
  validatePrivateFixtureUnixSocketPath,
  type DesktopWebsockifyTransport,
  type PinnedHostDesktopWebsockifyTransport,
} from './desktop-websockify.js';
import { parseCanonicalOrigin, type DesktopGatewayConfig } from './desktop-gateway-policy.js';
import { loadTrustedDesktopAssets } from './desktop-assets.js';
import { desktopProcessGuard } from './desktop-processes.js';
import { startDesktopHostTransport, type StartedDesktopHostTransport } from './desktop-websockify.js';
import { readJson, send, dispatchRoutes } from './http-routing.js';
import type { RouteServices } from './route-services.js';
import { createNoticeRoutes } from './routes/notice-routes.js';
import { createChatRoutes } from './routes/chat-routes.js';
import { createEnvironmentRoutes } from './routes/environment-routes.js';
import { createServiceRoutes } from './routes/service-routes.js';
import { createCapabilityRoutes } from './routes/capability-routes.js';
import { createGmailRoutes } from './routes/gmail-routes.js';
import {
  BrowserHandoffs,
  bindBrowserTrialInstallation,
  hasBrowserHandoffLedger,
  prepareBrowserTrialRoot,
  type BrowserHandoffTrialOptions,
} from './browser-handoffs.js';
import { createIntegrationRoutes } from './routes/integration-routes.js';
import { createConnectionRoutes } from './routes/connection-routes.js';
import { createFilePeerRoutes } from './routes/file-peer-routes.js';
import { createIdentityRoutes } from './routes/identity-routes.js';
import { createScheduleRoutes } from './routes/schedule-routes.js';
import { createTaskRunRoutes } from './routes/task-run-routes.js';
import { createEventRoutes } from './routes/event-routes.js';
const tokenOf = (request: http.IncomingMessage) =>
  request.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{32,128})$/)?.[1] ?? '';

function assertDisposableDesktopRoot(root: string): void {
  const tmpRoot = fs.realpathSync(os.tmpdir());
  const resolved = path.resolve(root);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(resolved);
  } catch {
    throw new Error('Desktop trials require an existing private disposable temp root');
  }
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o777) !== 0o700 ||
      (process.getuid && stat.uid !== process.getuid())) {
    throw new Error('Desktop trials require a private 0700 disposable temp directory');
  }
  const realRoot = fs.realpathSync(resolved);
  if (realRoot === tmpRoot || !realRoot.startsWith(tmpRoot + path.sep)) {
    throw new Error('Desktop trials require a disposable directory inside os.tmpdir()');
  }
  for (const forbidden of [config.rootDir, config.codeRootDir]) {
    const resolvedForbidden = fs.existsSync(forbidden)
      ? fs.realpathSync(forbidden)
      : path.resolve(forbidden);
    if (
      realRoot === resolvedForbidden ||
      realRoot.startsWith(resolvedForbidden + path.sep) ||
      resolvedForbidden.startsWith(realRoot + path.sep)
    ) {
      throw new Error('Desktop trials cannot target configured Furby directories');
    }
  }
  const dataDir = path.join(realRoot, '.data');
  // Reject inherited symlinks before AppStore opens the fixture database.
  for (const file of [dataDir, ...['furby-assistant.db', 'furby-assistant.db-wal', 'furby-assistant.db-shm'].map(name => path.join(dataDir, name))]) {
    const entry = fs.lstatSync(file, { throwIfNoEntry: false });
    if (entry && (entry.isSymbolicLink() || (file !== dataDir && entry.nlink !== 1))) {
      throw new Error('Desktop trials require private local state');
    }
  }
  for (const inherited of ['browser-profile', 'browser-cache']) {
    try {
      fs.lstatSync(path.join(dataDir, inherited));
      throw new Error(`Desktop trials refuse inherited ${inherited} state`);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
  }
}

const desktopDriverTrialMarkerSchema = z
  .object({
    kind: z.literal('furby-browser-trial-v1'),
    trialId: z.uuid(),
    installationId: z.uuid(),
  })
  .strict();

function assertDesktopDriverTrialProvenance(root: string): {
  trialId: string;
  installationId: string;
} {
  const realRoot = fs.realpathSync(path.resolve(root));
  const dataDir = path.join(realRoot, '.data');
  let dataStat: fs.Stats;
  try {
    dataStat = fs.lstatSync(dataDir);
  } catch {
    throw new Error('Desktop driver trials require a marked disposable .data directory');
  }
  if (
    !dataStat.isDirectory() ||
    dataStat.isSymbolicLink() ||
    (dataStat.mode & 0o777) !== 0o700 ||
    (process.getuid && dataStat.uid !== process.getuid())
  ) {
    throw new Error('Desktop driver trials require a private 0700 .data directory');
  }

  const markerPath = path.join(dataDir, 'browser-trial.json');
  let markerStat: fs.Stats;
  try {
    markerStat = fs.lstatSync(markerPath);
  } catch {
    throw new Error('Desktop driver trials require an explicit browser-trial.json marker');
  }
  if (
    !markerStat.isFile() ||
    markerStat.isSymbolicLink() ||
    markerStat.nlink !== 1 ||
    (markerStat.mode & 0o077) !== 0 ||
    (process.getuid && markerStat.uid !== process.getuid()) ||
    markerStat.size === 0 ||
    markerStat.size > 2048
  ) {
    throw new Error('Desktop driver trial marker must be a private local file');
  }

  let marker: z.infer<typeof desktopDriverTrialMarkerSchema>;
  try {
    marker = desktopDriverTrialMarkerSchema.parse(
      JSON.parse(fs.readFileSync(markerPath, 'utf8')),
    );
  } catch {
    throw new Error('Desktop driver trial marker is malformed or unbound');
  }

  const dbPath = path.join(dataDir, 'furby-assistant.db');
  let dbStat: fs.Stats;
  try {
    dbStat = fs.lstatSync(dbPath);
  } catch {
    throw new Error('Desktop driver trials require an existing seeded database');
  }
  if (
    !dbStat.isFile() ||
    dbStat.isSymbolicLink() ||
    dbStat.nlink !== 1 ||
    (dbStat.mode & 0o077) !== 0 ||
    (process.getuid && dbStat.uid !== process.getuid())
  ) {
    throw new Error('Desktop driver trial database must be a private local file');
  }

  // This test always closes its tiny, newly seeded store before starting. Never
  // open a live or unrecovered DB, even read-only (SQLite can create sidecars).
  if (dbStat.size < 100 || dbStat.size > 16 * 1024 * 1024 ||
      ['-wal', '-shm', '-journal'].some(suffix =>
        fs.lstatSync(dbPath + suffix, { throwIfNoEntry: false }) !== undefined)) {
    throw new Error('Desktop driver trials require a closed, clean fixture database');
  }
  let probe: Database.Database | undefined;
  try {
    const copy = fs.readFileSync(dbPath);
    // SQLite deserialization requires rollback mode. Only change the journal
    // version bytes of the private in-memory copy, never the fixture on disk.
    if (copy[18] === 2 && copy[19] === 2) copy[18] = copy[19] = 1;
    probe = new Database(copy);
    probe.pragma('query_only = ON');
    probe.pragma('temp_store = MEMORY');
    const rows = probe
      .prepare('SELECT id FROM app_installation LIMIT 2')
      .all() as Array<{ id: string }>;
    if (rows.length !== 1 || rows[0]?.id !== marker.installationId) {
      throw new Error('Desktop driver trial marker does not match database installation');
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Desktop driver trial')) {
      throw err;
    }
    throw new Error('Desktop driver trial database provenance verification failed');
  } finally {
    probe?.close();
  }

  return { trialId: marker.trialId, installationId: marker.installationId };
}

interface MountedDesktopGatewaySpec {
  readonly enabled?: boolean;
  readonly config?: DesktopGatewayConfig | null;
  readonly assets?: ReadonlyMap<string, Uint8Array>;
  readonly createGatewayForTest?: (sessions: DesktopSessions) => DesktopGateway;
  readonly restrictRoutesForTest?: boolean;
  readonly onViewerHttpForTest?: (status: number, isAsset: boolean) => void;
  readonly onUpgradeForTest?: () => void;
  readonly streamReady?: () => boolean;
  readonly websockify?: DesktopWebsockifyTransport;
}

interface MountedDesktopGateway {
  readonly gateway: DesktopGateway;
  readonly transport: DesktopWebsockifyTransport | undefined;
  readonly hasReadyGate: boolean;
  readonly restrictRoutes: boolean;
  readonly onViewerHttp?: (status: number, isAsset: boolean) => void;
  /** Full control-plane & HTTP readiness (validates live transport custody/pin after probe). */
  readonly isReady: () => boolean;
  readonly streamLive: () => boolean;
  readonly handleUpgrade: (
    request: http.IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ) => void;
}

function createDisplayEpochGate(
  displayStatus: BrowserIsolationDisplayStatus | undefined,
  required: boolean,
): {
  readonly hasValidHandle: boolean;
  readonly isLive: () => boolean;
} {
  const enforced = required || displayStatus !== undefined;
  if (!enforced) {
    return { hasValidHandle: true, isLive: () => true };
  }
  const valid =
    displayStatus !== null &&
    typeof displayStatus === 'object' &&
    typeof displayStatus.isDisplayEpochActive === 'function' &&
    typeof displayStatus.isDisplayEpochLatchedUnavailable === 'function';
  let latchedLost = !valid;
  const isLive = (): boolean => {
    if (latchedLost || !displayStatus) return false;
    try {
      const active = displayStatus.isDisplayEpochActive() === true;
      const notLatched = displayStatus.isDisplayEpochLatchedUnavailable() === false;
      if (!active || !notLatched) {
        latchedLost = true;
        return false;
      }
      return true;
    } catch {
      latchedLost = true;
      return false;
    }
  };
  return { hasValidHandle: valid, isLive };
}

/**
 * Single default-off internal mounted desktop gateway path for gateway creation,
 * registry-verified transport binding, readiness gates, display epoch gating, and
 * RFC 6455 upgrade dispatch.
 *
 * Transport binding uses desktop-websockify module registry identity (never duck typing):
 * - Denied virtual transports fail closed in all contexts.
 * - Production host mounts (disposableRoot === undefined) accept ONLY production_pinned_host
 *   and require the browser display epoch for task-linked sessions. Owner-only
 *   sessions instead require the pinned real Wayland socket and owned pair.
 * - Disposable mounts (disposableRoot !== undefined) accept private_fixture_pinned_test (by
 *   exact object identity) or plain_fixture (snapshotting canonical socketPath + confirmNoClients
 *   so later caller mutation/callback swap cannot alter mounted behavior); production_pinned_host
 *   is rejected in disposable context. Headless disposable trials do not require displayStatus;
 *   display-backed fixtures fail closed permanently once displayStatus expires, latches, or throws.
 * - ONLY genuine registered pinned transports use the no-stat per-chunk stream readiness path;
 *   plain fixture transports retain full live validation per chunk.
 */
function mountDesktopGateway(options: {
  readonly desktopTrial: DesktopSessions | OwnerDesktop | undefined;
  readonly spec: MountedDesktopGatewaySpec | undefined;
  readonly disposableRoot: string | undefined;
  readonly displayStatus: BrowserIsolationDisplayStatus | undefined;
  readonly isStoppedOrQuiescing: () => boolean;
  readonly maxRawHeaders: number;
  readonly onFactoryError: () => void;
}): MountedDesktopGateway | undefined {
  const { desktopTrial, spec, disposableRoot, isStoppedOrQuiescing, maxRawHeaders } = options;
  if (!desktopTrial || !spec) return undefined;

  const gateway: DesktopGateway = (() => {
    if (spec.createGatewayForTest !== undefined) {
      if (spec.enabled !== true) {
        return new DesktopGateway({ enabled: false });
      }
      if (!(desktopTrial instanceof DesktopSessions) || typeof spec.createGatewayForTest !== 'function') {
        options.onFactoryError();
        throw new Error('Desktop gateway factory must be a function');
      }
      let created: DesktopGateway;
      try {
        created = spec.createGatewayForTest(desktopTrial);
      } catch (err) {
        options.onFactoryError();
        throw err;
      }
      if (!(created instanceof DesktopGateway)) {
        options.onFactoryError();
        throw new Error('Desktop gateway factory must return a DesktopGateway');
      }
      return created;
    }
    return new DesktopGateway({
      enabled: spec.enabled,
      config: spec.config,
      sessions: desktopTrial,
      assets: spec.assets,
    });
  })();

  const rawTransport = spec.websockify;
  let transport: DesktopWebsockifyTransport | undefined;
  let pinnedTransport: PinnedHostDesktopWebsockifyTransport | undefined;

  if (rawTransport && typeof rawTransport.confirmNoClients === 'function') {
    const kind = classifyDesktopWebsockifyTransport(rawTransport);
    if (kind === 'virtual_denied_test') {
      transport = undefined;
    } else if (disposableRoot === undefined) {
      if (
        kind === 'production_pinned_host' &&
        isRegisteredPinnedDesktopTransport(rawTransport)
      ) {
        transport = rawTransport;
        pinnedTransport = rawTransport;
      }
    } else if (kind === 'private_fixture_pinned_test') {
      const validated = validatePrivateFixtureUnixSocketPath(
        rawTransport.socketPath,
        disposableRoot,
        false,
      );
      if (
        validated === rawTransport.socketPath &&
        isRegisteredPinnedDesktopTransport(rawTransport)
      ) {
        transport = rawTransport;
        pinnedTransport = rawTransport;
      }
    } else if (kind === 'plain_fixture') {
      const validated = validatePrivateFixtureUnixSocketPath(
        rawTransport.socketPath,
        disposableRoot,
        false,
      );
      if (validated) {
        // Snapshot immutable canonical path + callback so later caller mutation cannot affect runtime.
        transport = Object.freeze({
          socketPath: validated,
          confirmNoClients: rawTransport.confirmNoClients,
        });
      }
    }
  }

  const readinessProbe = spec.streamReady;
  // No synthetic display epoch. A production owner mount can only use the
  // zero-argument host factory's registry entry. Its full isReady() checks
  // the pinned Wayland socket, directory chain, executables and live children.
  const ownerHost = disposableRoot === undefined && desktopTrial instanceof OwnerDesktop;
  if (ownerHost && (!pinnedTransport || options.displayStatus !== undefined ||
      spec.restrictRoutesForTest || spec.onViewerHttpForTest || spec.onUpgradeForTest))
    throw Error('Owner desktop requires the private workstation transport');
  const displayGate = ownerHost && pinnedTransport
    ? { hasValidHandle: true, isLive: () => pinnedTransport.isDrifted() === false }
    : createDisplayEpochGate(options.displayStatus, disposableRoot === undefined);
  const hasReadyGate = Boolean(
    transport && typeof readinessProbe === 'function' && displayGate.hasValidHandle,
  );
  const safeProbe = (): boolean => {
    if (typeof readinessProbe !== 'function') return false;
    try {
      return readinessProbe() === true;
    } catch {
      return false;
    }
  };

  const isReady = (): boolean => {
    if (!hasReadyGate || !transport) return false;
    // Run external readiness probe BEFORE final custody/drift/display/lifecycle checks so
    // probe-caused drift or display loss is caught immediately and latched permanently.
    const probeOk = safeProbe();
    if (pinnedTransport) {
      let pinOk = false;
      try {
        pinOk = pinnedTransport.isReady() === true;
      } catch {
        pinOk = false;
      }
      const displayOk = displayGate.isLive();
      if (!displayOk || !pinOk || !probeOk || isStoppedOrQuiescing() || !gateway.isActive) {
        return false;
      }
      if (
        disposableRoot !== undefined &&
        validatePrivateFixtureUnixSocketPath(
          pinnedTransport.socketPath,
          disposableRoot,
          true,
        ) !== pinnedTransport.socketPath
      ) {
        return false;
      }
      // Final synchronous display check after all callbacks and path checks.
      return displayGate.isLive() && !isStoppedOrQuiescing() && gateway.isActive;
    }
    const pathOk =
      disposableRoot !== undefined &&
      Boolean(
        validatePrivateFixtureUnixSocketPath(
          transport.socketPath,
          disposableRoot,
          true,
        ),
      );
    // Final synchronous display check after probe and fixture path validation.
    const displayOk = displayGate.isLive();
    return displayOk && pathOk && probeOk && !isStoppedOrQuiescing() && gateway.isActive;
  };

  // No-stat per-chunk readiness used ONLY for genuine registered pinned transports.
  // Plain fixture transports pass full `isReady` into handleDesktopWebsockifyUpgrade.
  const isPinnedStreamReadyNoStat = (): boolean => {
    if (!hasReadyGate || !pinnedTransport) return false;
    const probeOk = safeProbe();
    let notDrifted = false;
    try {
      notDrifted = pinnedTransport.isDrifted() !== true;
    } catch {
      notDrifted = false;
    }
    // Final synchronous display check after callbacks (pure in-memory + monotonic clock, no fs stat).
    const displayOk = displayGate.isLive();
    return displayOk && probeOk && notDrifted && !isStoppedOrQuiescing() && gateway.isActive;
  };

  const onUpgrade = spec.onUpgradeForTest;
  return {
    gateway,
    transport,
    hasReadyGate,
    restrictRoutes: spec.restrictRoutesForTest === true,
    onViewerHttp: spec.onViewerHttpForTest,
    isReady,
    streamLive: pinnedTransport ? isPinnedStreamReadyNoStat : isReady,
    handleUpgrade(request, socket, head) {
      onUpgrade?.();
      handleDesktopWebsockifyUpgrade(request, socket, head, {
        gateway,
        disposableRoot,
        transport,
        isReady: pinnedTransport ? isPinnedStreamReadyNoStat : isReady,
        isStoppedOrQuiescing,
        maxRawHeaders,
      });
    },
  };
}

async function readDesktopControl(request: http.IncomingMessage) {
  if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(request.headers['content-type'] ?? '') ||
      hasRawHeader(request.rawHeaders, 'transfer-encoding') || hasRawHeader(request.rawHeaders, 'content-encoding'))
    throw new AppError(400, 'Invalid desktop control headers');
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > 4096) throw new AppError(413, 'Desktop request too large');
    chunks.push(chunk);
  }
  try {
    return parseStrictIsolationJsonObject(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)), 'desktop control');
  } catch {
    throw new AppError(400, 'Invalid desktop control JSON');
  }
}

export async function startAppServer(options: {
  root: string;
  host: string;
  port: number;
  sharedTelegram?: SharedTelegramOptions;
  /** true is the legacy browser-epoch host. Independent access requires a selected release binding. */
  desktopHost?: true | ReturnType<typeof boundOwnerDesktop>;
  offlineFixture?: boolean;
  /** Only for the isolated test executor. */
  desktopSessionsForTest?: {
    now?: () => number;
    /** Standalone owner protocol on a fresh, restricted loopback fixture only. */
    ownerOnly?: true;
    gatewayReady?: () => boolean;
    gateway?: {
      enabled?: boolean;
      config?: DesktopGatewayConfig | null;
      assets?: ReadonlyMap<string, Uint8Array>;
      /** Test-fixture-only hook to inject an exact loopback DesktopGateway subclass without relaxing canonical DNS policy. */
      createGatewayForTest?: (sessions: DesktopSessions) => DesktopGateway;
      /** Test-fixture-only route restriction limiting HTTP to desktop viewer, strict /v1/capabilities, and /v1/desktop/* controls. */
      restrictRoutesForTest?: boolean;
      /** Test-fixture-only diagnostic observers (status and boolean asset flag only; no raw requests, URLs, secrets, or payloads). */
      onViewerHttpForTest?: (status: number, isAsset: boolean) => void;
      onUpgradeForTest?: () => void;
      streamReady?: () => boolean;
      websockify?: DesktopWebsockifyTransport;
    };
  };
  browserHandoffsForTest?: true | BrowserHandoffTrialOptions;
  /** Main-service browser handoff configuration (defaults to env config; off unless hardened launcher & admin grant verify). */
  browserHandoff?: {
    enabled?: boolean;
    designatedDeviceId?: string;
    /** In-memory driver port permitted only for isolated test executors; zero production test overrides exist. */
    driverForTest?: BrowserIsolationDriver;
    /** Test-only local HTTPS fixture allowlist; accepted strictly alongside driverForTest on loopback executors. */
    allowLocalFixtureOriginsForTest?: readonly string[];
  };
  runtimeControl?: RuntimeControlHost;
  installRoot?: string;
  runtimeBuild?: RuntimeBuild;
  executor?: AppExecutor;
  defaultModel?: string;
  clock?: () => number;
  transcriber?: PcmTranscriber;
  providerWorker?: ProviderWorkerOptions;
  connectionWorker?: ConnectionWorkerOptions;
  gmailWorker?: GmailWorkerOptions;
  gmailActions?: GmailActionOptions;
  publicOrigin?: string;
  watchIntakeEnabled?: boolean;
  watchReader?: WatchReader;
  gmailWatch?: GmailWatchReaderOptions;
}) {
  const fixture = options.offlineFixture === true;
  // Snapshot browserHandoff once before all test-only guards and any await so
  // caller mutation can never swap driverForTest, displayStatus, fixture origins,
  // or the test vs production verification branch.
  const browserHandoffOpt = options.browserHandoff;
  const requested = options.desktopHost;
  const ownerBinding = requested && requested !== true ? Object.freeze({ ...requested }) : undefined;
  const hostRequested = requested === true || !!ownerBinding;
  if (hostRequested && (fixture || options.desktopSessionsForTest || options.browserHandoffsForTest ||
      browserHandoffOpt || options.executor || options.clock || options.publicOrigin !== undefined))
    throw new Error('Host desktop cannot be combined with fixtures or overrides');
  if (ownerBinding && (!options.installRoot || options.host !== '127.0.0.1' ||
      options.root !== config.rootDir || options.port !== ownerBinding.port ||
      options.runtimeBuild?.stateGeneration !== 10 || options.runtimeBuild.manifestSha256 !== ownerBinding.manifestSha256 ||
      config.appPublicOrigin !== ownerBinding.origin || options.providerWorker || options.connectionWorker ||
      options.gmailWorker || options.gmailActions || options.transcriber || options.watchReader || options.gmailWatch))
    throw Error('Invalid owner desktop host');
  const hostOrigin = requested === true && process.platform === 'linux' && options.host === '127.0.0.1' &&
      options.root === config.rootDir && config.browserHandoffEnabled
    ? parseCanonicalOrigin(config.appPublicOrigin) : undefined;
  const suppliedMainHandoffEnabled = browserHandoffOpt?.enabled === true;
  const suppliedDesignatedDeviceId = browserHandoffOpt?.designatedDeviceId;
  const suppliedDriverForTest = browserHandoffOpt?.driverForTest;
  const suppliedAllowLocalFixtureOriginsForTest =
    browserHandoffOpt?.allowLocalFixtureOriginsForTest !== undefined
      ? [...browserHandoffOpt.allowLocalFixtureOriginsForTest]
      : undefined;
  if (options.browserHandoffsForTest && browserHandoffOpt) {
    throw new Error('Cannot mix browserHandoffsForTest with browserHandoff configuration');
  }
  const desktopDriverForTest = Boolean(
    suppliedMainHandoffEnabled && suppliedDriverForTest,
  );
  const ownerTrial = options.desktopSessionsForTest?.ownerOnly === true;
  if (options.desktopSessionsForTest) {
    if (
      options.port !== 0 ||
      options.host !== '127.0.0.1' ||
      fixture ||
      !options.executor ||
      options.sharedTelegram ||
      options.runtimeControl ||
      options.installRoot ||
      options.publicOrigin ||
      options.watchIntakeEnabled ||
      config.browserHandoffEnabled ||
      config.appPublicOrigin ||
      config.appGmailWatchEnabled ||
      options.providerWorker || options.connectionWorker || options.gmailWorker ||
      options.gmailActions || options.transcriber || options.watchReader || options.gmailWatch ||
      (!ownerTrial && !options.browserHandoffsForTest && !desktopDriverForTest)
    ) {
      throw new Error(
        'Desktop trials require an ephemeral loopback isolated browser test server',
      );
    }
    if (options.desktopSessionsForTest.gateway && options.desktopSessionsForTest.gatewayReady) {
      throw new Error('Cannot mix external gatewayReady with mounted desktop gateway');
    }
    assertDisposableDesktopRoot(options.root);
    if (ownerTrial) {
      const gateway = options.desktopSessionsForTest.gateway;
      if (options.browserHandoffsForTest || browserHandoffOpt || options.runtimeBuild ||
          gateway?.restrictRoutesForTest !== true || gateway.createGatewayForTest ||
          classifyDesktopWebsockifyTransport(gateway.websockify) !== 'private_fixture_pinned_test' ||
          fs.existsSync(path.join(options.root, '.data')))
        throw new Error('Owner desktop trials require a fresh restricted pinned fixture');
    }
  }
  const desktopDriverMarker =
    options.desktopSessionsForTest && desktopDriverForTest
      ? assertDesktopDriverTrialProvenance(options.root)
      : undefined;
  if (
    options.browserHandoffsForTest &&
    (fixture ||
      options.host !== '127.0.0.1' ||
      !options.executor ||
      options.sharedTelegram ||
      options.runtimeControl ||
      options.installRoot ||
      options.publicOrigin ||
      options.watchIntakeEnabled ||
      config.browserHandoffEnabled)
  )
    throw new Error('Browser handoff qualification requires a dedicated loopback executor');
  if (suppliedAllowLocalFixtureOriginsForTest && !suppliedDriverForTest) {
    throw new Error('Local fixture browser origins require an isolated test driver');
  }
  if (
    suppliedDriverForTest &&
    (options.host !== '127.0.0.1' ||
      options.installRoot ||
      options.runtimeControl ||
      options.publicOrigin ||
      options.sharedTelegram ||
      options.watchIntakeEnabled ||
      !options.executor)
  ) {
    throw new Error('In-memory isolation driver is restricted to isolated test executors');
  }
  const trialOpts =
    options.browserHandoffsForTest === true
      ? {}
      : options.browserHandoffsForTest;
  const preparedTrial = trialOpts ? prepareBrowserTrialRoot(options.root) : undefined;
  const mainHandoffSpec =
    !fixture && !preparedTrial
      ? (browserHandoffOpt
          ? {
              enabled: suppliedMainHandoffEnabled,
              designatedDeviceId: suppliedDesignatedDeviceId,
              driverForTest: suppliedDriverForTest,
              allowLocalFixtureOriginsForTest: suppliedAllowLocalFixtureOriginsForTest,
            }
          : config.browserHandoffEnabled
            ? {
                enabled: true,
                designatedDeviceId: config.browserHandoffDeviceId,
                driverForTest: undefined,
                allowLocalFixtureOriginsForTest: undefined,
              }
            : undefined)
      : undefined;
  if (fixture) {
    assertFixtureRoot(options.root);
    if (
      options.host !== '127.0.0.1' ||
      options.executor ||
      options.publicOrigin ||
      options.watchIntakeEnabled ||
      options.installRoot ||
      options.providerWorker ||
      options.connectionWorker ||
      options.gmailWorker ||
      options.gmailActions ||
      options.transcriber ||
      options.watchReader ||
      options.gmailWatch ||
      options.runtimeControl ||
      options.sharedTelegram
    )
      throw Error(
        'Offline fixtures require the fixed loopback executor and no public route/intake.',
      );
  }
  const startedAt = new Date().toISOString(),
    runtimeBuild = options.runtimeBuild ? runtimeBuildSchema.parse(options.runtimeBuild) : null;
  const publicOrigin =
    options.publicOrigin === undefined
      ? config.appPublicOrigin
      : normalizePublicOrigin(options.publicOrigin);
  // One shared barrier for the runner, background effects and the desktop viewer.
  const sealedReader = !fixture && !!options.installRoot && runtimeBuild?.stateGeneration === 10;
  const desktopWork = ownerTrial || sealedReader ? new DesktopWorkGate() : undefined;
  let restoreOwner = false;
  const store = new AppStore(
    options.root,
    fixture ? FIXTURE_MODEL : (options.defaultModel ?? config.defaultModel),
    {
      clock: options.clock,
      desktopWork,
      installRoot: fixture
        ? options.root
        : (options.installRoot ?? (options.executor ? options.root : config.codeRootDir)),
    },
  );
  try {
    if (!desktopWork) assertOwnerDesktopReleased(store);
    else restoreOwner = hasOwnerDesktopHold(store);
    if (ownerBinding) {
      const selected = selectedLaunch(store.root);
      const verified = boundOwnerDesktop({
        platform: process.platform, port: selected.launch.port, selected: true,
        installationId: store.installationId, manifestSha256: selected.candidate.manifestSha256,
        generation: runtimeBuild!.stateGeneration,
      }, process.env);
      if (!verified || verified.origin !== ownerBinding.origin || verified.port !== ownerBinding.port ||
          verified.installationId !== ownerBinding.installationId || verified.manifestSha256 !== ownerBinding.manifestSha256)
        throw Error('Owner desktop registration changed');
    }
    requireBackendGeneration(store.root, store.installationId, 6);
  } catch (error) {
    store.close();
    throw error;
  }
  if (fixture)
    try {
      bindFixtureInstallation(options.root, store.installationId);
    } catch (error) {
      store.close();
      throw error;
    }
  try {
    store.attention.reconcileWatchReviews();
    store.attention.reconcileTaskQuestions();
  } catch (error) {
    store.close();
    throw error;
  }
  store.minionDeletions.recoverPending();
  const gmailAuthorization = new GmailAuthorizationOperations(store, options.gmailWorker);
  const gmailActions = new GmailActions(store, store.gmailDrafts, {
    ...options.gmailActions,
    available: () => !gmailAuthorization.busy() && options.gmailActions?.available?.() !== false,
  });
  const messageDraftRoutes = new MessageDraftRoutes(store, gmailActions);
  const watchEnabled = !fixture && (options.watchIntakeEnabled ?? config.appGmailWatchEnabled);
  // Composio-connected Gmail inboxes use the same watch intake as Google CLI accounts (plain code, no model).
  const ownerComposio = { owner: true, grants: [] };
  const composioWatchReader = new ComposioGmailWatchReader(
    store,
    () =>
      integrations
        ? {
            accounts: (signal) => integrations.sdk.accounts(ownerComposio, 'gmail', signal),
            execute: (tool, args, account, signal) =>
              integrations.sdk.execute(ownerComposio, tool, args, account, signal),
          }
        : undefined,
    options.clock,
  );
  const watchReader: WatchReader =
    options.watchReader ??
    new RoutedWatchReader(
      new GmailWatchReader({
        ...options.gmailWatch,
        available: () => !gmailAuthorization.busy() && options.gmailWatch?.available?.() !== false,
      }),
      composioWatchReader,
      options.clock,
    );
  const watchRules = new WatchRules(
    store,
    (account) => watchReader.accountRevision(account),
    options.clock,
    () => watchEnabled,
    () => executor.models?.() ?? Promise.resolve([]),
  );
  const watchIntake = new WatchIntake(store, watchReader, options.clock),
    watchRoutes = new WatchRoutes(store, watchRules);
  const access = new WorkspaceAccess(store);
  const broker = new WorkspaceBroker(store, access);
  broker.recover();
  const tasks = new AppTasks(store, () => executor.models?.() ?? Promise.resolve([]));
  if (preparedTrial) {
    try {
      bindBrowserTrialInstallation(options.root, store.installationId);
    } catch (error) {
      store.close();
      throw error;
    }
  }
  if (desktopDriverMarker) {
    if (store.installationId !== desktopDriverMarker.installationId) {
      store.close();
      throw new Error('Desktop driver trial installation changed during startup');
    }
    try {
      bindBrowserTrialInstallation(
        options.root,
        desktopDriverMarker.trialId,
        store.installationId,
      );
    } catch (error) {
      store.close();
      throw error;
    }
  }
  let verifiedMainHandoff:
    | {
        trialId: string;
        deviceId: string;
        driver: BrowserIsolationDriver;
        displayStatus: BrowserIsolationDisplayStatus | undefined;
        isTestDriver: boolean;
      }
    | undefined;
  if (mainHandoffSpec?.enabled) {
    try {
      const devId = mainHandoffSpec.designatedDeviceId;
      if (!devId) throw new Error('missing-designated-device-id');
      const dev = store.device(devId);
      const nowMs = (options.clock ?? Date.now)();
      if (dev.status !== 'active' || dev.expiresAt <= nowMs) {
        throw new Error('designated-device-not-active');
      }
      const testDriver = mainHandoffSpec.driverForTest;
      if (testDriver) {
        if (testDriver.designatedDeviceId !== devId) {
          throw new Error('driver-device-mismatch');
        }
        // Snapshot displayStatus from the snapshotted testDriver BEFORE awaiting policy check.
        const testDisplayStatus = testDriver.displayStatus;
        await testDriver.assertPolicyCurrent();
        verifiedMainHandoff = {
          trialId: `main-owner:${devId}`,
          deviceId: devId,
          driver: testDriver,
          displayStatus: testDisplayStatus,
          isTestDriver: true,
        };
      } else {
        // Production path: ONLY the hardened zero-arg launcher + root-owned grant/policy can enable main handoff.
        // Note: canonical runtime python path remains validated via browserRuntimePaths when local runtime is inspected.
        void browserRuntimePaths;
        const driver = await createVerifiedProductionIsolationDriver({
          installationId: store.installationId,
          expectedDeviceId: devId,
          mainStateRoot: options.root,
          releaseWorkerScriptPath: path.join(config.codeRootDir, 'scripts/camoufox-worker.py'),
        });
        verifiedMainHandoff = {
          trialId: `main-owner:${devId}`,
          deviceId: devId,
          driver,
          displayStatus: driver.displayStatus,
          isTestDriver: false,
        };
      }
    } catch (err) {
      logEvent('warn', 'browser.handoff.disabled', {
        reason:
          err instanceof Error && !err.message.includes('\n') && err.message.length <= 80
            ? err.message
            : 'isolation-grant-or-launcher-unavailable',
      });
    }
  }
  const requiresProductionIsolation = Boolean(
    !preparedTrial &&
      (options.installRoot ||
        options.runtimeControl ||
        options.publicOrigin ||
        mainHandoffSpec ||
        hasBrowserHandoffLedger(store.db)),
  );
  const browser = fixture
    ? undefined
    : new CompanionBrowser(
        store,
        undefined,
        preparedTrial
          ? {
              trialId: preparedTrial.trialId,
              testOnlyCompanionHarness: true,
              syntheticCaCertPath: trialOpts?.syntheticCaCertPath,
              allowLocalFixtureOrigins: trialOpts?.allowLocalFixtureOrigins,
            }
          : verifiedMainHandoff
            ? {
                trialId: verifiedMainHandoff.trialId,
                isolationDriver: verifiedMainHandoff.driver,
                requiresVerifiedIsolation: true,
                ...(verifiedMainHandoff.isTestDriver && mainHandoffSpec?.allowLocalFixtureOriginsForTest
                  ? { allowLocalFixtureOrigins: mainHandoffSpec.allowLocalFixtureOriginsForTest }
                  : {}),
              }
            : requiresProductionIsolation
              ? {
                  trialId: 'unverified-production-disabled',
                  requiresVerifiedIsolation: true,
                }
              : undefined,
      );
  if (browser && preparedTrial) {
    try {
      store.browserHandoffs = new BrowserHandoffs(
        store,
        browser,
        preparedTrial.trialId,
        options.clock,
        trialOpts?.designatedDeviceId,
        true,
        true, // Disposable prepared trials only; never inferred from a client request.
      );
    } catch (error) {
      store.close();
      throw error;
    }
  } else if (browser && verifiedMainHandoff) {
    try {
      store.browserHandoffs = new BrowserHandoffs(
        store,
        browser,
        verifiedMainHandoff.trialId,
        options.clock,
        verifiedMainHandoff.deviceId,
        true,
      );
    } catch (error) {
      logEvent('warn', 'browser.handoff.disabled', {
        reason: error instanceof Error ? error.message : 'custody-binding-failed',
      });
      if (hasBrowserHandoffLedger(store.db)) {
        store.browserHandoffs = new BrowserHandoffs(
          store,
          browser,
          'unexposed-trial-ledger',
          options.clock,
          undefined,
          false,
        );
      }
    }
  } else if (browser && hasBrowserHandoffLedger(store.db)) {
    try {
      store.browserHandoffs = new BrowserHandoffs(
        store,
        browser,
        'unexposed-trial-ledger',
        options.clock,
        undefined,
        false,
      );
    } catch (error) {
      store.close();
      throw error;
    }
  }
  const productionDriver = !restoreOwner && hostOrigin && verifiedMainHandoff?.isTestDriver === false &&
      verifiedMainHandoff.displayStatus && verifiedMainHandoff.driver.observeDisplay
    ? verifiedMainHandoff.driver : undefined;
  const verifiedDesktopSource = Boolean(
    options.desktopSessionsForTest && (preparedTrial || verifiedMainHandoff?.isTestDriver === true),
  );
  let desktopTrial: DesktopSessions | undefined =
    (productionDriver || verifiedDesktopSource) &&
    browser &&
    store.browserHandoffs?.exposed
      ? new DesktopSessions(
          browser,
          store.browserHandoffs,
          (id) => {
            runner.cancel(id);
          },
          options.desktopSessionsForTest?.now,
          productionDriver ? () => observation?.alive() === true && host?.transport.isDrifted() === false : undefined,
        )
      : undefined;
  let ownerProcesses: ((streaming: boolean) => boolean) | undefined;
  let ownerDesktop: OwnerDesktop | undefined;
  try {
    if ((ownerBinding || ownerTrial || restoreOwner) && desktopWork && browser && !desktopTrial) {
      ownerDesktop = await OwnerDesktop.create({
        journal: new OwnerDesktopJournal(store),
        now: options.desktopSessionsForTest?.now,
        pairedOwner(device) {
          const row = store.device(device);
          return row.status === 'active' && row.expiresAt > Date.now();
        },
        hostLive: (): boolean => !stopped && !quiescing &&
          mountedDesktop?.streamLive() === true,
        confirmEmpty: async (): Promise<boolean> =>
          mountedDesktop?.isReady() === true && await mountedDesktop.transport?.confirmNoClients() === true,
        processesIdle: ownerBinding ? streaming => ownerProcesses?.(streaming) === true : undefined,
        pause: authorize => desktopWork.pause(browser, authorize),
      });
    }
    if (restoreOwner && (!ownerDesktop || !desktopWork?.blocked)) throw Error('Owner desktop pause unavailable');
  } catch (error) {
    store.close();
    throw error;
  }
  if (options.desktopSessionsForTest && !(ownerTrial ? ownerDesktop : desktopTrial)) {
    store.close();
    throw new Error('Desktop trials require a verified browser handoff session');
  }
  let mountedDesktop: MountedDesktopGateway | undefined = mountDesktopGateway({
    desktopTrial: ownerDesktop ?? desktopTrial,
    spec: (ownerDesktop || desktopTrial) ? options.desktopSessionsForTest?.gateway : undefined,
    disposableRoot: options.desktopSessionsForTest ? options.root : undefined,
    displayStatus: verifiedMainHandoff?.displayStatus,
    isStoppedOrQuiescing: () => stopped || quiescing,
    maxRawHeaders: APP_HTTP_LIMITS.headers * 2,
    onFactoryError: () => {
      store.close();
    },
  });
  let desktopGateway = mountedDesktop?.gateway;
  let host: StartedDesktopHostTransport | undefined;
  let observation: Awaited<ReturnType<NonNullable<BrowserIsolationDriver['observeDisplay']>>> | undefined;
  let hostMonitor: NodeJS.Timeout | undefined;
  const closeDesktopHost = async () => {
    clearInterval(hostMonitor);
    const closed = await Promise.allSettled([host?.stop(), observation?.stop()]);
    if (closed.some((result) => result.status === 'rejected')) throw new Error('Desktop shutdown unconfirmed');
  };
  const restrictDesktopRoutes = Boolean(mountedDesktop?.restrictRoutes);
  const onDesktopViewerHttp = mountedDesktop?.onViewerHttp;
  const browserStorage = browser ? new BrowserStorage(store, browser) : undefined;
  const browserRoutes =
    browser && browserStorage ? new BrowserRoutes(store, browser, browserStorage) : undefined;
  const executor: AppExecutor = fixture
    ? new OfflineFixtureExecutor()
    : (options.executor ?? new PiAppExecutor(store, tasks, access, broker, browser));
  store.ruleDrafts.configure({
    schedules: { control: (...args) => schedules.control(...args) },
    models: () => executor.models?.() ?? Promise.resolve([]),
    gmail: () => withComposioGmail(gmailAuthorization.catalog(), composioWatchReader.accounts()),
    watchEnabled: () => watchEnabled,
    timeZone: config.assistantTimezone,
    rules: watchRules,
  });
  const providers = executor.providerRuntime
    ? new AppProviders(store, () => executor.providerRuntime!(), options.providerWorker)
    : undefined;
  const connections = executor.setConnections ? new AppConnections(store) : undefined;
  const connectionOperations = connections
    ? new ConnectionOperations(connections, options.connectionWorker)
    : undefined;
  if (connections) executor.setConnections!(connections);
  const plugins = !fixture ? new PluginCatalog(store.root) : undefined;
  const integrations =
    connections && !fixture ? new ComposioIntegrations(store, connections) : undefined;
  if (integrations) executor.setIntegrations?.(integrations);
  store.messageDrafts.setReceiptHandler((runId, raw) =>
    gmailActions.completeAgentAction(runId, raw),
  );
  gmailActions.configureRuntime({
    stopAgent: (runId) => runner.cancel(runId),
    composio: integrations
      ? {
          connectedAccount: (account) => composioWatchReader.connectedAccount(account),
          refresh: (signal) => composioWatchReader.refresh(signal),
          send: async (connectedAccountId, content, signal, beforeExecute) => {
            const raw: any = await integrations.sdk.execute(
              ownerComposio,
              'GMAIL_SEND_EMAIL',
              {
                user_id: 'me',
                recipient_email: content.to[0],
                ...(content.to.length > 1 ? { extra_recipients: content.to.slice(1) } : {}),
                ...(content.cc.length ? { cc: content.cc } : {}),
                ...(content.bcc.length ? { bcc: content.bcc } : {}),
                subject: content.subject,
                body: content.body,
                is_html: false,
              },
              connectedAccountId,
              signal,
              beforeExecute,
            );
            return sendReceipt(raw);
          },
          verify: (connectedAccountId, messageId, signal, beforeExecute) =>
            integrations.sdk.execute(
              ownerComposio,
              'GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID',
              { user_id: 'me', message_id: messageId, format: 'full' },
              connectedAccountId,
              signal,
              beforeExecute,
            ),
        }
      : undefined,
    onAgentApproved: (draft, actionId) => {
      const prompt = [
        `Owner approved Message Card ${draft.id} (revision ${draft.revision}, actionId ${actionId}).`,
        `Channel: ${draft.content.channelLabel} (${draft.content.channel})`,
        ...(draft.content.account ? [`Account: ${draft.content.account}`] : []),
        `Recipients: ${draft.content.to.join(', ')}`,
        ...(draft.content.cc.length ? [`CC: ${draft.content.cc.join(', ')}`] : []),
        ...(draft.content.bcc.length ? [`BCC: ${draft.content.bcc.join(', ')}`] : []),
        ...(draft.content.subject ? [`Subject: ${draft.content.subject}`] : []),
        `Approved exact body:\n${draft.content.body}`,
        `Send this exact approved message now on ${draft.content.channelLabel} without modifying recipients or text, then call furby_message_draft_receipt with actionId="${actionId}" and status="accepted" (or status="failed" with a brief note if sending could not be completed).`,
      ].join('\n');
      const key = stableOperationId('message-agent-dispatch:' + actionId);
      const fallbackThread = store.agent(draft.source.agentId).mainThreadId;
      return store.resumeTaskFromOwnerGate(draft.source.threadId, prompt, key, {
        fallbackThreadId: fallbackThread,
      })?.run.id;
    },
  });
  const chatActions = new ChatActions(store, integrations, connections);
  const runner = new AppRunService(store, executor, tasks);
  const schedules = new AppSchedules(
    store,
    tasks,
    () => executor.models?.() ?? Promise.resolve([]),
    (id) => runner.cancel(id),
  );
  const watchAnalysis = new WatchAnalysis(
    store,
    tasks,
    () => executor.models?.() ?? Promise.resolve([]),
    (account) => watchReader.accountRevision(account),
    () => watchEnabled,
  );
  const triggerHandoffs = new TriggerHandoffService(
    store,
    tasks,
    () => executor.models?.() ?? Promise.resolve([]),
    (account) => watchReader.accountRevision(account),
    options.clock,
  );
  installTaskCapabilitySchema(store.db);
  installOwnerToolOperationSchema(store.db);
  let capabilityRequests!: TaskCapabilityRequests;
  const ownerEnvAdapter = store.environment.createOwnerEnvironmentAdapter();
  const ownerMcpAdapter = connectionOperations
    ? connectionOperations.createOwnerMcpAdapter(ownerEnvAdapter)
    : undefined;
  const ownerOperations = new OwnerToolOperations(store, {
    assertSourceCurrent: (binding) => assertTaskBindingCurrent(store, access, binding, { watchAccountRevision: (acct) => watchReader.accountRevision(acct) }),
    environment: ownerEnvAdapter,
    mcp: ownerMcpAdapter,
    capabilityForOwner: (id, actor) => capabilityRequests.getForOwner(id, actor),
    capability: (id) => capabilityRequests.get(id),
    clock: options.clock,
  });
  capabilityRequests = new TaskCapabilityRequests(
    store,
    buildTaskCapabilityDependencies({
      store,
      access,
      integrations,
      watchAccountRevision: (acct) => watchReader.accountRevision(acct),
      ownerOperationDriver: ownerOperations.driver,
      getCapabilityService: () => capabilityRequests,
      cancelRun: (id) => runner.cancel(id),
      wake: () => runner.tick(),
      clock: options.clock,
    }),
  );
  store.taskCapabilities = capabilityRequests;
  store.ownerOperations = ownerOperations;
  const capabilityRecovery = new TaskCapabilityRecoveryLoop(capabilityRequests);
  const images = new AppearanceImages(store);
  const artifactRoutes = new ArtifactRoutes(store);
  const voiceWorker = new VoiceWorker(
    store.voice,
    options.transcriber ?? new LocalPcmTranscriber(),
  );
  const voiceRoutes = new VoiceRoutes(store, voiceWorker);
  const streams = new Set<http.ServerResponse>();
  const deviceStreams = new Map<string, http.ServerResponse>();
  const eventStops = new Set<() => void>();
  const pairingAttempts = new PairingAttempts();
  let stopped = false,
    quiescing = false,
    activeMutations = 0;
  const memoryAbort = new AbortController();
  let memoryWork: Promise<void> | undefined;
  if (!fixture && executor.reviewMemories)
    store.automaticMemory.configure((prompt, signal) => executor.reviewMemories!(prompt, signal));
  const memoryTimer =
    !fixture && executor.reviewMemories
      ? setInterval(() => {
          if (stopped || quiescing || memoryWork) return;
          const signal = AbortSignal.any([memoryAbort.signal, AbortSignal.timeout(180000)]);
          memoryWork = store.automaticMemory
            .nightly(new Date(options.clock?.() ?? Date.now()), config.assistantTimezone, signal)
            .catch(() => {})
            .finally(() => {
              memoryWork = undefined;
            });
        }, 60000)
      : undefined;
  memoryTimer?.unref();
  let telegram: SharedTelegramChannel | undefined;
  store.voice.messages.configure({
    beforeAdmission: (thread) => {
      telegram?.beforeAppAdmission(thread);
    },
    stop: (thread, device, text, key) =>
      runner.stopThread(thread, device, {
        text,
        requestKey: key,
        targets: store
          .runs()
          .filter(
            (run) =>
              run.threadId === thread &&
              ['queued', 'running', 'cancel_requested'].includes(run.status),
          )
          .slice(0, 10)
          .map((run) => run.id),
      }),
  });
  const telegramControls = fixture
    ? undefined
    : new TelegramDeliveryControls(
        store,
        () => !!telegram && ['ready', 'polling', 'attention'].includes(telegram.status().state),
        options.clock,
      );
  let stopPromise: Promise<void> | undefined;
  const service = new ServiceControl(
    store,
    runtimeBuild,
    options.runtimeControl,
    fixture,
    options.clock,
  );
  const currentRuntime = () => runtimeStatus(store, runtimeBuild, startedAt, watchEnabled);
  const desktopTakeoverReady: (() => boolean) | undefined = (() => {
    if (!desktopTrial) return undefined;
    if (productionDriver) return () => mountedDesktop?.isReady() === true;
    if (mountedDesktop) {
      return mountedDesktop.hasReadyGate ? mountedDesktop.isReady : undefined;
    }
    const readinessProbe = options.desktopSessionsForTest?.gatewayReady;
    const externalDisplayGate = createDisplayEpochGate(
      verifiedMainHandoff?.displayStatus,
      false,
    );
    if (typeof readinessProbe !== 'function' || !externalDisplayGate.hasValidHandle) {
      return undefined;
    }
    return () => {
      if (stopped || quiescing) return false;
      let probeOk = false;
      try {
        probeOk = readinessProbe() === true;
      } catch {
        probeOk = false;
      }
      const displayOk = externalDisplayGate.isLive();
      return displayOk && probeOk && !stopped && !quiescing;
    };
  })();
  const isMountedDesktopReady = () => mountedDesktop?.isReady() === true;
  const desktopControlPath = ownerDesktop
    ? /^\/v1\/desktop\/owner\/(open|status|current|close|resume|receipt)$/u
    : /^\/v1\/desktop\/(take|status|done|resume|receipt|abandon|recovery)$/u;
  const routeServices: RouteServices = {
    store,
    watchRoutes,
    messageDraftRoutes,
    chatActions,
    runner,
    currentRuntime,
    getTelegram: () => telegram,
    telegramConfigured: !!options.sharedTelegram,
    telegramControls,
    service,
    runtimeBuild,
    lifecycle: {
      get activeMutations() {
        return activeMutations;
      },
      get stopped() {
        return stopped;
      },
      get quiescing() {
        return quiescing;
      },
      set quiescing(value) {
        quiescing = value;
      },
      stopServer,
    },
    fixture,
    publicOrigin,
    providers,
    connections,
    watchEnabled,
    desktopTakeoverReady,
    ownerDesktopReady: ownerDesktop ? isMountedDesktopReady : undefined,
    voiceWorker,
    gmailAuthorization,
    gmailActions,
    plugins,
    integrations,
    connectionOperations,
    executor,
    artifactRoutes,
    voiceRoutes,
    tasks,
    schedules,
    triggerHandoffs,
    capabilityRequests,
    ownerOperations,
    access,
    broker,
    images,
    streams,
    deviceStreams,
    eventStops,
  };
  const routes = [
    ...createNoticeRoutes(routeServices),
    ...createChatRoutes(routeServices),
    ...createEnvironmentRoutes(routeServices),
    ...createServiceRoutes(routeServices),
    ...createCapabilityRoutes(routeServices),
    ...createGmailRoutes(routeServices),
    ...createIntegrationRoutes(routeServices),
    ...createConnectionRoutes(routeServices),
    ...createFilePeerRoutes(routeServices),
    ...createIdentityRoutes(routeServices),
    ...createScheduleRoutes(routeServices),
    ...createTriggerHandoffRoutes(routeServices),
    ...createTaskCapabilityRoutes(routeServices),
    ...createOwnerToolOperationRoutes(routeServices),
    ...createTaskRunRoutes(routeServices),
    ...createEventRoutes(routeServices),
  ];
  const server = http.createServer(
    {
      maxHeaderSize: APP_HTTP_LIMITS.headerBytes,
      headersTimeout: APP_HTTP_LIMITS.headersTimeoutMs,
      // Enforce 15s body timeout on anonymous/normal routes via explicit per-request timer below,
      // while allowing authenticated owner media uploads up to APP_HTTP_LIMITS.uploadTimeoutMs (120s).
      requestTimeout: 0,
      keepAliveTimeout: APP_HTTP_LIMITS.keepAliveTimeoutMs,
      connectionsCheckingInterval: APP_HTTP_LIMITS.timeoutCheckMs,
    },
    async (request, response) => {
      let mutation = false;
      let bodyDeadline: NodeJS.Timeout | undefined;
      const armBodyDeadline = (ms: number) => {
        if (bodyDeadline) clearTimeout(bodyDeadline);
        if (request.complete) return;
        bodyDeadline = setTimeout(() => {
          if (!request.complete && !response.headersSent && !response.writableEnded) {
            response.writeHead(408, { Connection: 'close' });
            response.end();
            request.destroy();
          }
        }, ms);
        bodyDeadline.unref();
      };
      const clearBodyDeadline = () => {
        if (bodyDeadline) {
          clearTimeout(bodyDeadline);
          bodyDeadline = undefined;
        }
      };
      armBodyDeadline(APP_HTTP_LIMITS.requestTimeoutMs);
      request.once('end', clearBodyDeadline);
      response.once('close', clearBodyDeadline);
      try {
        if (restrictDesktopRoutes) {
          response.setHeader('Cache-Control', 'no-store');
          response.setHeader('Referrer-Policy', 'no-referrer');
          response.setHeader('X-Content-Type-Options', 'nosniff');
        }
        if (stopped) throw new AppError(503, 'The server is stopping');
        if (request.rawHeaders.length > APP_HTTP_LIMITS.headers * 2)
          throw new AppError(431, 'Request has too many headers');
        if (desktopGateway && isDesktopViewerHttpPath(request.url)) {
          if (quiescing)
            throw new AppError(
              503,
              'A reviewed server restart is in progress. Your accepted work is retained.',
              'service_restarting',
            );
          const gwRes = isMountedDesktopReady()
            ? desktopGateway.handleHttp({
                method: request.method,
                url: request.url,
                rawHeaders: request.rawHeaders,
              })
            : desktopGateway.denyHttp();
          onDesktopViewerHttp?.(gwRes.status, request.method === 'GET' && request.url !== '/launch');
          response.writeHead(gwRes.status, gwRes.headers);
          response.end(gwRes.body);
          return;
        }
        if (desktopGateway && (restrictDesktopRoutes || ((productionDriver || ownerBinding) &&
            (request.url === '/v1/capabilities' || desktopControlPath.test(request.url ?? ''))))) {
          const isCapReq = request.method === 'GET' && request.url === '/v1/capabilities';
          const isControlReq =
            request.method === 'POST' &&
            desktopControlPath.test(request.url ?? '');
          if (isCapReq) {
            const hasBadRawHeaders =
              request.rawHeaders.length % 2 !== 0 ||
              request.rawHeaders.some((entry) => /[\x00-\x08\x0a-\x1f\x7f]/u.test(entry));
            const hasUpgradeConn = (() => {
              if (
                hasRawHeader(request.rawHeaders, 'connection') &&
                !hasSingleRawHeader(request.rawHeaders, 'connection')
              ) {
                return true;
              }
              const conn = request.headers.connection;
              if (conn === undefined) return false;
              if (typeof conn !== 'string') return true;
              for (const part of conn.split(',')) {
                const tok = part.replace(/^[ \t]+|[ \t]+$/gu, '');
                if (!tok || !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u.test(tok)) return true;
                if (tok.toLowerCase() === 'upgrade') return true;
              }
              return false;
            })();
            if (
              hasBadRawHeaders ||
              !hasExactSingleHost(request.rawHeaders, desktopGateway.pairedHost) ||
              hasRawHeader(request.rawHeaders, 'cookie') ||
              hasRawHeader(request.rawHeaders, 'x-furby-desktop-launch') ||
              hasRawHeader(request.rawHeaders, 'origin') ||
              hasRawHeader(request.rawHeaders, 'proxy-authorization') ||
              hasRawHeader(request.rawHeaders, 'content-length') ||
              hasRawHeader(request.rawHeaders, 'transfer-encoding') ||
              hasRawHeader(request.rawHeaders, 'upgrade') ||
              hasRawHeader(request.rawHeaders, 'sec-websocket-key') ||
              hasRawHeader(request.rawHeaders, 'sec-websocket-version') ||
              hasRawHeader(request.rawHeaders, 'sec-websocket-protocol') ||
              hasRawHeader(request.rawHeaders, 'sec-websocket-extensions') ||
              hasUpgradeConn
            ) {
              throw new AppError(403, 'Invalid desktop capability request');
            }
            if (!hasSingleRawHeader(request.rawHeaders, 'authorization')) {
              throw new AppError(
                hasRawHeader(request.rawHeaders, 'authorization') ? 403 : 401,
                'Invalid desktop capability authorization',
              );
            }
            const authHeader = request.headers.authorization;
            if (
              typeof authHeader !== 'string' ||
              !/^Bearer [A-Za-z0-9._~+/=-]{1,256}$/u.test(authHeader)
            ) {
              throw new AppError(403, 'Invalid desktop capability authorization');
            }
          } else if (isControlReq) {
            if (hasRawHeader(request.rawHeaders, 'transfer-encoding')) {
              throw new AppError(403, 'Invalid desktop control request');
            }
            const contentLen = request.headers['content-length'];
            if (
              contentLen !== undefined &&
              (!/^[0-9]{1,5}$/.test(contentLen) || Number(contentLen) > 4096)
            ) {
              throw new AppError(413, 'Request body too large');
            }
          } else if (request.method === 'POST') {
            throw new AppError(404, 'Not found');
          } else {
            const denied = desktopGateway.denyHttp();
            onDesktopViewerHttp?.(denied.status, request.method === 'GET' && request.url !== '/launch');
            response.writeHead(denied.status, denied.headers);
            response.end(denied.body);
            return;
          }
        }
        if (request.headers.origin)
          throw new AppError(403, 'Browser-origin access is not supported');
        const url = new URL(request.url ?? '/', 'http://localhost');
        const route = url.pathname;
        const method = request.method;
        if (desktopGateway && route === '/v1/capabilities' && request.url !== route)
          throw new AppError(403, 'Invalid desktop capability request');
        const isReadOnlyHandoffCheck =
          method === 'POST' && /^\/v1\/browser\/handoffs\/[a-f0-9-]{36}\/check$/u.test(route);
        if (quiescing && method !== 'GET' && !isReadOnlyHandoffCheck)
          throw new AppError(
            503,
            'A reviewed server restart is in progress. Your accepted work is retained.',
            'service_restarting',
          );
        if (method !== 'GET' && !isReadOnlyHandoffCheck) {
          mutation = true;
          activeMutations++;
        }
        if (method === 'GET' && route === '/health')
          return send(response, 200, {
            status: 'ok',
            protocol: APP_PROTOCOL,
            telegram: !!telegram,
            ...(fixture ? { executionMode: 'fixture' } : {}),
          });
        if (fixture && request.headers['x-furby-client-mode'] !== 'fixture-v1')
          throw new AppError(
            426,
            'Use a fixture-aware Furby Dev build. This is an offline fixture, not a live model.',
            'fixture_client_required',
          );
        if (method === 'POST' && route === '/v1/pairing') {
          pairingAttempts.consume(request.socket.remoteAddress ?? 'unknown');
          const { name } = pairingRequestSchema.parse(await readJson(request));
          const pairing = store.requestPairing(name, true);
          console.log(JSON.stringify({ event: 'pairing.requested', id: pairing.id }));
          return send(response, 201, { ...pairing, executionMode: fixture ? 'fixture' : 'live' });
        }
        const pairingRoute = route.match(/^\/v1\/pairing\/([a-f0-9-]{36})$/);
        if (method === 'GET' && pairingRoute)
          return send(response, 200, store.pairing(pairingRoute[1], tokenOf(request)));
        const desktopController = desktopGateway ? (ownerDesktop ?? desktopTrial) : desktopTrial;
        const desktopRoute = desktopController && method === 'POST' ? desktopControlPath.exec(route) : null;
        const openingDesktop = desktopRoute?.[1] === 'take' || desktopRoute?.[1] === 'open';
        if (desktopGateway && desktopRoute) {
          if (hasRawHeader(request.rawHeaders, 'origin'))
            throw new AppError(403, 'Browser-origin access is not supported');
          if (
            request.url !== route ||
            hasRawHeader(request.rawHeaders, 'proxy-authorization') ||
            hasRawHeader(request.rawHeaders, 'cookie') ||
            hasRawHeader(request.rawHeaders, 'x-furby-desktop-launch')
          )
            throw new AppError(400, 'Invalid desktop control request');
          if (!hasExactSingleHost(request.rawHeaders, desktopGateway.pairedHost))
            throw new AppError(403, 'Desktop control host mismatch');
          if (!hasSingleRawHeader(request.rawHeaders, 'authorization'))
            throw new AppError(
              hasRawHeader(request.rawHeaders, 'authorization') ? 400 : 401,
              'Invalid desktop control authorization',
            );
        }
        const token = tokenOf(request);
        const contact = !isReadOnlyHandoffCheck && !(desktopRoute && ['status', 'receipt', 'recovery', 'current'].includes(desktopRoute[1]));
        const actor = store.authenticate(token, contact);
        if (desktopController && desktopRoute) {
          if (request.url !== route || request.headers['x-furby-desktop-launch'] !== undefined ||
              request.headers.cookie !== undefined || request.headers.origin !== undefined)
            throw new AppError(400, 'Invalid desktop control request');
          if (desktopGateway && openingDesktop && !isMountedDesktopReady())
            throw new AppError(409, 'Desktop control is unavailable', 'desktop_unavailable');
          const body = await readDesktopControl(request);
          const reply = await desktopController.dispatch(
            desktopRoute[1],
            body,
            actor.id,
            () => {
              if (ownerDesktop && (openingDesktop || desktopRoute[1] === 'resume') && !isMountedDesktopReady())
                throw new AppError(409, 'Desktop control is unavailable', 'desktop_unavailable');
              if (stopped || quiescing || store.authenticate(token, false).id !== actor.id)
                throw new AppError(403, 'Desktop authorization changed');
            },
            desktopGateway && desktopRoute[1] === 'take'
              ? () => {
                  if (!isMountedDesktopReady())
                    throw new AppError(
                      409,
                      'Desktop control is unavailable',
                      'desktop_unavailable',
                    );
                }
              : undefined,
          );
          // The initial commit wake intentionally skipped this still-fenced continuation.
          if (desktopRoute[1] === 'resume' && reply.state === 'resumed') runner.tick();
          return send(response, 200, reply);
        }
        if (
          method === 'POST' &&
          (/^\/v1\/threads\/[a-f0-9-]{36}\/(voice|artifacts)$/u.test(route) ||
            /^\/v1\/agents\/[a-f0-9-]{36}\/appearance-images$/u.test(route))
        ) {
          armBodyDeadline(APP_HTTP_LIMITS.uploadTimeoutMs);
        }
        if (
          browserRoutes &&
          (await browserRoutes.handle(
            request,
            response,
            url,
            token,
            actor.id,
            () => readJson(request),
            send,
          ))
        )
          return;
        if (fixture && !allowFixtureRequest(route, method ?? ''))
          throw new AppError(
            403,
            'This operation is unavailable in the offline fixture. No live service or command will run.',
            'fixture_effect_disabled',
          );
        if (await dispatchRoutes(routes, { request, response, url, route, method, token, actor }))
          return;
        throw new AppError(404, 'Not found');
      } catch (error) {
        if (response.destroyed) return;
        if (response.headersSent) {
          response.destroy();
          return;
        }
        if (error instanceof RequestValidationError)
          return send(response, 400, {
            error: error.message,
            code: error.code,
            issues: error.issues,
          });
        if (error instanceof z.ZodError)
          return send(response, 400, { error: 'Invalid request fields' });
        send(response, error instanceof AppError ? error.status : 500, {
          error:
            error instanceof AppError
              ? error.message
              : 'The server could not complete this operation',
          ...(error instanceof AppError && error.code ? { code: error.code } : {}),
        });
      } finally {
        if (mutation) activeMutations--;
      }
    },
  );
  server.maxConnections = APP_HTTP_LIMITS.connections;
  // Keep one excess header visible: Node truncates rawHeaders at maxHeadersCount, so the exact cap
  // would hide overflow from the explicit 431 check above. Byte limits still bound parser memory.
  server.maxHeadersCount = APP_HTTP_LIMITS.headers + 1;
  server.maxRequestsPerSocket = APP_HTTP_LIMITS.requestsPerSocket;
  const target = ownerBinding && ownerDesktop
    ? { authority: ownerDesktop, origin: ownerBinding.origin, driver: undefined }
    : productionDriver?.observeDisplay && hostOrigin && desktopTrial
      ? { authority: desktopTrial, origin: hostOrigin.origin, driver: productionDriver } : undefined;
  if (target) {
    try {
      const assets = loadTrustedDesktopAssets();
      const driver = target.driver;
      if (driver) {
        await driver.assertPolicyCurrent();
        observation = await driver.observeDisplay!();
        if (!observation.alive()) throw new Error('Display unavailable');
      } else if (!(target.authority instanceof OwnerDesktop) || !ownerBinding) {
        throw Error('Missing owner desktop authority');
      }
      host = await startDesktopHostTransport();
      const transport = host.transport;
      if (await transport.confirmNoClients() !== true) throw new Error('Desktop occupied');
      if (ownerBinding) {
        ownerProcesses = desktopProcessGuard(host.vncPid, host.bridgePid);
        if (!ownerProcesses(false)) throw Error('Unconfirmed desktop process boundary');
      }
      if (driver) await driver.assertPolicyCurrent();
      mountedDesktop = mountDesktopGateway({
        desktopTrial: target.authority,
        spec: { enabled: true, config: { pairedOrigin: target.origin }, assets,
          websockify: transport, streamReady: () => (!driver || observation?.alive() === true) && transport.isDrifted() === false },
        disposableRoot: undefined, displayStatus: driver?.displayStatus,
        isStoppedOrQuiescing: () => stopped || quiescing,
        maxRawHeaders: APP_HTTP_LIMITS.headers * 2,
        onFactoryError: () => { throw new Error('Host viewer unavailable'); },
      });
      if (!mountedDesktop?.isReady()) throw new Error('Desktop unavailable');
      desktopGateway = mountedDesktop.gateway;
      const gate = mountedDesktop;
      hostMonitor = setInterval(() => {
        if (gate.isReady()) return;
        void closeDesktopHost().catch(() => logEvent('warn', 'desktop.shutdown.unconfirmed', {}));
      }, 250);
      hostMonitor.unref();
    } catch {
      target.authority.stop();
      desktopTrial = undefined;
      mountedDesktop = undefined;
      desktopGateway = undefined;
      await closeDesktopHost();
      logEvent('warn', 'desktop.host.unavailable', {});
    }
  }
  if (mountedDesktop) {
    const mounted = mountedDesktop;
    server.on('upgrade', (request, socket, head) => {
      mounted.handleUpgrade(request, socket, head);
    });
  }
  let capacityTimer: NodeJS.Timeout | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(options.port, options.host, resolve);
    });
  } catch (error) {
    await closeDesktopHost();
    throw error;
  }
  try {
  if (!fixture && process.platform === 'linux' && options.installRoot) {
    const poll = capacityMonitor(store.root, store.db, (resource, values) =>
      logEvent('warn', 'app.capacity', { resource, ...values }),
    );
    poll();
    capacityTimer = setInterval(poll, 15 * 60_000);
    capacityTimer.unref();
  }
  runner.start();
  capabilityRecovery.start();
  if (!fixture) {
    voiceWorker.start();
    schedules.start();
  }
  if (watchEnabled) {
    if (watchReader instanceof RoutedWatchReader) void watchReader.refresh().catch(() => {});
    watchIntake.start();
    watchAnalysis.start();
    triggerHandoffs.start();
  }
    if (options.sharedTelegram)
      telegram = await SharedTelegramChannel.start(
        store,
        runner,
        options.sharedTelegram,
        () => !stopped && !quiescing,
      );
    service.started();
  } catch (error) {
    await stopServer();
    throw error;
  }
  return {
    port: (server.address() as AddressInfo).port,
    store,
    desktopForTest: verifiedDesktopSource ? desktopTrial : undefined,
    desktopWorkForTest: ownerTrial ? desktopWork : undefined,
    acceptFixtureConnectionForTest:
      desktopGateway && restrictDesktopRoutes
        ? (socket: Duplex) => {
            if (stopped || quiescing) {
              if (!socket.destroyed) socket.destroy();
              return;
            }
            server.emit('connection', socket);
          }
        : undefined,
    browserForTest:
      options.browserHandoffsForTest || options.browserHandoff || ownerTrial ? browser : undefined,
    designateBrowserTrialDeviceForTest: store.browserHandoffs?.exposed
      ? (deviceId: string) => store.browserHandoffs!.designateDevice(deviceId)
      : undefined,
    runner,
    tasks,
    access,
    broker,
    gmailActions,
    schedules,
    watchIntake,
    watchRules,
    watchAnalysis,
    triggerHandoffs,
    capabilityRequests,
    ownerOperations,
    capabilityRecovery,
    service,
    telegram,
    stop: () => stopServer(),
  };
  function stopServer(restartId?: string): Promise<void> {
    if (stopPromise) return stopPromise;
    stopped = true;
    desktopTrial?.stop();
    ownerDesktop?.stop();
    const hostClosed = closeDesktopHost().then(() => true, () => false);
    browserRoutes?.close();
    stopPromise = (async () => {
      clearInterval(capacityTimer);
      clearInterval(memoryTimer);
      memoryAbort.abort();
      await memoryWork;
      await telegram?.stop();
      capabilityRequests.stop();
      await capabilityRecovery.stop();
      await ownerOperations.stop();
      await schedules.stop();
      await triggerHandoffs.stop();
      await watchAnalysis.close();
      await watchIntake.close();
      artifactRoutes.close();
      voiceRoutes.close();
      await voiceWorker.stop();
      await providers?.close();
      browser?.close();
      await integrations?.close();
      await connectionOperations?.close();
      await gmailActions.close();
      await gmailAuthorization.close();
      for (const stop of eventStops) stop();
      for (const stream of streams) stream.end();
      const closed = new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      await runner.stop();
      await closed;
      const hostSafe = await hostClosed;
      if (restartId && hostSafe) service.awaiting(restartId);
      store.close();
      if (!hostSafe) throw new Error('Desktop shutdown unconfirmed');
    })();
    return stopPromise;
  }
}
