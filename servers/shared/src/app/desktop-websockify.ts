// Guarded same-server RFC 6455 upgrade bridge for DesktopGateway over a fixed
// private fixture Unix websockify socket (no TCP fallback, no client-selected
// destination, no header forwarding, no payload decoding or logging).
import { spawn } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs, { type BigIntStats } from "node:fs";
import http from "node:http";
import path from "node:path";
import { Duplex, Writable } from "node:stream";
import {
  hasRawHeader,
  type DesktopGateway,
  type DesktopGatewayAdmittedStream,
  type DesktopGatewayReservedStream,
} from "./desktop-gateway.js";
import {
  assertOwnedPairPathsAbsent,
  createOwnedDesktopPair,
  type OwnedChildProcessLike,
  type OwnedDesktopPair,
} from "./desktop-owned-pair.js";

const WS_ACCEPT_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const HTTP_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u;
const MAX_UNIX_SOCKET_PATH_BYTES = 104;
const DEFAULT_CLOSE_TIMEOUT_MS = 5_000;
const DEFAULT_GUARD_INTERVAL_MS = 40;
const WAYVNC_BIN = "/usr/bin/wayvnc";
const WEBSOCKIFY_BIN = "/usr/bin/websockify";
const WAYVNCCTL_BIN = "/usr/bin/wayvncctl";
const DEFAULT_HOST_STARTUP_TIMEOUT_MS = 4_000;
const DEFAULT_HOST_STOP_GRACE_MS = 1_500;
const DEFAULT_HOST_STOP_KILL_WAIT_MS = 1_500;
export interface DesktopWebsockifyTransport {
  readonly socketPath: string;
  readonly confirmNoClients: () => Promise<boolean>;
}

export interface PinnedHostDesktopWebsockifyTransport
  extends DesktopWebsockifyTransport {
  readonly isReady: () => boolean;
  readonly isDrifted: () => boolean;
}

export interface StartedDesktopHostTransport {
  readonly transport: PinnedHostDesktopWebsockifyTransport;
  readonly vncPid: number;
  readonly bridgePid: number;
  readonly stop: () => Promise<void>;
}

export interface HostManagedChildLike extends OwnedChildProcessLike {
  kill(signal?: NodeJS.Signals | number): boolean;
}

export interface HostChildSpawnOptions {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly stdio: readonly ["ignore", "ignore", "ignore"];
  readonly shell: false;
}

export interface StartDesktopHostTransportForTestOptions {
  readonly uid: number;
  readonly lstatBigInt: (targetPath: string) => BigIntStats;
  readonly mkdirPrivate0700: (dirPath: string) => void;
  readonly readdirNames: (dirPath: string) => readonly string[];
  readonly createExclusiveEmptyFile0600: (filePath: string) => void;
  readonly unlinkFile: (filePath: string) => void;
  readonly rmdirEmpty: (dirPath: string) => void;
  readonly spawnChild: (
    command: string,
    args: readonly string[],
    options: HostChildSpawnOptions,
  ) => HostManagedChildLike;
  readonly bindOwnedPair: (options: {
    readonly wayvncChild: OwnedChildProcessLike;
    readonly websockifyChild: OwnedChildProcessLike;
    readonly privateDir: string;
    readonly vncSocketPath: string;
    readonly controlSocketPath: string;
    readonly webSocketPath: string;
  }) => OwnedDesktopPair;
  readonly startupTimeoutMs?: number;
  readonly stopGraceMs?: number;
  readonly stopKillWaitMs?: number;
  readonly pollIntervalMs?: number;
}

export type HostTransportChainRole =
  | "root_dir"
  | "root_exec_file"
  | "user_dir_0700"
  | "user_reg_0600"
  | "user_sock_0600"
  | "user_sock_owner_only"
  | "owner_wayland_sock";

export interface HostTransportChainSpec {
  readonly path: string;
  readonly role: HostTransportChainRole;
}

export interface CreatePinnedHostDesktopWebsockifyTransportForTestOptions {
  readonly enabled?: boolean;
  readonly uid: number;
  readonly confirmNoClients: () => Promise<boolean>;
  /** Pure synthetic lstat hook for fixed /run/user/<uid>/furby-desktop/web.sock chain tests. */
  readonly lstatBigInt?: (targetPath: string) => BigIntStats;
  /**
   * Optional private 0700 mkdtemp root for real local Unix socket tests without touching
   * host /run/user. Uses real fs.lstatSync(..., { bigint: true }) + validatePrivateFixtureUnixSocketPath.
   */
  readonly privateRootDir?: string;
}

export interface DesktopWebsockifyUpgradeOptions {
  readonly gateway: DesktopGateway;
  readonly disposableRoot?: string;
  readonly transport: DesktopWebsockifyTransport | undefined;
  readonly isReady: () => boolean;
  readonly isStoppedOrQuiescing: () => boolean;
  readonly maxRawHeaders: number;
  readonly closeTimeoutMs?: number;
  readonly guardIntervalMs?: number;
}

interface PinnedHostTransportBinding {
  readonly socketPath: string;
  readonly isCurrent: () => boolean;
  readonly isLatchedAlive: () => boolean;
}

// Production-only registry: ONLY startDesktopHostTransport() may register here.
// Callback-injected production constructors are retired, and test seams MUST NEVER enter
// PINNED_HOST_TRANSPORTS.
const PINNED_HOST_TRANSPORTS = new WeakMap<
  DesktopWebsockifyTransport,
  PinnedHostTransportBinding
>();
// Separate registry for privateRootDir test transports; still requires disposableRoot containment.
const PINNED_PRIVATE_FIXTURE_TRANSPORTS_FOR_TEST = new WeakMap<
  DesktopWebsockifyTransport,
  PinnedHostTransportBinding
>();
// Explicit deny-list for virtual lstatBigInt test transports: rejected at upgrade BEFORE any
// fixture path validation, host stat, or session reservation.
const DENIED_VIRTUAL_TRANSPORTS_FOR_TEST =
  new WeakSet<DesktopWebsockifyTransport>();

export type DesktopWebsockifyTransportKind =
  | "production_pinned_host"
  | "private_fixture_pinned_test"
  | "virtual_denied_test"
  | "plain_fixture";

/**
 * Classifies a transport strictly by module-private WeakMap/WeakSet registry identity
 * (never duck typing). Spoofed objects with fake isReady/isDrifted methods classify as
 * "plain_fixture".
 */
export function classifyDesktopWebsockifyTransport(
  transport: DesktopWebsockifyTransport | null | undefined,
): DesktopWebsockifyTransportKind {
  if (!transport || typeof transport !== "object") return "plain_fixture";
  if (DENIED_VIRTUAL_TRANSPORTS_FOR_TEST.has(transport)) {
    return "virtual_denied_test";
  }
  if (PINNED_HOST_TRANSPORTS.has(transport)) {
    return "production_pinned_host";
  }
  if (PINNED_PRIVATE_FIXTURE_TRANSPORTS_FOR_TEST.has(transport)) {
    return "private_fixture_pinned_test";
  }
  return "plain_fixture";
}

export function isRegisteredPinnedDesktopTransport(
  transport: DesktopWebsockifyTransport | null | undefined,
): transport is PinnedHostDesktopWebsockifyTransport {
  const kind = classifyDesktopWebsockifyTransport(transport);
  return (
    kind === "production_pinned_host" ||
    kind === "private_fixture_pinned_test"
  );
}

