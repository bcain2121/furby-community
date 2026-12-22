// Direct-child Linux ownership verification and supporting wayvncctl zero-client
// evidence for a Furby-owned WayVNC + websockify pair over fixed private Unix sockets.
// No production transport registry, no new listeners/endpoints, and no raw paths/data in logs.
import { spawn } from "node:child_process";
import fs, { type BigIntStats } from "node:fs";
import path from "node:path";

const WAYVNCCTL_BIN = "/usr/bin/wayvncctl";
const PROC_NET_UNIX_PATH = "/proc/self/net/unix";
const OVERFLOW_UID = 65534n;
const MAX_UNIX_SOCKET_PATH_BYTES = 104;
const MAX_PROC_STAT_BYTES = 16_384;
const MAX_PROC_NET_UNIX_BYTES = 262_144;
const MAX_PROC_FD_ENTRIES = 4_096;
const DEFAULT_WAYVNCCTL_TIMEOUT_MS = 1_500;
const MAX_WAYVNCCTL_TIMEOUT_MS = 1_999;
const MAX_WAYVNCCTL_STDOUT_BYTES = 16_384;
const EMPTY_JSON_ARRAY_RE = /^[ \t\r\n]*\[[ \t\r\n]*\][ \t\r\n]*$/u;
const LIVE_PROC_STATES = new Set(["R", "S", "D", "I"]);
const PROC_NET_UNIX_HEADER_RE =
  /^Num\s+RefCount\s+Protocol\s+Flags\s+Type\s+St\s+Inode\s+Path$/u;
const PROC_NET_UNIX_ROW_RE =
  /^[0-9a-fA-F]+:\s+[0-9a-fA-F]+\s+[0-9a-fA-F]+\s+([0-9a-fA-F]{8})\s+([0-9a-fA-F]{4})\s+([0-9a-fA-F]{2})\s+([0-9]+)(?:\s+(.*))?$/u;
const SOCKET_FD_TARGET_RE = /^socket:\[([1-9][0-9]*)\]$/u;
const NUMERIC_FD_RE = /^(?:0|[1-9][0-9]*)$/u;
const UNSIGNED_INT_RE = /^[0-9]+$/u;

export interface OwnedChildProcessLike {
  readonly pid?: number;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  once(event: "exit", listener: (...args: unknown[]) => void): unknown;
  once(event: "error", listener: (...args: unknown[]) => void): unknown;
}

export interface OwnedPairWayvncctlSpawnOptions {
  readonly cwd: "/";
  readonly env: Readonly<{ PATH: "/usr/bin:/bin"; LANG: "C" }>;
  readonly stdio: readonly ["ignore", "pipe", "ignore"];
  readonly shell: false;
}