export function webSocketAcceptValue(key: string): string {
  return createHash("sha1")
    .update(key + WS_ACCEPT_GUID, "ascii")
    .digest("base64");
}

function singleRawHeader(
  rawHeaders: readonly string[],
  lowerName: string,
): string | null {
  if (!Array.isArray(rawHeaders) || rawHeaders.length % 2 !== 0) return null;
  let found: string | null = null;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = rawHeaders[i];
    const value = rawHeaders[i + 1];
    if (typeof name !== "string" || typeof value !== "string") return null;
    if (name.toLowerCase() === lowerName) {
      if (found !== null) return null;
      found = value;
    }
  }
  return found;
}

function hasHttpUpgradeToken(raw: string): boolean {
  let found = false;
  for (const part of raw.split(",")) {
    const tok = part.replace(/^[ \t]+|[ \t]+$/gu, "");
    if (!tok || !HTTP_TOKEN_RE.test(tok)) return false;
    if (tok.toLowerCase() === "upgrade") found = true;
  }
  return found;
}

function safeBool(probe: () => boolean, fallback: boolean): boolean {
  try {
    return probe() === true;
  } catch {
    return fallback;
  }
}

function constantTimeAsciiEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, "ascii");
  const bb = Buffer.from(b, "ascii");
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

function isReservedHostRuntimePath(candidate: string): boolean {
  const norm = path.posix.normalize(candidate);
  return (
    norm === "/run/user" ||
    norm.startsWith("/run/user/") ||
    norm === "/var/run/user" ||
    norm.startsWith("/var/run/user/")
  );
}

function validatePrivateUnixSocketPathCore(
  rawPath: unknown,
  disposableRoot: string,
  requireSocketExists: boolean,
  allowHostRuntimeRoot: boolean,
): string | null {
  if (
    typeof rawPath !== "string" ||
    rawPath.length === 0 ||
    Buffer.byteLength(rawPath, "utf8") > MAX_UNIX_SOCKET_PATH_BYTES ||
    rawPath.includes("\0") ||
    !path.isAbsolute(rawPath) ||
    rawPath.endsWith(path.sep)
  ) {
    return null;
  }
  if (path.posix.normalize(rawPath) !== rawPath) return null;
  if (
    typeof disposableRoot !== "string" ||
    disposableRoot.length === 0 ||
    disposableRoot.includes("\0")
  ) {
    return null;
  }

  const resolvedRoot = path.resolve(disposableRoot);
  if (
    !allowHostRuntimeRoot &&
    (isReservedHostRuntimePath(rawPath) || isReservedHostRuntimePath(resolvedRoot))
  ) {
    return null;
  }

  let realRoot: string;
  try {
    realRoot = fs.realpathSync(resolvedRoot);
  } catch {
    return null;
  }
  if (!allowHostRuntimeRoot && isReservedHostRuntimePath(realRoot)) {
    return null;
  }

  const uid = process.getuid ? process.getuid() : undefined;
  const checkPrivateDir = (dirPath: string): boolean => {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(dirPath);
    } catch {
      return false;
    }
    return (
      st.isDirectory() &&
      !st.isSymbolicLink() &&
      (st.mode & 0o777) === 0o700 &&
      (uid === undefined || st.uid === uid)
    );
  };

  if (!checkPrivateDir(realRoot)) return null;

  const relFromRoot = rawPath.startsWith(realRoot + path.sep)
    ? rawPath.slice(realRoot.length + 1)
    : rawPath.startsWith(resolvedRoot + path.sep)
      ? rawPath.slice(resolvedRoot.length + 1)
      : null;
  if (!relFromRoot) return null;

  const parts = relFromRoot.split(path.sep);
  if (parts.some((part) => !part || part === "." || part === "..")) {
    return null;
  }
  let cur = realRoot;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = path.join(cur, parts[i]!);
    if (!checkPrivateDir(cur)) return null;
  }

  const canonical = path.join(cur, parts[parts.length - 1]!);
  if (
    Buffer.byteLength(canonical, "utf8") > MAX_UNIX_SOCKET_PATH_BYTES ||
    (!allowHostRuntimeRoot && isReservedHostRuntimePath(canonical))
  ) {
    return null;
  }

  let entry: fs.Stats | undefined;
  try {
    entry = fs.lstatSync(canonical, { throwIfNoEntry: false });
  } catch {
    return null;
  }
  if (!entry) {
    return requireSocketExists ? null : canonical;
  }
  if (
    entry.isSymbolicLink() ||
    !entry.isSocket() ||
    (entry.mode & 0o077) !== 0 ||
    (uid !== undefined && entry.uid !== uid)
  ) {
    return null;
  }
  return canonical;
}

/**
 * Validates that socketPath is a fixed absolute Unix socket path strictly
 * contained within disposableRoot (or a private 0700 subdirectory beneath it),
 * with no symlinks or group/world permissions, and excludes /run/user runtime
 * paths (both direct and canonicalized aliases).
 */
export function validatePrivateFixtureUnixSocketPath(
  rawPath: unknown,
  disposableRoot: string,
  requireSocketExists: boolean,
): string | null {
  return validatePrivateUnixSocketPathCore(
    rawPath,
    disposableRoot,
    requireSocketExists,
    false,
  );
}

function isValidHostChainStat(
  st: BigIntStats,
  role: HostTransportChainRole,
  expectedUid: bigint,
): boolean {
  if (st.isSymbolicLink()) return false;
  if (role === "root_dir") {
    return st.isDirectory() && st.uid === 0n && (st.mode & 0o022n) === 0n;
  }
  if (role === "root_exec_file") {
    return (
      st.isFile() &&
      st.uid === 0n &&
      (st.mode & 0o022n) === 0n &&
      (st.mode & 0o111n) !== 0n
    );
  }
  if (role === "user_dir_0700") {
    return (
      st.isDirectory() &&
      st.uid === expectedUid &&
      (st.mode & 0o7777n) === 0o700n
    );
  }
  if (role === "user_reg_0600") {
    return (
      st.isFile() &&
      st.uid === expectedUid &&
      (st.mode & 0o7777n) === 0o600n &&
      st.nlink === 1n
    );
  }
  if (role === "owner_wayland_sock") {
    return (
      st.isSocket() &&
      st.uid === expectedUid &&
      st.nlink === 1n &&
      // labwc binds 0775 inside the separately pinned 0700 owner directory.
      (st.mode & 0o7002n) === 0n
    );
  }
  if (role === "user_sock_owner_only") {
    const perm = st.mode & 0o7777n;
    return (
      st.isSocket() &&
      st.uid === expectedUid &&
      (perm === 0o600n || perm === 0o700n) &&
      st.nlink === 1n
    );
  }
  return (
    st.isSocket() &&
    st.uid === expectedUid &&
    (st.mode & 0o7777n) === 0o600n &&
    st.nlink === 1n
  );
}

function buildProductionHostChain(uid: number): {
  readonly chain: readonly HostTransportChainSpec[];
  readonly privateDir: string;
  readonly socketPath: string;
} {
  const uidDir = `/run/user/${uid}`;
  const privateDir = `${uidDir}/furby-desktop`;
  const socketPath = `${privateDir}/web.sock`;
  return {
    chain: [
      { path: "/", role: "root_dir" },
      { path: "/run", role: "root_dir" },
      { path: "/run/user", role: "root_dir" },
      { path: uidDir, role: "user_dir_0700" },
      { path: privateDir, role: "user_dir_0700" },
      { path: socketPath, role: "user_sock_0600" },
    ],
    privateDir,
    socketPath,
  };
}

type PinnedTransportRegistration =
  | "private_fixture_test"
  | "virtual_denied";

function createPinnedHostTransportInternal(options: {
  readonly uid: number;
  readonly chain: readonly HostTransportChainSpec[];
  readonly privateDir: string;
  readonly socketPath: string;
  readonly confirmNoClients: () => Promise<boolean>;
  readonly lstatBigInt: (targetPath: string) => BigIntStats;
  readonly usePrivateFixtureValidator: boolean;
  readonly registration: PinnedTransportRegistration;
}): PinnedHostDesktopWebsockifyTransport {
  if (
    typeof options.uid !== "number" ||
    !Number.isSafeInteger(options.uid) ||
    options.uid <= 0
  ) {
    throw new Error("Host desktop transport requires a non-root process UID");
  }
  if (typeof options.confirmNoClients !== "function") {
    throw new Error("Host desktop transport requires confirmNoClients callback");
  }
  if (
    Buffer.byteLength(options.socketPath, "utf8") > MAX_UNIX_SOCKET_PATH_BYTES ||
    options.socketPath.includes("\0") ||
    path.posix.normalize(options.socketPath) !== options.socketPath
  ) {
    throw new Error("Host desktop transport socket path is invalid");
  }

  const expectedUid = BigInt(options.uid);
  const pins: Array<{
    readonly path: string;
    readonly role: HostTransportChainRole;
    readonly dev: bigint;
    readonly ino: bigint;
  }> = [];

  for (const spec of options.chain) {
    let st: BigIntStats;
    try {
      st = options.lstatBigInt(spec.path);
    } catch {
      throw new Error(`Host desktop transport path unavailable: ${spec.role}`);
    }
    if (!isValidHostChainStat(st, spec.role, expectedUid)) {
      throw new Error(
        `Host desktop transport custody check failed: ${spec.role}`,
      );
    }
    pins.push({
      path: spec.path,
      role: spec.role,
      dev: st.dev,
      ino: st.ino,
    });
  }

  if (options.usePrivateFixtureValidator) {
    const validated = validatePrivateUnixSocketPathCore(
      options.socketPath,
      options.privateDir,
      true,
      false,
    );
    if (validated !== options.socketPath) {
      throw new Error("Host desktop transport failed private 0700 root validation");
    }
  }

  let drifted = false;
  const checkPinnedChain = (): boolean => {
    if (drifted) return false;
    for (const pin of pins) {
      let st: BigIntStats;
      try {
        st = options.lstatBigInt(pin.path);
      } catch {
        drifted = true;
        return false;
      }
      if (
        !isValidHostChainStat(st, pin.role, expectedUid) ||
        st.dev !== pin.dev ||
        st.ino !== pin.ino
      ) {
        drifted = true;
        return false;
      }
    }
    if (options.usePrivateFixtureValidator) {
      const validated = validatePrivateUnixSocketPathCore(
        options.socketPath,
        options.privateDir,
        true,
        false,
      );
      if (validated !== options.socketPath) {
        drifted = true;
        return false;
      }
    }
    return true;
  };

  const rawConfirmNoClients = options.confirmNoClients;
  const transport: PinnedHostDesktopWebsockifyTransport = Object.freeze({
    socketPath: options.socketPath,
    isReady: () => checkPinnedChain(),
    isDrifted: () => drifted,
    confirmNoClients: async (): Promise<boolean> => {
      if (!checkPinnedChain()) return false;
      let zero = false;
      try {
        zero = (await rawConfirmNoClients()) === true;
      } catch {
        zero = false;
      }
      // Always re-check chain even on false/throw so any concurrent pin loss latches permanently.
      const pinIntact = checkPinnedChain();
      return zero && pinIntact;
    },
  });

  const binding: PinnedHostTransportBinding = {
    socketPath: options.socketPath,
    isCurrent: checkPinnedChain,
    isLatchedAlive: () => !drifted,
  };
  if (options.registration === "private_fixture_test") {
    PINNED_PRIVATE_FIXTURE_TRANSPORTS_FOR_TEST.set(transport, binding);
  } else {
    DENIED_VIRTUAL_TRANSPORTS_FOR_TEST.add(transport);
  }
  return transport;
}

interface HostLifecycleOps {
  readonly uid: number;
  readonly lstatBigInt: (targetPath: string) => BigIntStats;
  readonly mkdirPrivate0700: (dirPath: string) => void;
  readonly readdirNames: (dirPath: string) => readonly string[];
  readonly createExclusiveEmptyFile0600: (filePath: string) => void;
  readonly unlinkFile: (filePath: string) => void;
  readonly rmdirEmpty: (dirPath: string) => void;
  readonly spawnChild: (
    command: string,
    args: readonly string[],
    options: HostChildSpawnOptions,
  ) => HostManagedChildLike;
  readonly bindOwnedPair: (options: {
    readonly wayvncChild: OwnedChildProcessLike;
    readonly websockifyChild: OwnedChildProcessLike;
    readonly privateDir: string;
    readonly vncSocketPath: string;
    readonly controlSocketPath: string;
    readonly webSocketPath: string;
  }) => OwnedDesktopPair;
  readonly startupTimeoutMs: number;
  readonly stopGraceMs: number;
  readonly stopKillWaitMs: number;
  readonly pollIntervalMs: number;
}

interface HostChainPin {
  readonly path: string;
  readonly role: HostTransportChainRole;
  readonly dev: bigint;
  readonly ino: bigint;
}

function hostTransportError(code: string): Error {
  const err = new Error(`host_transport_${code}`) as Error & { code?: string };
  err.code = `host_transport_${code}`;
  return err;
}

async function sleepBound(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

function isChildExited(child: HostManagedChildLike | undefined): boolean {
  if (!child) return true;
  return child.exitCode !== null || child.signalCode !== null;
}

async function waitForChildExit(
  child: HostManagedChildLike,
  timeoutMs: number,
  pollIntervalMs: number,
): Promise<boolean> {
  if (isChildExited(child)) return true;
  const deadline = performance.now() + timeoutMs;
  while (!isChildExited(child) && performance.now() < deadline) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) break;
    await sleepBound(Math.min(pollIntervalMs, remaining));
  }
  return isChildExited(child);
}