export interface OwnedPairWayvncctlProcessLike {
  readonly stdout: {
    on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
    on(event: "error", listener: (err: Error) => void): unknown;
    once(event: "end", listener: () => void): unknown;
    destroy(): unknown;
  } | null;
  once(
    event: "close",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
  once(event: "error", listener: (err: Error) => void): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
  kill(signal?: NodeJS.Signals | number): boolean;
}

export interface OwnedDesktopPair {
  /** Pure in-memory latched check (zero /proc or filesystem calls; safe per payload chunk). */
  readonly isLiveFast: () => boolean;
  readonly isDead: () => boolean;
  /** Full Linux /proc listener + starttime/state + bigint fs pin check (latches dead on failure). */
  readonly verifyLive: () => boolean;
  /**
   * Verifies full pair ownership BEFORE and unconditionally AFTER bounded async wayvncctl
   * supporting evidence (stdout end + code 0 + signal null + strict empty JSON array []).
   */
  readonly confirmNoClients: () => Promise<boolean>;
}

export interface CreateOwnedDesktopPairOptions {
  readonly wayvncChild: OwnedChildProcessLike;
  readonly websockifyChild: OwnedChildProcessLike;
  readonly privateDir: string;
  readonly vncSocketPath: string;
  readonly controlSocketPath: string;
  readonly webSocketPath: string;
  readonly timeoutMs?: number;
}

export interface CreateOwnedDesktopPairForTestOptions
  extends CreateOwnedDesktopPairOptions {
  readonly uid: number;
  readonly ppid: number;
  readonly readBoundedUtf8: (targetPath: string, maxBytes: number) => string;
  readonly readdirNames: (dirPath: string) => readonly string[];
  readonly readlink: (linkPath: string) => string;
  readonly lstatBigInt: (targetPath: string) => BigIntStats;
  readonly spawnWayvncctl: (
    command: string,
    args: readonly string[],
    options: OwnedPairWayvncctlSpawnOptions,
  ) => OwnedPairWayvncctlProcessLike;
}

interface OwnedPairSystemOps {
  readonly uid: number;
  readonly ppid: number;
  readonly readBoundedUtf8: (targetPath: string, maxBytes: number) => string;
  readonly readdirNames: (dirPath: string) => readonly string[];
  readonly readlink: (linkPath: string) => string;
  readonly lstatBigInt: (targetPath: string) => BigIntStats;
  readonly spawnWayvncctl: (
    command: string,
    args: readonly string[],
    options: OwnedPairWayvncctlSpawnOptions,
  ) => OwnedPairWayvncctlProcessLike;
}

interface FsPin {
  readonly dev: bigint;
  readonly ino: bigint;
}

interface ProcStatSummary {
  readonly state: string;
  readonly ppid: number;
  readonly starttime: bigint;
}

interface VerifiedSnapshot {
  readonly wayvncStarttime: bigint;
  readonly websockifyStarttime: bigint;
  readonly vncSockfsIno: bigint;
  readonly controlSockfsIno: bigint;
  readonly webSockfsIno: bigint;
  readonly dirPin: FsPin;
  readonly vncPin: FsPin;
  readonly controlPin: FsPin;
  readonly webPin: FsPin;
  readonly ctlBinPin: FsPin;
}

function ownedPairError(code: string): Error {
  const err = new Error(`owned_pair_${code}`) as Error & { code?: string };
  err.code = `owned_pair_${code}`;
  return err;
}

function isCanonicalPrivatePath(targetPath: string): boolean {
  if (
    typeof targetPath !== "string" ||
    targetPath.length === 0 ||
    !path.posix.isAbsolute(targetPath) ||
    path.posix.normalize(targetPath) !== targetPath ||
    /[\0\s]/u.test(targetPath)
  ) {
    return false;
  }
  return true;
}

function validateOwnedSocketPath(socketPath: string, privateDir: string): boolean {
  if (!isCanonicalPrivatePath(socketPath)) return false;
  if (Buffer.byteLength(socketPath, "utf8") > MAX_UNIX_SOCKET_PATH_BYTES) {
    return false;
  }
  return path.posix.dirname(socketPath) === privateDir;
}

/**
 * Requires all target paths to be absent (lstat -> ENOENT) before child launch.
 * Never removes or modifies existing filesystem entries.
 */
export function assertOwnedPairPathsAbsent(
  paths: readonly string[],
  lstatBigInt: (targetPath: string) => BigIntStats = (p) =>
    fs.lstatSync(p, { bigint: true }),
): void {
  for (const targetPath of paths) {
    if (!isCanonicalPrivatePath(targetPath)) {
      throw ownedPairError("invalid_path");
    }
    try {
      lstatBigInt(targetPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT") continue;
      throw ownedPairError("precheck_stat_failed");
    }
    throw ownedPairError("path_exists_before_launch");
  }
}

function readBoundedUtf8Real(targetPath: string, maxBytes: number): string {
  const fd = fs.openSync(targetPath, fs.constants.O_RDONLY);
  try {
    const chunks: Buffer[] = [];
    let total = 0;
    const scratch = Buffer.allocUnsafe(Math.min(8192, maxBytes + 1));
    for (;;) {
      const n = fs.readSync(fd, scratch, 0, scratch.length, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) {
        throw ownedPairError("proc_read_overflow");
      }
      chunks.push(Buffer.from(scratch.subarray(0, n)));
    }
    return Buffer.concat(chunks, total).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function parseProcStat(raw: string, expectedPid: number): ProcStatSummary | null {
  if (
    typeof raw !== "string" ||
    raw.length === 0 ||
    Buffer.byteLength(raw, "utf8") > MAX_PROC_STAT_BYTES
  ) {
    return null;
  }
  const trimmed = raw.endsWith("\n") ? raw.slice(0, -1) : raw;
  const openIdx = trimmed.indexOf(" (");
  const closeIdx = trimmed.lastIndexOf(")");
  if (openIdx <= 0 || closeIdx <= openIdx + 1) return null;
  const pidText = trimmed.slice(0, openIdx);
  if (!UNSIGNED_INT_RE.test(pidText) || Number(pidText) !== expectedPid) {
    return null;
  }
  if (trimmed.slice(closeIdx, closeIdx + 2) !== ") ") return null;
  const rest = trimmed.slice(closeIdx + 2).split(" ");
  // Field 3 (state) -> rest[0], field 4 (ppid) -> rest[1], field 22 (starttime) -> rest[19].
  if (rest.length < 20) return null;
  const state = rest[0]!;
  const ppidText = rest[1]!;
  const startText = rest[19]!;
  if (
    state.length !== 1 ||
    !UNSIGNED_INT_RE.test(ppidText) ||
    !UNSIGNED_INT_RE.test(startText)
  ) {
    return null;
  }
  const ppid = Number(ppidText);
  if (!Number.isSafeInteger(ppid) || ppid <= 0) return null;
  const starttime = BigInt(startText);
  return { state, ppid, starttime };
}

function parseUniqueUnixListeners(
  raw: string,
  targets: readonly [string, string, string],
): Map<string, bigint> | null {
  if (
    typeof raw !== "string" ||
    raw.length === 0 ||
    Buffer.byteLength(raw, "utf8") > MAX_PROC_NET_UNIX_BYTES
  ) {
    return null;
  }
  const lines = raw.split("\n");
  if (lines.length < 2) return null;
  const header = lines[0]!.trim();
  if (!PROC_NET_UNIX_HEADER_RE.test(header)) return null;

  const targetSet = new Set<string>(targets);
  const found = new Map<string, bigint>();
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (line.length === 0) continue;
    const m = PROC_NET_UNIX_ROW_RE.exec(line);
    if (!m) return null;
    const flags = m[1]!;
    const type = m[2]!;
    const state = m[3]!;
    const inodeText = m[4]!;
    const sockPath = m[5] ?? "";
    // Only exact SOCK_STREAM (0001) LISTEN (__SO_ACCEPTCON 00010000) unconnected (01) rows.
    if (flags !== "00010000" || type !== "0001" || state !== "01") continue;
    if (!targetSet.has(sockPath)) continue;
    if (found.has(sockPath)) return null;
    const ino = BigInt(inodeText);
    if (ino <= 0n) return null;
    found.set(sockPath, ino);
  }
  if (found.size !== 3) return null;
  const distinctInos = new Set<bigint>(found.values());
  if (distinctInos.size !== 3) return null;
  return found;
}

function readChildSocketInodes(
  pid: number,
  ops: OwnedPairSystemOps,
): Set<bigint> | null {
  const fdDir = `/proc/${pid}/fd`;
  let entries: readonly string[];
  try {
    entries = ops.readdirNames(fdDir);
  } catch {
    return null;
  }
  if (entries.length > MAX_PROC_FD_ENTRIES) return null;
  const sockInos = new Set<bigint>();
  for (const name of entries) {
    if (!NUMERIC_FD_RE.test(name)) continue;
    let target: string;
    try {
      target = ops.readlink(`${fdDir}/${name}`);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT") continue;
      return null;
    }
    const m = SOCKET_FD_TARGET_RE.exec(target);
    if (m) {
      sockInos.add(BigInt(m[1]!));
    }
  }
  return sockInos;
}

function isValidPrivateDir(st: BigIntStats, expectedUid: bigint): boolean {
  return (
    !st.isSymbolicLink() &&
    st.isDirectory() &&
    st.uid === expectedUid &&
    (st.mode & 0o7777n) === 0o700n
  );
}

function isValidPrivateSocket(
  st: BigIntStats,
  expectedUid: bigint,
  requireExact0600: boolean,
): boolean {
  const perm = st.mode & 0o7777n;
  const modeOk = requireExact0600
    ? perm === 0o600n
    : perm === 0o600n || perm === 0o700n;
  return (
    !st.isSymbolicLink() &&
    st.isSocket() &&
    st.uid === expectedUid &&
    modeOk &&
    st.nlink === 1n
  );
}

function isValidWayvncctlBinary(st: BigIntStats, expectedUid: bigint): boolean {
  return (
    !st.isSymbolicLink() &&
    st.isFile() &&
    st.uid !== expectedUid &&
    (st.uid === 0n || st.uid === OVERFLOW_UID) &&
    (st.mode & 0o022n) === 0n &&
    (st.mode & 0o111n) !== 0n
  );
}

function isStrictEmptyJsonArray(raw: string): boolean {
  if (typeof raw !== "string" || !EMPTY_JSON_ARRAY_RE.test(raw)) return false;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.length === 0;
  } catch {
    return false;
  }
}

function queryWayvncctlZeroClients(options: {
  readonly controlSocketPath: string;
  readonly timeoutMs: number;
  readonly spawnWayvncctl: (
    command: string,
    args: readonly string[],
    spawnOptions: OwnedPairWayvncctlSpawnOptions,
  ) => OwnedPairWayvncctlProcessLike;
}): Promise<boolean> {
  if (
    !Number.isSafeInteger(options.timeoutMs) ||
    options.timeoutMs <= 0 ||
    options.timeoutMs > MAX_WAYVNCCTL_TIMEOUT_MS
  ) {
    return Promise.resolve(false);
  }
  const args: readonly string[] = [
    "-S",
    options.controlSocketPath,
    "-j",
    "client-list",
  ];
  const spawnOptions: OwnedPairWayvncctlSpawnOptions = {
    cwd: "/",
    env: { PATH: "/usr/bin:/bin", LANG: "C" },
    stdio: ["ignore", "pipe", "ignore"],
    shell: false,
  };

  const startedAt = performance.now();
  const deadline = startedAt + options.timeoutMs;
  if (!Number.isFinite(startedAt) || !Number.isFinite(deadline)) {
    return Promise.resolve(false);
  }

  let child: OwnedPairWayvncctlProcessLike;
  try {
    child = options.spawnWayvncctl(WAYVNCCTL_BIN, args, spawnOptions);
  } catch {
    return Promise.resolve(false);
  }

  return new Promise<boolean>((resolve) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    let failed = false;
    let stdoutEnded = false;
    let childClosed = false;
    let childErrored = false;
    let timer: NodeJS.Timeout | undefined;

    const cleanupOnFailure = (): void => {
      const noop = (): void => {};
      try {
        child.on("error", noop);
      } catch {}
      try {
        child.stdout?.on("error", noop);
      } catch {}
      if (!childClosed && !childErrored) {
        try {
          child.kill("SIGKILL");
        } catch {}
      }
      if (!stdoutEnded) {
        try {
          child.stdout?.destroy();
        } catch {}
      }
    };

    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      chunks.length = 0;
      if (!ok) cleanupOnFailure();
      resolve(ok);
    };

    const remainingMs = deadline - performance.now();
    if (!Number.isFinite(remainingMs) || remainingMs <= 0) {
      failed = true;
      finish(false);
      return;
    }

    timer = setTimeout(() => {
      failed = true;
      finish(false);
    }, remainingMs);

    const stdout = child.stdout;
    if (!stdout) {
      failed = true;
      finish(false);
      return;
    }

    stdout.on("error", () => {
      failed = true;
      finish(false);
    });
    stdout.once("end", () => {
      stdoutEnded = true;
    });
    stdout.on("data", (chunk: Buffer | string) => {
      if (settled || failed) return;
      if (stdoutEnded) {
        failed = true;
        finish(false);
        return;
      }
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      if (totalBytes + buf.length > MAX_WAYVNCCTL_STDOUT_BYTES) {
        failed = true;
        finish(false);
        return;
      }
      totalBytes += buf.length;
      chunks.push(buf);
    });
    child.once("error", () => {
      childErrored = true;
      failed = true;
      finish(false);
    });
    child.once("close", (code, signal) => {
      childClosed = true;
      if (settled) return;
      const now = performance.now();
      if (
        failed ||
        !stdoutEnded ||
        code !== 0 ||
        signal !== null ||
        !Number.isFinite(now) ||
        now > deadline
      ) {
        finish(false);
        return;
      }
      const raw = Buffer.concat(chunks, totalBytes).toString("utf8");
      finish(isStrictEmptyJsonArray(raw));
    });
  });
}