async function startDesktopHostTransportInternal(
  ops: HostLifecycleOps,
  registration: "production_host" | "virtual_denied",
): Promise<StartedDesktopHostTransport> {
  if (!Number.isSafeInteger(ops.uid) || ops.uid <= 0) {
    throw hostTransportError("invalid_uid");
  }
  const expectedUid = BigInt(ops.uid);
  const uidDir = `/run/user/${ops.uid}`;
  const waylandSocketPath = `${uidDir}/wayland-0`;
  const privateDir = `${uidDir}/furby-desktop`;
  const wayvncConfigPath = `${privateDir}/wayvnc.conf`;
  const vncSocketPath = `${privateDir}/vnc.sock`;
  const controlSocketPath = `${privateDir}/control.sock`;
  const webSocketPath = `${privateDir}/web.sock`;

  for (const sp of [waylandSocketPath, vncSocketPath, controlSocketPath, webSocketPath]) {
    if (
      Buffer.byteLength(sp, "utf8") > MAX_UNIX_SOCKET_PATH_BYTES ||
      sp.includes("\0") ||
      path.posix.normalize(sp) !== sp
    ) {
      throw hostTransportError("invalid_socket_path");
    }
  }

  const pinEntry = (specPath: string, role: HostTransportChainRole): HostChainPin => {
    let st: BigIntStats;
    try {
      st = ops.lstatBigInt(specPath);
    } catch {
      throw hostTransportError(`missing_${role}`);
    }
    if (!isValidHostChainStat(st, role, expectedUid)) {
      throw hostTransportError(`custody_${role}`);
    }
    return { path: specPath, role, dev: st.dev, ino: st.ino };
  };

  // 1. Validate & pin host parent chain, existing real owner wayland-0, and distro binaries.
  const staticPins: HostChainPin[] = [
    pinEntry("/", "root_dir"),
    pinEntry("/run", "root_dir"),
    pinEntry("/run/user", "root_dir"),
    pinEntry(uidDir, "user_dir_0700"),
    pinEntry(waylandSocketPath, "owner_wayland_sock"),
    pinEntry("/usr", "root_dir"),
    pinEntry("/usr/bin", "root_dir"),
    pinEntry(WAYVNC_BIN, "root_exec_file"),
    pinEntry(WEBSOCKIFY_BIN, "root_exec_file"),
    pinEntry(WAYVNCCTL_BIN, "root_exec_file"),
  ];

  // 2. Validate fresh 0700 /run/user/<uid>/furby-desktop (NEVER remove foreign entries).
  let createdPrivateDir = false;
  try {
    ops.mkdirPrivate0700(privateDir);
    createdPrivateDir = true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== "EEXIST") {
      throw hostTransportError("mkdir_failed");
    }
    const existingDirPin = pinEntry(privateDir, "user_dir_0700");
    let existingEntries: readonly string[];
    try {
      existingEntries = ops.readdirNames(privateDir);
    } catch {
      throw hostTransportError("dir_unreadable");
    }
    if (existingEntries.length !== 0) {
      throw hostTransportError("dir_not_fresh");
    }
    staticPins.push(existingDirPin);
  }
  if (createdPrivateDir) {
    staticPins.push(pinEntry(privateDir, "user_dir_0700"));
  }
  const privateDirPin = staticPins[staticPins.length - 1]!;

  // Require all managed paths absent before launch (never remove existing/foreign sockets).
  assertOwnedPairPathsAbsent(
    [vncSocketPath, controlSocketPath, webSocketPath, wayvncConfigPath],
    ops.lstatBigInt,
  );

  let createdConfig = false;
  let configPin: HostChainPin | undefined;
  let wayvncChild: HostManagedChildLike | undefined;
  let websockifyChild: HostManagedChildLike | undefined;
  let ownedPair: OwnedDesktopPair | undefined;
  let socketPins: HostChainPin[] = [];
  let latchedDead = false;
  let stopPromise: Promise<void> | undefined;

  const unlinkOwnPinned = (pin: HostChainPin | undefined): void => {
    if (!pin) return;
    try {
      const cur = ops.lstatBigInt(pin.path);
      if (
        !cur.isSymbolicLink() &&
        cur.dev === pin.dev &&
        cur.ino === pin.ino &&
        cur.uid === expectedUid
      ) {
        ops.unlinkFile(pin.path);
      }
    } catch {
      // Already gone or drifted; never remove a mismatched/foreign path.
    }
  };

  const stopChildBounded = async (
    child: HostManagedChildLike | undefined,
    gracefulSignal: "SIGTERM" | "SIGINT",
  ): Promise<boolean> => {
    if (!child) return true;
    // The distro websockify parent reaps its own multiprocessing children on TERM.
    // Never look up and signal a numeric grandchild PID after its parent exits.
    if (isChildExited(child)) return child.exitCode === 0 && child.signalCode === null;
    try { child.kill(gracefulSignal); } catch { /* still wait for the owned handle */ }
    if (await waitForChildExit(child, ops.stopGraceMs, ops.pollIntervalMs))
      return child.exitCode === 0 && child.signalCode === null;
    try { child.kill("SIGKILL"); } catch { /* unconfirmed */ }
    await waitForChildExit(child, ops.stopKillWaitMs, ops.pollIntervalMs);
    return false;
  };

  const stopInternal = (): Promise<void> => {
    latchedDead = true;
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      const [wsExited, wvExited] = await Promise.all([
        // WayVNC 0.9.1 handles INT for graceful socket cleanup. TERM leaves
        // stale paths behind. Still require both owned children to exit 0.
        stopChildBounded(websockifyChild, "SIGTERM"),
        stopChildBounded(wayvncChild, "SIGINT"),
      ]);
      if (!wsExited || !wvExited) throw hostTransportError("stop_unconfirmed");

      // Clean ONLY verified own pinned entries; NEVER remove foreign sockets.
      for (const sp of socketPins) {
        unlinkOwnPinned(sp);
      }
      if (createdConfig) {
        unlinkOwnPinned(configPin);
      }
      if (createdPrivateDir) {
        try {
          const curDir = ops.lstatBigInt(privateDir);
          if (
            !curDir.isSymbolicLink() &&
            curDir.isDirectory() &&
            curDir.dev === privateDirPin.dev &&
            curDir.ino === privateDirPin.ino &&
            curDir.uid === expectedUid
          ) {
            ops.rmdirEmpty(privateDir);
          }
        } catch {
          // Ignore non-empty or already-removed directory.
        }
      }


    })();
    return stopPromise;
  };

  try {
    // 3. Create exclusive empty 0600 wayvnc.conf inside privateDir so wayvnc never loads ~/.config/wayvnc/config.
    ops.createExclusiveEmptyFile0600(wayvncConfigPath);
    createdConfig = true;
    configPin = pinEntry(wayvncConfigPath, "user_reg_0600");
    staticPins.push(configPin);

    const startupDeadline = performance.now() + ops.startupTimeoutMs;
    const waitForSockets = async (
      paths: readonly string[],
      watchedChildren: readonly HostManagedChildLike[],
    ): Promise<void> => {
      while (performance.now() < startupDeadline) {
        for (const ch of watchedChildren) {
          if (latchedDead || isChildExited(ch)) {
            throw hostTransportError("child_exited_during_startup");
          }
        }
        let allPresent = true;
        for (const target of paths) {
          try {
            const st = ops.lstatBigInt(target);
            if (st.isSymbolicLink() || !st.isSocket()) {
              allPresent = false;
              break;
            }
          } catch {
            allPresent = false;
            break;
          }
        }
        if (allPresent) return;
        const remaining = startupDeadline - performance.now();
        if (remaining <= 0) break;
        await sleepBound(Math.min(ops.pollIntervalMs, remaining));
      }
      throw hostTransportError("startup_socket_timeout");
    };

    // 4. Spawn exact direct distro /usr/bin/wayvnc child (Unix sockets ONLY, empty config, sanitized env, no TCP).
    wayvncChild = ops.spawnChild(
      WAYVNC_BIN,
      ["-R", "-C", wayvncConfigPath, "-S", controlSocketPath, "-u", vncSocketPath],
      {
        cwd: privateDir,
        env: {
          PATH: "/usr/bin:/bin",
          LANG: "C",
          HOME: privateDir,
          XDG_CONFIG_HOME: privateDir,
          XDG_CACHE_HOME: privateDir,
          XDG_RUNTIME_DIR: uidDir,
          WAYLAND_DISPLAY: "wayland-0",
        },
        stdio: ["ignore", "ignore", "ignore"],
        shell: false,
      },
    );
    const childError = () => { latchedDead = true; };
    wayvncChild.once("error", childError);
    await waitForSockets([vncSocketPath, controlSocketPath], [wayvncChild]);

    // 5. Spawn exact direct distro /usr/bin/websockify child (private 0600 Unix listen -> Unix target, sanitized env, no TCP).
    websockifyChild = ops.spawnChild(
      WEBSOCKIFY_BIN,
      [
        `--unix-listen=${webSocketPath}`,
        "--unix-listen-mode=0600",
        `--unix-target=${vncSocketPath}`,
      ],
      {
        cwd: privateDir,
        env: {
          PATH: "/usr/bin:/bin",
          LANG: "C",
          HOME: privateDir,
          PYTHONDONTWRITEBYTECODE: "1",
        },
        stdio: ["ignore", "ignore", "ignore"],
        shell: false,
      },
    );
    websockifyChild.once("error", childError);
    await waitForSockets([webSocketPath], [wayvncChild, websockifyChild]);

    // 6. Bind & verify real OwnedDesktopPair within remaining startup deadline.
    while (performance.now() < startupDeadline) {
      if (isChildExited(wayvncChild) || isChildExited(websockifyChild)) {
        throw hostTransportError("child_exited_during_bind");
      }
      try {
        ownedPair = ops.bindOwnedPair({
          wayvncChild,
          websockifyChild,
          privateDir,
          vncSocketPath,
          controlSocketPath,
          webSocketPath,
        });
        break;
      } catch {
        const remaining = startupDeadline - performance.now();
        if (remaining <= 0) break;
        await sleepBound(Math.min(ops.pollIntervalMs, remaining));
      }
    }
    if (!ownedPair) {
      throw hostTransportError("owned_pair_bind_failed");
    }

    // 7. Pin all 3 owned sockets (distinct dev:ino) and verify full static chain.
    const vncPin = pinEntry(vncSocketPath, "user_sock_owner_only");
    const ctrlPin = pinEntry(controlSocketPath, "user_sock_owner_only");
    const webPin = pinEntry(webSocketPath, "user_sock_0600");
    if (
      new Set([
        `${vncPin.dev}:${vncPin.ino}`,
        `${ctrlPin.dev}:${ctrlPin.ino}`,
        `${webPin.dev}:${webPin.ino}`,
      ]).size !== 3
    ) {
      throw hostTransportError("aliased_sockets");
    }
    socketPins = [vncPin, ctrlPin, webPin];

    const allPins: readonly HostChainPin[] = [...staticPins, ...socketPins];
    const checkAllPins = (): boolean => {
      if (latchedDead) return false;
      for (const pin of allPins) {
        let st: BigIntStats;
        try {
          st = ops.lstatBigInt(pin.path);
        } catch {
          latchedDead = true;
          return false;
        }
        if (
          !isValidHostChainStat(st, pin.role, expectedUid) ||
          st.dev !== pin.dev ||
          st.ino !== pin.ino
        ) {
          latchedDead = true;
          return false;
        }
      }
      if (registration === "production_host") {
        for (const sp of [webSocketPath, vncSocketPath, controlSocketPath]) {
          const validated = validatePrivateUnixSocketPathCore(sp, privateDir, true, true);
          if (validated !== sp) {
            latchedDead = true;
            return false;
          }
        }
      }
      return true;
    };

    if (!checkAllPins() || !ownedPair.verifyLive()) {
      throw hostTransportError("initial_chain_verify_failed");
    }

    // 8. Latch loss and stop sibling immediately on unexpected exit or error of either child.
    const onUnexpectedChildLoss = (): void => {
      latchedDead = true;
      void stopInternal().catch(() => {
        // Bounded stop errors remain reflected via latchedDead; explicit stop() surfaces failure.
      });
    };
    wayvncChild.once("exit", onUnexpectedChildLoss);
    wayvncChild.once("error", onUnexpectedChildLoss);
    websockifyChild.once("exit", onUnexpectedChildLoss);
    websockifyChild.once("error", onUnexpectedChildLoss);
    if (isChildExited(wayvncChild) || isChildExited(websockifyChild)) {
      throw hostTransportError("child_exited_after_bind");
    }

    const boundPair = ownedPair;
    const isCurrent = (): boolean => {
      if (latchedDead || boundPair.isDead()) {
        latchedDead = true;
        return false;
      }
      if (!checkAllPins() || !boundPair.verifyLive()) {
        latchedDead = true;
        return false;
      }
      return true;
    };
    const isLatchedAlive = (): boolean => !latchedDead && boundPair.isLiveFast();

    const transport: PinnedHostDesktopWebsockifyTransport = Object.freeze({
      socketPath: webSocketPath,
      isReady: isCurrent,
      isDrifted: () => !isLatchedAlive(),
      confirmNoClients: async (): Promise<boolean> => {
        if (!isCurrent()) return false;
        let zero = false;
        try {
          zero = (await boundPair.confirmNoClients()) === true;
        } catch {
          zero = false;
        }
        // Unconditionally re-check pins & pair even on false/throw so any drift latches permanently.
        const intact = isCurrent();
        return zero && intact;
      },
    });

    const binding: PinnedHostTransportBinding = {
      socketPath: webSocketPath,
      isCurrent,
      isLatchedAlive,
    };
    if (registration === "production_host") {
      PINNED_HOST_TRANSPORTS.set(transport, binding);
    } else {
      DENIED_VIRTUAL_TRANSPORTS_FOR_TEST.add(transport);
    }

    return Object.freeze({
      transport,
      vncPid: wayvncChild.pid!,
      bridgePid: websockifyChild.pid!,
      stop: stopInternal,
    });
  } catch (err) {
    try {
      await stopInternal();
    } catch {
      throw hostTransportError("stop_unconfirmed");
    }
    if (err instanceof Error && err.message.startsWith("host_transport_")) {
      throw err;
    }
    throw hostTransportError("startup_failed");
  }
}

/**
 * Starts the Furby-owned Linux host desktop transport lifecycle (WayVNC + websockify)
 * over fixed private non-root `/run/user/<uid>/furby-desktop/{vnc,control,web}.sock`
 * bound to the existing owner `/run/user/<uid>/wayland-0` socket.
 *
 * This is the ONLY factory permitted to register a transport in production
 * `PINNED_HOST_TRANSPORTS` (callback-injected production registration is retired).
 * Accepts zero input/config callbacks, inherits zero process.env, opens zero TCP ports,
 * verifies exact direct-child listener ownership via `createOwnedDesktopPair`, and
 * performs bounded exact-child + own-entry cleanup on shutdown, child loss, or startup error.
 */
export async function startDesktopHostTransport(): Promise<StartedDesktopHostTransport> {
  if (process.platform !== "linux" || typeof process.getuid !== "function") {
    throw hostTransportError("posix_uid_required");
  }
  const uid = process.getuid();
  if ((process.umask() & 0o077) !== 0o077) throw hostTransportError("private_umask_required");
  return await startDesktopHostTransportInternal(
    {
      uid,
      lstatBigInt: (p) => fs.lstatSync(p, { bigint: true }),
      mkdirPrivate0700: (dirPath) => fs.mkdirSync(dirPath, { mode: 0o700 }),
      readdirNames: (dirPath) => fs.readdirSync(dirPath),
      createExclusiveEmptyFile0600: (filePath) => {
        const fd = fs.openSync(
          filePath,
          fs.constants.O_CREAT |
            fs.constants.O_EXCL |
            fs.constants.O_WRONLY |
            fs.constants.O_NOFOLLOW,
          0o600,
        );
        fs.closeSync(fd);
      },
      unlinkFile: (filePath) => fs.unlinkSync(filePath),
      rmdirEmpty: (dirPath) => fs.rmdirSync(dirPath),
      spawnChild: (command, args, spawnOptions) =>
        spawn(command, [...args], {
          cwd: spawnOptions.cwd,
          env: { ...spawnOptions.env },
          stdio: [...spawnOptions.stdio],
          shell: false,
        }),
      bindOwnedPair: (pairOpts) => createOwnedDesktopPair(pairOpts),
      startupTimeoutMs: DEFAULT_HOST_STARTUP_TIMEOUT_MS,
      stopGraceMs: DEFAULT_HOST_STOP_GRACE_MS,
      stopKillWaitMs: DEFAULT_HOST_STOP_KILL_WAIT_MS,
      pollIntervalMs: 40,
    },
    "production_host",
  );
}