function sameFsPin(a: FsPin, b: FsPin): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function createOwnedDesktopPairInternal(
  options: CreateOwnedDesktopPairOptions,
  ops: OwnedPairSystemOps,
): OwnedDesktopPair {
  if (!Number.isSafeInteger(ops.uid) || ops.uid <= 0) {
    throw ownedPairError("invalid_uid");
  }
  if (!Number.isSafeInteger(ops.ppid) || ops.ppid <= 0) {
    throw ownedPairError("invalid_ppid");
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_WAYVNCCTL_TIMEOUT_MS;
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs <= 0 ||
    timeoutMs > MAX_WAYVNCCTL_TIMEOUT_MS
  ) {
    throw ownedPairError("invalid_timeout");
  }
  if (!isCanonicalPrivatePath(options.privateDir)) {
    throw ownedPairError("invalid_dir");
  }
  const { vncSocketPath, controlSocketPath, webSocketPath } = options;
  if (
    !validateOwnedSocketPath(vncSocketPath, options.privateDir) ||
    !validateOwnedSocketPath(controlSocketPath, options.privateDir) ||
    !validateOwnedSocketPath(webSocketPath, options.privateDir) ||
    new Set([vncSocketPath, controlSocketPath, webSocketPath]).size !== 3
  ) {
    throw ownedPairError("invalid_socket_paths");
  }

  const { wayvncChild, websockifyChild } = options;
  const wayvncPid = wayvncChild.pid;
  const websockifyPid = websockifyChild.pid;
  if (
    typeof wayvncPid !== "number" ||
    !Number.isSafeInteger(wayvncPid) ||
    wayvncPid <= 0 ||
    typeof websockifyPid !== "number" ||
    !Number.isSafeInteger(websockifyPid) ||
    websockifyPid <= 0 ||
    wayvncPid === websockifyPid
  ) {
    throw ownedPairError("invalid_child_pids");
  }

  const expectedUid = BigInt(ops.uid);
  const targets: readonly [string, string, string] = [
    vncSocketPath,
    controlSocketPath,
    webSocketPath,
  ];

  const isChildrenHandleLive = (): boolean =>
    wayvncChild.exitCode === null &&
    wayvncChild.signalCode === null &&
    websockifyChild.exitCode === null &&
    websockifyChild.signalCode === null;

  const readLiveChildStat = (pid: number): ProcStatSummary | null => {
    let raw: string;
    try {
      raw = ops.readBoundedUtf8(`/proc/${pid}/stat`, MAX_PROC_STAT_BYTES);
    } catch {
      return null;
    }
    const parsed = parseProcStat(raw, pid);
    if (
      !parsed ||
      !LIVE_PROC_STATES.has(parsed.state) ||
      parsed.ppid !== ops.ppid
    ) {
      return null;
    }
    return parsed;
  };

  const inspectSnapshot = (
    pinned: VerifiedSnapshot | undefined,
  ): VerifiedSnapshot | null => {
    if (!isChildrenHandleLive()) return null;

    // 1. Read child starttime/state/ppid BEFORE scanning /proc/self/net/unix, fds, and fs.
    const wvBefore = readLiveChildStat(wayvncPid);
    const wsBefore = readLiveChildStat(websockifyPid);
    if (!wvBefore || !wsBefore) return null;
    if (
      pinned &&
      (wvBefore.starttime !== pinned.wayvncStarttime ||
        wsBefore.starttime !== pinned.websockifyStarttime)
    ) {
      return null;
    }

    // 2. Verify unique LISTEN sockets in /proc/self/net/unix (Flags=00010000, Type=0001, St=01).
    let unixRaw: string;
    try {
      unixRaw = ops.readBoundedUtf8(PROC_NET_UNIX_PATH, MAX_PROC_NET_UNIX_BYTES);
    } catch {
      return null;
    }
    const listeners = parseUniqueUnixListeners(unixRaw, targets);
    if (!listeners) return null;
    const vncSockfsIno = listeners.get(vncSocketPath)!;
    const controlSockfsIno = listeners.get(controlSocketPath)!;
    const webSockfsIno = listeners.get(webSocketPath)!;
    if (
      pinned &&
      (vncSockfsIno !== pinned.vncSockfsIno ||
        controlSockfsIno !== pinned.controlSockfsIno ||
        webSockfsIno !== pinned.webSockfsIno)
    ) {
      return null;
    }

    // 3. Verify exact sockfs ownership via /proc/<childPid>/fd (strict role separation).
    const wvFds = readChildSocketInodes(wayvncPid, ops);
    const wsFds = readChildSocketInodes(websockifyPid, ops);
    if (!wvFds || !wsFds) return null;
    if (
      !wvFds.has(vncSockfsIno) ||
      !wvFds.has(controlSockfsIno) ||
      wvFds.has(webSockfsIno)
    ) {
      return null;
    }
    if (
      !wsFds.has(webSockfsIno) ||
      wsFds.has(vncSockfsIno) ||
      wsFds.has(controlSockfsIno)
    ) {
      return null;
    }

    // 4. Verify independent bigint filesystem pins for privateDir, all 3 sockets, and wayvncctl.
    let dirSt: BigIntStats;
    let vncSt: BigIntStats;
    let controlSt: BigIntStats;
    let webSt: BigIntStats;
    let ctlBinSt: BigIntStats;
    try {
      dirSt = ops.lstatBigInt(options.privateDir);
      vncSt = ops.lstatBigInt(vncSocketPath);
      controlSt = ops.lstatBigInt(controlSocketPath);
      webSt = ops.lstatBigInt(webSocketPath);
      ctlBinSt = ops.lstatBigInt(WAYVNCCTL_BIN);
    } catch {
      return null;
    }
    if (
      !isValidPrivateDir(dirSt, expectedUid) ||
      !isValidPrivateSocket(vncSt, expectedUid, false) ||
      !isValidPrivateSocket(controlSt, expectedUid, false) ||
      !isValidPrivateSocket(webSt, expectedUid, true) ||
      !isValidWayvncctlBinary(ctlBinSt, expectedUid)
    ) {
      return null;
    }
    const sockFsIds = new Set<string>([
      `${vncSt.dev}:${vncSt.ino}`,
      `${controlSt.dev}:${controlSt.ino}`,
      `${webSt.dev}:${webSt.ino}`,
    ]);
    if (sockFsIds.size !== 3) return null;

    const dirPin: FsPin = { dev: dirSt.dev, ino: dirSt.ino };
    const vncPin: FsPin = { dev: vncSt.dev, ino: vncSt.ino };
    const controlPin: FsPin = { dev: controlSt.dev, ino: controlSt.ino };
    const webPin: FsPin = { dev: webSt.dev, ino: webSt.ino };
    const ctlBinPin: FsPin = { dev: ctlBinSt.dev, ino: ctlBinSt.ino };
    if (
      pinned &&
      (!sameFsPin(dirPin, pinned.dirPin) ||
        !sameFsPin(vncPin, pinned.vncPin) ||
        !sameFsPin(controlPin, pinned.controlPin) ||
        !sameFsPin(webPin, pinned.webPin) ||
        !sameFsPin(ctlBinPin, pinned.ctlBinPin))
    ) {
      return null;
    }

    // 5. Re-read child starttime/state/ppid + handles AFTER all scans to prevent PID-reuse TOCTOU.
    const wvAfter = readLiveChildStat(wayvncPid);
    const wsAfter = readLiveChildStat(websockifyPid);
    if (
      !wvAfter ||
      !wsAfter ||
      wvAfter.starttime !== wvBefore.starttime ||
      wsAfter.starttime !== wsBefore.starttime ||
      !isChildrenHandleLive()
    ) {
      return null;
    }

    return {
      wayvncStarttime: wvBefore.starttime,
      websockifyStarttime: wsBefore.starttime,
      vncSockfsIno,
      controlSockfsIno,
      webSockfsIno,
      dirPin,
      vncPin,
      controlPin,
      webPin,
      ctlBinPin,
    };
  };

  const initial = inspectSnapshot(undefined);
  if (!initial) {
    throw ownedPairError("initial_verification_failed");
  }

  let latchedDead = false;
  const latchDead = (): void => {
    latchedDead = true;
  };
  wayvncChild.once("exit", latchDead);
  wayvncChild.once("error", latchDead);
  websockifyChild.once("exit", latchDead);
  websockifyChild.once("error", latchDead);
  if (!isChildrenHandleLive()) {
    latchedDead = true;
    throw ownedPairError("initial_verification_failed");
  }

  const verifyLive = (): boolean => {
    if (latchedDead) return false;
    const snap = inspectSnapshot(initial);
    if (!snap || latchedDead) {
      latchedDead = true;
      return false;
    }
    return true;
  };

  return Object.freeze({
    isLiveFast: () => !latchedDead && isChildrenHandleLive(),
    isDead: () => latchedDead || !isChildrenHandleLive(),
    verifyLive,
    confirmNoClients: async (): Promise<boolean> => {
      if (!verifyLive()) return false;
      let zero = false;
      try {
        zero = await queryWayvncctlZeroClients({
          controlSocketPath,
          timeoutMs,
          spawnWayvncctl: ops.spawnWayvncctl,
        });
      } catch {
        zero = false;
      }
      // Unconditionally re-verify pair after async probe so any loss/drift latches dead.
      const stillLive = verifyLive();
      return zero && stillLive;
    },
  });
}