/**
 * Pure offline synthetic test seam exercising the exact host transport lifecycle.
 * Registers ONLY in DENIED_VIRTUAL_TRANSPORTS_FOR_TEST (NEVER in production PINNED_HOST_TRANSPORTS)
 * and never launches real processes or touches real `/run/user`.
 */
export async function startDesktopHostTransportForTest(
  options: StartDesktopHostTransportForTestOptions,
): Promise<StartedDesktopHostTransport> {
  return await startDesktopHostTransportInternal(
    {
      uid: options.uid,
      lstatBigInt: options.lstatBigInt,
      mkdirPrivate0700: options.mkdirPrivate0700,
      readdirNames: options.readdirNames,
      createExclusiveEmptyFile0600: options.createExclusiveEmptyFile0600,
      unlinkFile: options.unlinkFile,
      rmdirEmpty: options.rmdirEmpty,
      spawnChild: options.spawnChild,
      bindOwnedPair: options.bindOwnedPair,
      startupTimeoutMs: options.startupTimeoutMs ?? 500,
      stopGraceMs: options.stopGraceMs ?? 50,
      stopKillWaitMs: options.stopKillWaitMs ?? 50,
      pollIntervalMs: options.pollIntervalMs ?? 5,
    },
    "virtual_denied",
  );
}

/**
 * Pure synthetic test seam for unit tests; never registers in production PINNED_HOST_TRANSPORTS.
 * Virtual lstatBigInt transports are never registered for dialing; privateRootDir test
 * transports require current non-root UID, forbid /run/user overrides, and require
 * disposableRoot containment on upgrade.
 */
export function createPinnedHostDesktopWebsockifyTransportForTest(
  options: CreatePinnedHostDesktopWebsockifyTransportForTestOptions | undefined,
): PinnedHostDesktopWebsockifyTransport | undefined {
  if (options?.enabled !== true) return undefined;
  if (options.privateRootDir !== undefined) {
    if (options.lstatBigInt !== undefined) {
      throw new Error("Specify either lstatBigInt or privateRootDir in test seam");
    }
    if (process.platform !== "linux" || typeof process.getuid !== "function") {
      throw new Error("Private fixture test transport requires POSIX process.getuid()");
    }
    const currentUid = process.getuid();
    if (!Number.isSafeInteger(currentUid) || currentUid <= 0 || options.uid !== currentUid) {
      throw new Error("Private fixture test transport requires exact current non-root UID");
    }
    const rootDir = options.privateRootDir;
    if (
      typeof rootDir !== "string" ||
      !path.isAbsolute(rootDir) ||
      path.posix.normalize(rootDir) !== rootDir ||
      rootDir === "/run" ||
      isReservedHostRuntimePath(rootDir)
    ) {
      throw new Error("Private fixture test transport forbids /run/user or non-canonical roots");
    }
    let realRootDir: string;
    try {
      realRootDir = fs.realpathSync(rootDir);
    } catch {
      throw new Error("Private fixture test transport root is unavailable");
    }
    if (isReservedHostRuntimePath(realRootDir)) {
      throw new Error("Private fixture test transport forbids /run/user alias roots");
    }
    const privateDir = path.posix.join(rootDir, "furby-desktop");
    const socketPath = path.posix.join(privateDir, "web.sock");
    return createPinnedHostTransportInternal({
      uid: currentUid,
      chain: [
        { path: rootDir, role: "user_dir_0700" },
        { path: privateDir, role: "user_dir_0700" },
        { path: socketPath, role: "user_sock_0600" },
      ],
      privateDir,
      socketPath,
      confirmNoClients: options.confirmNoClients,
      lstatBigInt: (p) => fs.lstatSync(p, { bigint: true }),
      usePrivateFixtureValidator: true,
      registration: "private_fixture_test",
    });
  }
  if (typeof options.lstatBigInt !== "function") {
    throw new Error("Test seam requires lstatBigInt or privateRootDir");
  }
  const { chain, privateDir, socketPath } = buildProductionHostChain(options.uid);
  return createPinnedHostTransportInternal({
    uid: options.uid,
    chain,
    privateDir,
    socketPath,
    confirmNoClients: options.confirmNoClients,
    lstatBigInt: options.lstatBigInt,
    usePrivateFixtureValidator: false,
    registration: "virtual_denied",
  });
}

function isValidUpstreamWebSocketUpgrade(
  res: {
    readonly statusCode?: number;
    readonly httpVersion?: string;
    readonly rawHeaders: readonly string[];
  },
  expectedAccept: string,
): boolean {
  if (res.statusCode !== 101 || res.httpVersion !== "1.1") return false;
  if (
    hasRawHeader(res.rawHeaders, "sec-websocket-protocol") ||
    hasRawHeader(res.rawHeaders, "sec-websocket-extensions")
  ) {
    return false;
  }
  const upgrade = singleRawHeader(res.rawHeaders, "upgrade");
  const connection = singleRawHeader(res.rawHeaders, "connection");
  const accept = singleRawHeader(res.rawHeaders, "sec-websocket-accept");
  if (!upgrade || upgrade.toLowerCase() !== "websocket") return false;
  if (!connection || !hasHttpUpgradeToken(connection)) return false;
  if (!accept || !constantTimeAsciiEqual(accept, expectedAccept)) return false;
  return true;
}