/**
 * Verifies and pins a live Furby-owned WayVNC + websockify direct-child pair on Linux.
 * Uses only real /proc, lstatSync(bigint), and direct /usr/bin/wayvncctl spawn.
 */
export function createOwnedDesktopPair(
  options: CreateOwnedDesktopPairOptions,
): OwnedDesktopPair {
  if (typeof process.getuid !== "function") {
    throw ownedPairError("posix_uid_required");
  }
  const uid = process.getuid();
  return createOwnedDesktopPairInternal(options, {
    uid,
    ppid: process.pid,
    readBoundedUtf8: readBoundedUtf8Real,
    readdirNames: (dirPath) => fs.readdirSync(dirPath),
    readlink: (linkPath) => fs.readlinkSync(linkPath),
    lstatBigInt: (p) => fs.lstatSync(p, { bigint: true }),
    spawnWayvncctl: (command, args, spawnOptions) =>
      spawn(command, [...args], {
        cwd: spawnOptions.cwd,
        env: { ...spawnOptions.env },
        stdio: [...spawnOptions.stdio],
        shell: false,
      }),
  });
}

/**
 * Pure synthetic unit-test seam for desktop-owned-pair verification logic.
 * Never registers in any production transport registry or touches real /proc or host sockets.
 */
export function createOwnedDesktopPairForTest(
  options: CreateOwnedDesktopPairForTestOptions,
): OwnedDesktopPair {
  return createOwnedDesktopPairInternal(options, {
    uid: options.uid,
    ppid: options.ppid,
    readBoundedUtf8: options.readBoundedUtf8,
    readdirNames: options.readdirNames,
    readlink: options.readlink,
    lstatBigInt: options.lstatBigInt,
    spawnWayvncctl: options.spawnWayvncctl,
  });
}