async function unrefDelay(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref();
  });
}

async function waitForStreamClosed(
  isClosed: () => boolean,
  stream: Duplex,
  deadlineMs: number,
): Promise<boolean> {
  if (isClosed() || stream.closed) return true;
  const remaining = deadlineMs - performance.now();
  if (remaining <= 0) return isClosed() || stream.closed;
  return await new Promise<boolean>((resolve) => {
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stream.off("close", onClose);
      resolve(ok);
    };
    const onClose = () => finish(true);
    const timer = setTimeout(
      () => finish(isClosed() || stream.closed),
      remaining,
    );
    timer.unref();
    stream.once("close", onClose);
    if (isClosed() || stream.closed) finish(true);
  });
}

async function awaitBooleanWithDeadline(
  promise: Promise<boolean>,
  deadlineMs: number,
): Promise<boolean | "timeout"> {
  const remaining = deadlineMs - performance.now();
  if (remaining <= 0) return "timeout";
  let settled = false;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<boolean | "timeout">((resolve, reject) => {
      timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve("timeout");
        }
      }, remaining);
      timer.unref();
      promise.then(
        (value) => {
          if (!settled) {
            settled = true;
            resolve(value === true);
          }
        },
        (err) => {
          if (!settled) {
            settled = true;
            reject(err);
          }
        },
      );
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Final Writable forwarding sink with no intervening Transform buffer:
 * checks isLive() synchronously immediately before every dest.write(chunk, cb).
 */
export function createGuardedForwardSink(
  dest: Duplex,
  isLive: () => boolean,
  onDenied: () => void,
): Writable {
  let activeFinish: (() => void) | undefined;
  return new Writable({
    write(chunk, _encoding, callback) {
      if (!isLive() || dest.destroyed || dest.writableEnded) {
        onDenied();
        callback();
        return;
      }
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        if (activeFinish === finish) activeFinish = undefined;
        callback();
      };
      activeFinish = finish;
      try {
        dest.write(chunk, (writeErr) => {
          if (writeErr) onDenied();
          finish();
        });
      } catch {
        onDenied();
        finish();
      }
    },
    destroy(err, callback) {
      activeFinish?.();
      callback(err);
    },
  });
}

export function handleDesktopWebsockifyUpgrade(
  request: {
    readonly method?: string;
    readonly url?: string;
    readonly httpVersion?: string;
    readonly rawHeaders: readonly string[];
  },
  browser: Duplex,
  head: Uint8Array,
  options: DesktopWebsockifyUpgradeOptions,
): void {
  const closeTimeoutMs = Math.max(
    1,
    options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS,
  );
  const guardIntervalMs = Math.max(
    5,
    options.guardIntervalMs ?? DEFAULT_GUARD_INTERVAL_MS,
  );
  const rejectDestroyMs = Math.min(
    100,
    Math.max(10, Math.floor(closeTimeoutMs / 4)),
  );

  // Register browser closure and error tracking BEFORE reservation so an
  // immediate close is never missed by closeViewer.
  let browserClosed = browser.closed;
  let rejectingPreHandshake = false;
  let rejectDestroyTimer: NodeJS.Timeout | undefined;
  let onBrowserClosed: (() => void) | undefined;
  browser.on("error", () => {
    if (!browser.destroyed) browser.destroy();
  });
  browser.once("close", () => {
    browserClosed = true;
    rejectingPreHandshake = false;
    if (rejectDestroyTimer) {
      clearTimeout(rejectDestroyTimer);
      rejectDestroyTimer = undefined;
    }
    onBrowserClosed?.();
  });

  const rejectUpgrade = (status: 403 | 431 | 502 | 503): void => {
    const reason =
      status === 431
        ? "Request Header Fields Too Large"
        : status === 502
          ? "Bad Gateway"
          : status === 503
            ? "Service Unavailable"
            : "Forbidden";
    if (browser.destroyed) return;
    if (browser.writableEnded) {
      browser.destroy();
      return;
    }
    rejectingPreHandshake = true;
    const finishDestroy = () => {
      rejectingPreHandshake = false;
      if (rejectDestroyTimer) {
        clearTimeout(rejectDestroyTimer);
        rejectDestroyTimer = undefined;
      }
      if (!browser.destroyed) browser.destroy();
    };
    rejectDestroyTimer = setTimeout(finishDestroy, rejectDestroyMs);
    rejectDestroyTimer.unref();
    browser.end(
      `HTTP/1.1 ${status} ${reason}\r\nCache-Control: no-store\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`,
      finishDestroy,
    );
  };

  if (browserClosed || browser.destroyed) return;
  if (safeBool(options.isStoppedOrQuiescing, true)) {
    rejectUpgrade(503);
    return;
  }
  if (request.rawHeaders.length > options.maxRawHeaders) {
    rejectUpgrade(431);
    return;
  }
  const transport = options.transport;
  if (
    (request.httpVersion !== undefined && request.httpVersion !== "1.1") ||
    !options.gateway.isActive ||
    !transport ||
    typeof transport.confirmNoClients !== "function" ||
    !safeBool(options.isReady, false)
  ) {
    rejectUpgrade(403);
    return;
  }

  if (DENIED_VIRTUAL_TRANSPORTS_FOR_TEST.has(transport)) {
    rejectUpgrade(403);
    return;
  }
  const pinnedHost = PINNED_HOST_TRANSPORTS.get(transport);
  const pinnedPrivateFixture = pinnedHost
    ? undefined
    : PINNED_PRIVATE_FIXTURE_TRANSPORTS_FOR_TEST.get(transport);
  const pinnedGuard = pinnedHost ?? pinnedPrivateFixture;
  let liveSocketPath: string | null;
  if (pinnedHost) {
    liveSocketPath =
      pinnedHost.socketPath === transport.socketPath && pinnedHost.isCurrent()
        ? pinnedHost.socketPath
        : null;
  } else {
    const validatedFixturePath =
      typeof options.disposableRoot === "string"
        ? validatePrivateFixtureUnixSocketPath(
            transport.socketPath,
            options.disposableRoot,
            true,
          )
        : null;
    if (pinnedPrivateFixture) {
      liveSocketPath =
        validatedFixturePath !== null &&
        validatedFixturePath === pinnedPrivateFixture.socketPath &&
        pinnedPrivateFixture.isCurrent()
          ? validatedFixturePath
          : null;
    } else {
      liveSocketPath = validatedFixturePath;
    }
  }
  if (!liveSocketPath) {
    rejectUpgrade(403);
    return;
  }

  let fenced = false;
  let upstreamAttempted = false;
  let upstreamReq: http.ClientRequest | undefined;
  let upstreamSock: Duplex | undefined;
  let upstreamClosed = false;
  let guardTimer: NodeJS.Timeout | undefined;
  let b2u: Writable | undefined;
  let u2b: Writable | undefined;
  let closePromise: Promise<void> | undefined;
  let reservation: DesktopGatewayReservedStream | null = null;
  let confirmedHandle: DesktopGatewayAdmittedStream | null = null;

  const destroyEndpoints = (): void => {
    if (guardTimer) {
      clearInterval(guardTimer);
      guardTimer = undefined;
    }
    if (b2u) {
      browser.unpipe(b2u);
      if (!b2u.destroyed) b2u.destroy();
    }
    if (u2b) {
      upstreamSock?.unpipe(u2b);
      if (!u2b.destroyed) u2b.destroy();
    }
    if (upstreamReq && !upstreamReq.destroyed) upstreamReq.destroy();
    if (upstreamSock && !upstreamSock.destroyed) upstreamSock.destroy();
    if (!rejectingPreHandshake && !browser.destroyed) browser.destroy();
  };

  const disconnectOwner = (): void => {
    fenced = true;
    destroyEndpoints();
    if (confirmedHandle) {
      confirmedHandle.disconnected();
    } else {
      reservation?.disconnected();
    }
  };

  const trackUpstreamSocket = (sock: Duplex): void => {
    if (upstreamSock === sock) return;
    upstreamSock = sock;
    upstreamClosed = sock.closed;
    sock.on("error", () => {
      if (!sock.destroyed) sock.destroy();
      disconnectOwner();
    });
    sock.once("close", () => {
      upstreamClosed = true;
      disconnectOwner();
    });
  };

  const closeViewer = (): Promise<void> => {
    fenced = true;
    destroyEndpoints();
    if (closePromise) return closePromise;
    closePromise = (async () => {
      const deadline = performance.now() + closeTimeoutMs;
      const browserDone = await waitForStreamClosed(
        () => browserClosed,
        browser,
        deadline,
      );
      if (!upstreamSock && upstreamReq?.socket) {
        trackUpstreamSocket(upstreamReq.socket);
      }
      const upstreamDone = !upstreamAttempted
        ? true
        : upstreamSock
          ? await waitForStreamClosed(
              () => upstreamClosed,
              upstreamSock,
              deadline,
            )
          : false;
      if (!browserDone || !upstreamDone) {
        throw new Error("desktop_websockify_endpoints_not_closed");
      }
      if (upstreamAttempted) {
        let confirmedZero = false;
        while (performance.now() < deadline) {
          const result = await awaitBooleanWithDeadline(
            Promise.resolve().then(() => transport.confirmNoClients()),
            deadline,
          );
          if (result === true && performance.now() <= deadline) {
            confirmedZero = true;
            break;
          }
          if (result === "timeout") break;
          const sleepMs = Math.min(20, deadline - performance.now());
          if (sleepMs <= 0) break;
          await unrefDelay(sleepMs);
        }
        if (!confirmedZero) {
          throw new Error("desktop_websockify_clients_not_zero");
        }
      }
    })();
    return closePromise;
  };

  // Reserve BEFORE dialing upstream: consumes the one-use stream cookie while
  // staying in "ready" under the original 15s deadline until confirm() succeeds.
  const reserved = options.gateway.reserveUpgrade(
    {
      method: request.method,
      url: request.url,
      rawHeaders: request.rawHeaders,
      headLength: head.length,
    },
    closeViewer,
  );
  if (!reserved) {
    rejectUpgrade(403);
    return;
  }
  reservation = reserved;
  onBrowserClosed = disconnectOwner;

  const browserKey = singleRawHeader(request.rawHeaders, "sec-websocket-key");
  if (!browserKey) {
    rejectUpgrade(403);
    disconnectOwner();
    return;
  }

  const isLive = (): boolean => {
    if (fenced || browserClosed || browser.destroyed) return false;
    if (pinnedGuard && !pinnedGuard.isLatchedAlive()) return false;
    if (upstreamSock && (upstreamClosed || upstreamSock.destroyed))
      return false;
    if (safeBool(options.isStoppedOrQuiescing, true)) return false;
    if (!options.gateway.isActive || !safeBool(options.isReady, false)) {
      return false;
    }
    if (confirmedHandle) return confirmedHandle.allowed();
    return reserved.allowed();
  };

  browser.pause();
  browser.once("end", disconnectOwner);
  guardTimer = setInterval(() => {
    if (!isLive() || (pinnedGuard && !pinnedGuard.isCurrent())) {
      disconnectOwner();
    }
  }, guardIntervalMs);
  guardTimer.unref();

  const upstreamKey = randomBytes(16).toString("base64");
  const expectedUpstreamAccept = webSocketAcceptValue(upstreamKey);
  const requestOptions: http.RequestOptions = {
    socketPath: liveSocketPath,
    method: "GET",
    path: "/websockify",
    agent: false,
    headers: {
      Host: "localhost",
      Upgrade: "websocket",
      Connection: "Upgrade",
      "Sec-WebSocket-Version": "13",
      "Sec-WebSocket-Key": upstreamKey,
    },
  };

  // Final custody check runs AFTER browser.pause(), guardTimer setup, and preparing all
  // http.request arguments — catching drift triggered by pause or readiness listeners
  // with zero callbacks remaining before http.request().
  if (!isLive() || (pinnedGuard && !pinnedGuard.isCurrent())) {
    rejectUpgrade(403);
    disconnectOwner();
    return;
  }

  upstreamAttempted = true;

  let req: http.ClientRequest;
  try {
    req = http.request(requestOptions);
  } catch {
    rejectUpgrade(502);
    disconnectOwner();
    return;
  }
  upstreamReq = req;
  if (req.socket) {
    trackUpstreamSocket(req.socket);
  }

  req.on("socket", (sock) => {
    trackUpstreamSocket(sock);
    if (fenced && !sock.destroyed) sock.destroy();
  });

  req.once("error", () => {
    if (!fenced) rejectUpgrade(502);
    disconnectOwner();
  });

  req.once("response", (res) => {
    res.resume();
    if (!fenced) rejectUpgrade(502);
    disconnectOwner();
  });

  req.once("upgrade", (res, sock, upstreamHead) => {
    trackUpstreamSocket(sock);
    sock.pause();

    if (fenced || !isLive() || (pinnedGuard && !pinnedGuard.isCurrent())) {
      if (!fenced) rejectUpgrade(403);
      disconnectOwner();
      return;
    }
    if (!isValidUpstreamWebSocketUpgrade(res, expectedUpstreamAccept)) {
      rejectUpgrade(502);
      disconnectOwner();
      return;
    }

    const browserAccept = webSocketAcceptValue(browserKey);
    const browserHandshake =
      "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${browserAccept}\r\n` +
      "\r\n";

    try {
      browser.write(browserHandshake, (writeErr) => {
        if (
          writeErr ||
          fenced ||
          !isLive() ||
          (pinnedGuard && !pinnedGuard.isCurrent())
        ) {
          disconnectOwner();
          return;
        }
        const handle = reserved.confirm();
        if (!handle) {
          disconnectOwner();
          return;
        }
        confirmedHandle = handle;
        if (fenced || !isLive() || (pinnedGuard && !pinnedGuard.isCurrent())) {
          disconnectOwner();
          return;
        }

        b2u = createGuardedForwardSink(sock, isLive, disconnectOwner);
        u2b = createGuardedForwardSink(browser, isLive, disconnectOwner);
        b2u.on("error", disconnectOwner);
        u2b.on("error", disconnectOwner);
        sock.once("end", disconnectOwner);

        if (upstreamHead.length > 0) {
          u2b.write(upstreamHead);
        }
        browser.pipe(b2u);
        sock.pipe(u2b);
        sock.resume();
      });
    } catch {
      disconnectOwner();
    }
  });

  req.end();
}
