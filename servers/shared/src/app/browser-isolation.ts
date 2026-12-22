import crypto from 'node:crypto';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fsSync, { type Stats } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';

export const DEFAULT_BROWSER_ISOLATION_LAUNCHER = '/usr/local/libexec/furby-browser-launch';
export const DEFAULT_BROWSER_ISOLATION_GRANT_FILE = '/etc/furby-browser-isolation/grant.json';
export const DEFAULT_BROWSER_ISOLATION_POLICY_FILE = '/run/furby-browser-isolation/policy.json';

export const DISPLAY_DESCRIPTOR_FORMAT = 'furby-browser-display/v1';
export const DISPLAY_MODE_RESTRICTED_WAYLAND = 'restricted-wayland-v1';
export const DISPLAY_HOST_SOCKET_PATH = '/run/furby-browser-isolation/desktop/wayland-0';
export const DISPLAY_MAX_LIFETIME_NS = 300_000_000_000n;
export const EPOCH_FINGERPRINT_FORMAT = 'furby-browser-epoch/v1';
export const LAUNCHER_VERIFIED_LEGACY_LINE = 'ISOLATION_VERIFIED';
export const LAUNCHER_VERIFIED_EPOCH_LINE = 'ISOLATION_VERIFIED_EPOCH_V1';
/**
 * Exact SHA-256 of the trusted root-owned legacy headless-only installed launcher at
 * `/usr/local/libexec/furby-browser-launch`. Legacy `VERIFY_ONLY` / silent-stdin mode is
 * selected SOLELY when this exact digest is pinned at the fixed launcher path AND display
 * is absent (`display === null`).
 *
 * Operator rollback implication:
 * - No timeout-to-run or error-triggered downgrade exists in either TS or Python.
 * - Rolling back ONLY the app server against a newly installed epoch-bound launcher will
 *   fail closed because the new launcher requires explicit `RUN_EPOCH` in both display and
 *   headless modes; operators must roll back `/usr/local/libexec/furby-browser-launch`
 *   together with an older app build.
 * - Replacing `/usr/local/libexec/furby-browser-launch` with any other legacy digest or
 *   activating display while the legacy launcher is installed also fails closed, and
 *   swapping the launcher binary mid-session fails `assertPolicyCurrent()` and pre-spawn
 *   digest checks until the server restarts and re-pins the installed binary.
 */
export const LEGACY_HEADLESS_ONLY_LAUNCHER_SHA256 =
  '4b230be31f8de68e4918a25bea3420a5d0d4121e4a54d7ea2f5e1db2645e2e89';

const HEX64_RE = /^[0-9a-f]{64}$/;
const MAX_LAUNCHER_BYTES = 2 * 1024 * 1024;

const DISPLAY_REQUIRED_KEYS = [
  'format',
  'mode',
  'sessionId',
  'grantId',
  'workerUid',
  'workerGid',
  'socketPath',
  'socketDev',
  'socketIno',
  'expiresMonotonicNs',
] as const;

const UUID4_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const STRICT_JSON_INT_RE = /^-?(?:0|[1-9][0-9]*)$/;
const JSON_NUMBER_PREFIX_RE = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/;
const MAX_ISOLATION_JSON_BYTES = 65_536;
const MAX_JSON_DEPTH = 16;
const MAX_JSON_NUMBER_CHARS = 64;

type StrictJsonPrimitive = string | number | bigint | boolean | null;
export type StrictJsonValue = StrictJsonPrimitive | StrictJsonArray | StrictJsonObject;
type StrictJsonArray = StrictJsonValue[];
export type StrictJsonObject = { [key: string]: StrictJsonValue };

const grantSchema = z
  .object({
    format: z.literal('furby-browser-isolation-grant/v1'),
    enabled: z.literal(true),
    grantId: z.uuid(),
    installationId: z.uuid(),
    designatedDeviceId: z.uuid(),
    mainStateRoot: z.string().min(1),
    engineRoot: z.string().min(1),
    workerScriptPath: z.string().min(1),
    releaseWorkerSha256: z.string().regex(/^[0-9a-f]{64}$/),
    profileDir: z.string().min(1),
    sliceUnit: z.string().min(1),
    workerUser: z.string().regex(/^[a-z_][a-z0-9_-]{0,31}$/),
    workerUid: z.number().int().positive(),
    workerGid: z.number().int().positive(),
    updatedAt: z.string(),
  })
  .strict();

const policySchema = z
  .object({
    format: z.literal('furby-browser-isolation-policy/v2'),
    state: z.literal('active'),
    grantId: z.uuid(),
    workerUser: z.string().regex(/^[a-z_][a-z0-9_-]{0,31}$/),
    workerUid: z.number().int().positive(),
    workerGid: z.number().int().positive(),
    sliceUnit: z.string().min(1),
    sliceCgroupDir: z.string().startsWith('/sys/fs/cgroup/'),
    netnsNftPath: z.string().min(1),
    netnsNftSha256: z.string().regex(/^[0-9a-f]{64}$/),
    dnsV4: z.array(z.string()).min(1),
    dnsV6: z.array(z.string()),
    onlinkV4: z.array(z.string()),
    onlinkV6: z.array(z.string()),
    hostAddressesSha256: z.string().regex(/^[0-9a-f]{64}$/),
    updatedAt: z.string(),
  })
  .strict();

export type VerifiedIsolationGrant = z.infer<typeof grantSchema>;
export type VerifiedIsolationPolicy = z.infer<typeof policySchema>;

export interface VerifiedDisplayDescriptor {
  readonly format: typeof DISPLAY_DESCRIPTOR_FORMAT;
  readonly mode: typeof DISPLAY_MODE_RESTRICTED_WAYLAND;
  readonly sessionId: string;
  readonly grantId: string;
  readonly workerUid: bigint;
  readonly workerGid: bigint;
  readonly socketPath: typeof DISPLAY_HOST_SOCKET_PATH;
  readonly socketDev: bigint;
  readonly socketIno: bigint;
  readonly expiresMonotonicNs: bigint;
}

export interface IsolationEpochState {
  readonly grant: VerifiedIsolationGrant;
  readonly policy: VerifiedIsolationPolicy;
  readonly display: VerifiedDisplayDescriptor | null;
}

export type LauncherProtocolMode = 'epoch_v1' | 'legacy_headless_only';

export interface PinnedIsolationEpoch {
  readonly grantId: string;
  readonly installationId: string;
  readonly designatedDeviceId: string;
  readonly releaseWorkerSha256: string;
  readonly netnsNftSha256: string;
  readonly display: VerifiedDisplayDescriptor | null;
  readonly fingerprint: string;
  readonly launcherSha256: string;
  readonly protocolMode: LauncherProtocolMode;
}

export interface LauncherVerifyRequest {
  readonly mode: 'verify_epoch' | 'verify_legacy';
  readonly commandLine: string;
  readonly expectedResponseLine: string;
  readonly epochFingerprint: string;
}

export interface SpawnedLauncherProcessLike {
  readonly stdin: {
    readonly destroyed?: boolean;
    readonly writableEnded?: boolean;
    write(
      chunk: string,
      encoding: BufferEncoding,
      callback?: (error?: Error | null) => void,
    ): boolean;
    on(event: 'error', listener: (err: Error) => void): unknown;
    off(event: 'error', listener: (err: Error) => void): unknown;
    destroy(): unknown;
  } | null;
  readonly stdout?: {
    on?(event: 'error', listener: (err: Error) => void): unknown;
    destroy?(): unknown;
  } | null;
  readonly stderr?: {
    on?(event: 'error', listener: (err: Error) => void): unknown;
    destroy?(): unknown;
  } | null;
  on?(event: 'error', listener: (err: Error) => void): unknown;
  kill(signal?: NodeJS.Signals | number): boolean;
}

/**
 * Minimal read-only synchronous status bound to a real driver's previously pinned
 * restricted display epoch and monotonic deadline. Absent (`undefined`) when display
 * is inactive (headless) or legacy.
 *
 * NOT a readiness signal on its own: callers MUST pair this with an independent host
 * transport / compositor / broker liveness witness before advertising readiness or
 * admitting viewer streams. Performs zero disk I/O and exposes no raw metadata.
 */
export interface BrowserIsolationDisplayStatus {
  /**
   * Synchronous in-memory + monotonic-clock check (no disk polling). Returns `true`
   * only while the pinned display epoch has not latched unavailable and the monotonic
   * clock has not failed, rolled back, or reached `expiresMonotonicNs`.
   */
  isDisplayEpochActive(): boolean;
  /** True once the pinned display epoch has permanently latched unavailable. */
  isDisplayEpochLatchedUnavailable(): boolean;
}

export interface BrowserIsolationDriver {
  readonly designatedDeviceId: string;
  /** Present ONLY when pinned to an active restricted display epoch (absent for headless/legacy). */
  readonly displayStatus?: BrowserIsolationDisplayStatus;
  assertPolicyCurrent(): Promise<void>;
  observeDisplay?(): Promise<{ alive(): boolean; stop(): Promise<void> }>;
  spawnWorker(): ChildProcessWithoutNullStreams;
}

interface DisplayStatusBinding {
  readonly pinned: PinnedIsolationEpoch;
  readonly latch: () => void;
}

// Module-private registry binding genuine session-owned displayStatus handles to their exact pinned epoch and latch.
const DISPLAY_STATUS_BINDINGS = new WeakMap<
  BrowserIsolationDisplayStatus,
  DisplayStatusBinding
>();

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isPlainStrictObject(value: StrictJsonValue | undefined): value is StrictJsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Strict RFC 8259 JSON object parser with zero dependencies:
 * - Rejects duplicate keys at any depth (matching `furby-browser-launch.py`).
 * - Decodes JSON integers losslessly into `bigint` (preserving values > 2^53) while
 *   keeping floats/exponents (`1.0`, `1e5`, `-0`) as `number` so strict int checks fail closed.
 * - Uses null-prototype objects and enforces bounded size and nesting depth.
 */
export function parseStrictIsolationJsonObject(raw: string, label: string): StrictJsonObject {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new Error(`Empty JSON input in ${label}`);
  }
  if (Buffer.byteLength(raw, 'utf8') > MAX_ISOLATION_JSON_BYTES) {
    throw new Error(`JSON input exceeds maximum size in ${label}`);
  }

  let idx = 0;
  const len = raw.length;

  const skipWs = () => {
    while (idx < len) {
      const ch = raw.charCodeAt(idx);
      if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) idx++;
      else break;
    }
  };

  const parseString = (): string => {
    if (raw.charCodeAt(idx) !== 0x22) {
      throw new Error(`Expected JSON string in ${label}`);
    }
    const start = idx;
    idx++;
    while (idx < len) {
      const code = raw.charCodeAt(idx);
      if (code < 0x20) {
        throw new Error(`Unescaped control character in JSON string in ${label}`);
      }
      if (code === 0x5c) {
        idx += 2;
        if (idx > len) throw new Error(`Unterminated escape in JSON string in ${label}`);
        continue;
      }
      if (code === 0x22) {
        idx++;
        const decoded: unknown = JSON.parse(raw.slice(start, idx));
        if (typeof decoded !== 'string') {
          throw new Error(`Malformed JSON string in ${label}`);
        }
        return decoded;
      }
      idx++;
    }
    throw new Error(`Unterminated JSON string in ${label}`);
  };

  const parseNumber = (): number | bigint => {
    const match = JSON_NUMBER_PREFIX_RE.exec(raw.slice(idx, idx + MAX_JSON_NUMBER_CHARS + 1));
    if (!match) {
      throw new Error(`Invalid JSON number in ${label}`);
    }
    const token = match[0];
    if (token.length > MAX_JSON_NUMBER_CHARS) {
      throw new Error(`JSON number exceeds maximum length in ${label}`);
    }
    idx += token.length;
    if (idx < len) {
      const next = raw.charCodeAt(idx);
      if (
        (next >= 0x30 && next <= 0x39) ||
        next === 0x2e ||
        next === 0x65 ||
        next === 0x45 ||
        next === 0x2b ||
        next === 0x2d
      ) {
        throw new Error(`Malformed JSON number token in ${label}`);
      }
    }
    if (STRICT_JSON_INT_RE.test(token) && token !== '-0') {
      return BigInt(token);
    }
    const num = Number(token);
    if (!Number.isFinite(num)) {
      throw new Error(`Non-finite JSON number in ${label}`);
    }
    return num;
  };

  const parseValue = (depth: number): StrictJsonValue => {
    if (depth > MAX_JSON_DEPTH) {
      throw new Error(`JSON nesting depth exceeded in ${label}`);
    }
    skipWs();
    if (idx >= len) throw new Error(`Unexpected end of JSON in ${label}`);
    const ch = raw.charCodeAt(idx);
    if (ch === 0x7b) return parseObject(depth + 1);
    if (ch === 0x5b) return parseArray(depth + 1);
    if (ch === 0x22) return parseString();
    if (ch === 0x2d || (ch >= 0x30 && ch <= 0x39)) return parseNumber();
    if (raw.startsWith('true', idx)) {
      idx += 4;
      return true;
    }
    if (raw.startsWith('false', idx)) {
      idx += 5;
      return false;
    }
    if (raw.startsWith('null', idx)) {
      idx += 4;
      return null;
    }
    throw new Error(`Unexpected JSON token in ${label}`);
  };

  const parseArray = (depth: number): StrictJsonArray => {
    idx++; // '['
    const out: StrictJsonArray = [];
    skipWs();
    if (idx < len && raw.charCodeAt(idx) === 0x5d) {
      idx++;
      return out;
    }
    while (idx < len) {
      out.push(parseValue(depth));
      skipWs();
      if (idx >= len) throw new Error(`Unterminated JSON array in ${label}`);
      const sep = raw.charCodeAt(idx);
      if (sep === 0x2c) {
        idx++;
        continue;
      }
      if (sep === 0x5d) {
        idx++;
        return out;
      }
      throw new Error(`Expected comma or closing bracket in JSON array in ${label}`);
    }
    throw new Error(`Unterminated JSON array in ${label}`);
  };

  const parseObject = (depth: number): StrictJsonObject => {
    idx++; // '{'
    const out = Object.create(null) as StrictJsonObject;
    skipWs();
    if (idx < len && raw.charCodeAt(idx) === 0x7d) {
      idx++;
      return out;
    }
    while (idx < len) {
      skipWs();
      const key = parseString();
      if (hasOwn(out, key)) {
        throw new Error(`Duplicate JSON key in ${label}: ${key}`);
      }
      skipWs();
      if (idx >= len || raw.charCodeAt(idx) !== 0x3a) {
        throw new Error(`Expected colon after JSON key in ${label}`);
      }
      idx++;
      out[key] = parseValue(depth);
      skipWs();
      if (idx >= len) throw new Error(`Unterminated JSON object in ${label}`);
      const sep = raw.charCodeAt(idx);
      if (sep === 0x2c) {
        idx++;
        continue;
      }
      if (sep === 0x7d) {
        idx++;
        return out;
      }
      throw new Error(`Expected comma or closing brace in JSON object in ${label}`);
    }
    throw new Error(`Unterminated JSON object in ${label}`);
  };

  skipWs();
  if (idx >= len || raw.charCodeAt(idx) !== 0x7b) {
    throw new Error(`Top-level JSON value must be an object in ${label}`);
  }
  const root = parseObject(1);
  skipWs();
  if (idx !== len) {
    throw new Error(`Unexpected trailing JSON content in ${label}`);
  }
  return root;
}

function strictPositiveSafeInt(value: StrictJsonValue | undefined, field: string): number {
  if (typeof value !== 'bigint' || value <= 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`Field ${field} must be a positive safe integer`);
  }
  return Number(value);
}

function normalizeObjectWithoutDisplay(
  rawObj: StrictJsonObject,
  label: string,
): Record<string, unknown> {
  const normalized: Record<string, unknown> = {};
  for (const key of Object.keys(rawObj)) {
    if (key === 'display') continue;
    const val = rawObj[key];
    const value =
      key === 'workerUid' || key === 'workerGid'
        ? strictPositiveSafeInt(val, `${label}.${key}`)
        : val;
    Object.defineProperty(normalized, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return normalized;
}

function readMonotonicClockNs(clock: () => bigint): bigint {
  const nowNs = clock();
  if (typeof nowNs !== 'bigint' || nowNs < 0n) {
    throw new Error('Monotonic clock returned an invalid nanosecond reading');
  }
  return nowNs;
}

function validateSingleDisplayDescriptor(
  raw: StrictJsonValue | undefined,
  grant: VerifiedIsolationGrant,
  nowNs: bigint,
): VerifiedDisplayDescriptor {
  if (!isPlainStrictObject(raw)) {
    throw new Error('Display grant and policy descriptors must be objects');
  }
  const keys = Object.keys(raw);
  if (keys.length !== DISPLAY_REQUIRED_KEYS.length) {
    throw new Error('Display descriptor keys must match exact v1 schema');
  }
  for (const reqKey of DISPLAY_REQUIRED_KEYS) {
    if (!hasOwn(raw, reqKey)) {
      throw new Error('Display descriptor keys must match exact v1 schema');
    }
  }

  const format = raw['format'];
  const mode = raw['mode'];
  const sessionId = raw['sessionId'];
  const grantId = raw['grantId'];
  const workerUid = raw['workerUid'];
  const workerGid = raw['workerGid'];
  const socketPath = raw['socketPath'];
  const socketDev = raw['socketDev'];
  const socketIno = raw['socketIno'];
  const expiresMonotonicNs = raw['expiresMonotonicNs'];

  if (
    typeof format !== 'string' ||
    typeof mode !== 'string' ||
    typeof sessionId !== 'string' ||
    typeof grantId !== 'string' ||
    typeof socketPath !== 'string'
  ) {
    throw new Error('Display descriptor string fields must be strings');
  }
  if (
    typeof workerUid !== 'bigint' ||
    typeof workerGid !== 'bigint' ||
    typeof socketDev !== 'bigint' ||
    typeof socketIno !== 'bigint' ||
    typeof expiresMonotonicNs !== 'bigint'
  ) {
    throw new Error('Display descriptor integer fields must be exact integers');
  }

  if (format !== DISPLAY_DESCRIPTOR_FORMAT) {
    throw new Error('Unsupported display descriptor format');
  }
  if (mode !== DISPLAY_MODE_RESTRICTED_WAYLAND) {
    throw new Error('Unsupported display mode');
  }
  if (!UUID4_RE.test(sessionId)) {
    throw new Error('Invalid display sessionId UUIDv4');
  }
  if (grantId !== grant.grantId) {
    throw new Error('Display grantId does not match trusted grant');
  }
  if (workerUid !== BigInt(grant.workerUid) || workerUid <= 0n) {
    throw new Error('Display workerUid does not match trusted grant');
  }
  if (workerGid !== BigInt(grant.workerGid) || workerGid <= 0n) {
    throw new Error('Display workerGid does not match trusted grant');
  }
  if (socketPath !== DISPLAY_HOST_SOCKET_PATH) {
    throw new Error('Display socketPath must match fixed restricted desktop socket');
  }
  if (socketDev < 0n) {
    throw new Error('Invalid display socketDev');
  }
  if (socketIno <= 0n) {
    throw new Error('Invalid display socketIno');
  }
  if (expiresMonotonicNs <= nowNs) {
    throw new Error('Display grant/policy descriptor expired');
  }
  if (expiresMonotonicNs > nowNs + DISPLAY_MAX_LIFETIME_NS) {
    throw new Error('Display grant/policy lifetime exceeds 300s maximum');
  }

  return Object.freeze({
    format,
    mode,
    sessionId,
    grantId,
    workerUid,
    workerGid,
    socketPath,
    socketDev,
    socketIno,
    expiresMonotonicNs,
  });
}

export function displayDescriptorsEqual(
  a: VerifiedDisplayDescriptor | null,
  b: VerifiedDisplayDescriptor | null,
): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.format === b.format &&
    a.mode === b.mode &&
    a.sessionId === b.sessionId &&
    a.grantId === b.grantId &&
    a.workerUid === b.workerUid &&
    a.workerGid === b.workerGid &&
    a.socketPath === b.socketPath &&
    a.socketDev === b.socketDev &&
    a.socketIno === b.socketIno &&
    a.expiresMonotonicNs === b.expiresMonotonicNs
  );
}

/**
 * Pure validation of raw grant.json and policy.json strings, including optional matched
 * restricted display metadata (lossless bigint integer parsing; never silently stripped).
 */
export function verifyIsolationGrantAndPolicyJson(options: {
  grantRaw: string;
  policyRaw: string;
  leaseRaw?: string;
  installationId: string;
  expectedDeviceId: string;
  realStateRoot: string;
  expectedWorkerSha256: string;
  hostNetworkFingerprint: string;
  currentUid?: number;
  monotonicClockNs?: () => bigint;
}): IsolationEpochState {
  const rawGrant = parseStrictIsolationJsonObject(options.grantRaw, 'grant.json');
  const rawPolicy = parseStrictIsolationJsonObject(options.policyRaw, 'policy.json');

  const grant = grantSchema.parse(normalizeObjectWithoutDisplay(rawGrant, 'grant.json'));
  const policy = policySchema.parse(normalizeObjectWithoutDisplay(rawPolicy, 'policy.json'));

  if (
    grant.installationId !== options.installationId ||
    grant.designatedDeviceId !== options.expectedDeviceId ||
    grant.mainStateRoot !== options.realStateRoot ||
    grant.releaseWorkerSha256 !== options.expectedWorkerSha256
  ) {
    throw new Error('Admin grant does not match this installation, device, state root, or release');
  }
  if (options.currentUid !== undefined && grant.workerUid === options.currentUid) {
    throw new Error('Worker UID must be distinct from main Furby UID');
  }
  if (
    policy.grantId !== grant.grantId ||
    policy.workerUser !== grant.workerUser ||
    policy.workerUid !== grant.workerUid ||
    policy.workerGid !== grant.workerGid
  ) {
    throw new Error('Active isolation policy does not match trusted admin grant');
  }
  if (policy.hostAddressesSha256 !== options.hostNetworkFingerprint) {
    throw new Error('Live host network addresses drifted from active isolation policy');
  }

  if (options.leaseRaw !== undefined) {
    if (hasOwn(rawGrant, 'display') || hasOwn(rawPolicy, 'display') || Buffer.byteLength(options.leaseRaw) > 4096)
      throw new Error('Conflicting or oversized display lease');
    const lease = parseStrictIsolationJsonObject(options.leaseRaw, 'lease.json');
    if (Object.keys(lease).length !== 4 || !isPlainStrictObject(lease.display) ||
        lease.format !== 'furby-display-lease/v1' ||
        lease.grantSha256 !== crypto.createHash('sha256').update(options.grantRaw).digest('hex') ||
        lease.policySha256 !== crypto.createHash('sha256').update(options.policyRaw).digest('hex'))
      throw new Error('Display lease does not match the active installation');
    rawGrant.display = lease.display;
    rawPolicy.display = lease.display;
  }
  const hasGrantDisplay = hasOwn(rawGrant, 'display');
  const hasPolicyDisplay = hasOwn(rawPolicy, 'display');
  let display: VerifiedDisplayDescriptor | null = null;
  if (hasGrantDisplay !== hasPolicyDisplay) {
    throw new Error('Partial display grant/policy configuration is forbidden');
  }
  if (hasGrantDisplay && hasPolicyDisplay) {
    const nowNs = readMonotonicClockNs(options.monotonicClockNs ?? (() => process.hrtime.bigint()));
    const grantDisplay = validateSingleDisplayDescriptor(rawGrant['display'], grant, nowNs);
    const policyDisplay = validateSingleDisplayDescriptor(rawPolicy['display'], grant, nowNs);
    if (!displayDescriptorsEqual(grantDisplay, policyDisplay)) {
      throw new Error('Display policy descriptor drifted from trusted grant');
    }
    display = grantDisplay;
  }

  return Object.freeze({ grant, policy, display });
}

function assertCanonicalEpochString(value: string, label: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.includes('\n') ||
    value.includes('\r')
  ) {
    throw new Error(`Invalid canonical isolation epoch field: ${label}`);
  }
  return value;
}

function assertHex64Fingerprint(fingerprint: string): string {
  if (typeof fingerprint !== 'string' || !HEX64_RE.test(fingerprint)) {
    throw new Error('Invalid isolation epoch fingerprint');
  }
  return fingerprint;
}

/**
 * Computes the canonical SHA-256 fingerprint of a validated isolation epoch across
 * grant identity, worker hash, netns digest, and exact ordered v1 display fields.
 */
export function computeIsolationEpochFingerprint(state: IsolationEpochState): string {
  const lines: string[] = [
    EPOCH_FINGERPRINT_FORMAT,
    `grantId=${assertCanonicalEpochString(state.grant.grantId, 'grantId')}`,
    `installationId=${assertCanonicalEpochString(state.grant.installationId, 'installationId')}`,
    `designatedDeviceId=${assertCanonicalEpochString(state.grant.designatedDeviceId, 'designatedDeviceId')}`,
    `releaseWorkerSha256=${assertCanonicalEpochString(state.grant.releaseWorkerSha256, 'releaseWorkerSha256')}`,
    `netnsNftSha256=${assertCanonicalEpochString(state.policy.netnsNftSha256, 'netnsNftSha256')}`,
  ];
  if (state.display === null) {
    lines.push('display=absent');
  } else {
    const d = state.display;
    lines.push(
      'display=present',
      `format=${assertCanonicalEpochString(d.format, 'display.format')}`,
      `mode=${assertCanonicalEpochString(d.mode, 'display.mode')}`,
      `sessionId=${assertCanonicalEpochString(d.sessionId, 'display.sessionId')}`,
      `displayGrantId=${assertCanonicalEpochString(d.grantId, 'display.grantId')}`,
      `workerUid=${d.workerUid.toString(10)}`,
      `workerGid=${d.workerGid.toString(10)}`,
      `socketPath=${assertCanonicalEpochString(d.socketPath, 'display.socketPath')}`,
      `socketDev=${d.socketDev.toString(10)}`,
      `socketIno=${d.socketIno.toString(10)}`,
      `expiresMonotonicNs=${d.expiresMonotonicNs.toString(10)}`,
    );
  }
  return crypto.createHash('sha256').update(lines.join('\n'), 'utf8').digest('hex');
}

export function formatLauncherVerifyEpochCommand(fingerprint: string): string {
  return `VERIFY_EPOCH ${assertHex64Fingerprint(fingerprint)}\n`;
}

export function formatLauncherRunEpochCommand(fingerprint: string): string {
  return `RUN_EPOCH ${assertHex64Fingerprint(fingerprint)}\n`;
}

function safeCall(fn: (() => unknown) | undefined): void {
  if (!fn) return;
  try {
    fn();
  } catch {
    // Best-effort cleanup on already-closed or custom test handles.
  }
}

function createIdempotentChildAbort(
  child: SpawnedLauncherProcessLike,
  onAbort?: () => void,
): () => void {
  let aborted = false;
  return (): void => {
    if (aborted) return;
    aborted = true;
    safeCall(onAbort);
    const noop = (): void => {};
    safeCall(() => child.on?.('error', noop));
    safeCall(() => child.stdin?.on('error', noop));
    safeCall(() => child.stdout?.on?.('error', noop));
    safeCall(() => child.stderr?.on?.('error', noop));
    safeCall(() => child.kill('SIGKILL'));
    safeCall(() => child.stdin?.destroy());
    safeCall(() => child.stdout?.destroy?.());
    safeCall(() => child.stderr?.destroy?.());
  };
}

/**
 * Synchronously writes the exact `RUN_EPOCH <fp>\n` binding line to a newly spawned
 * launcher's stdin pipe, idempotently killing the child and destroying stdio once on
 * any write failure.
 */
export function writeRunEpochCommandOrKill(
  child: SpawnedLauncherProcessLike,
  fingerprint: string,
  abortChild?: () => void,
): void {
  const commandLine = formatLauncherRunEpochCommand(fingerprint);
  const stdin = child.stdin;
  const doAbort = abortChild ?? createIdempotentChildAbort(child);
  let failed = false;
  const failHard = (): void => {
    if (failed) return;
    failed = true;
    doAbort();
  };

  if (!stdin || stdin.destroyed || stdin.writableEnded) {
    failHard();
    throw new Error('Isolation launcher stdin unavailable for epoch binding');
  }

  const onStdinError = (): void => {
    failHard();
  };
  stdin.on('error', onStdinError);
  try {
    stdin.write(commandLine, 'ascii', (err) => {
      if (err) {
        failHard();
        return;
      }
      if (!failed) {
        stdin.off('error', onStdinError);
      }
    });
  } catch (err) {
    failHard();
    throw err;
  }
}

/**
 * Selects launcher protocol strictly from the fixed installed launcher path, pinned
 * root-owned launcher SHA-256, and display state — never via error-triggered downgrade.
 */
export function resolveLauncherProtocolMode(options: {
  launcherPath: string;
  launcherSha256: string;
  display: VerifiedDisplayDescriptor | null;
}): LauncherProtocolMode {
  if (options.launcherPath !== DEFAULT_BROWSER_ISOLATION_LAUNCHER) {
    throw new Error('Isolation launcher path must match fixed installed launcher');
  }
  const sha = assertHex64Fingerprint(options.launcherSha256);
  if (sha === LEGACY_HEADLESS_ONLY_LAUNCHER_SHA256) {
    if (options.display !== null) {
      throw new Error(
        'Legacy installed isolation launcher cannot be used with active display epoch',
      );
    }
    return 'legacy_headless_only';
  }
  return 'epoch_v1';
}

export function assertPinnedLauncherDigestMatches(
  pinned: PinnedIsolationEpoch,
  currentLauncherSha256: string,
): void {
  const checked = assertHex64Fingerprint(currentLauncherSha256);
  if (checked !== pinned.launcherSha256) {
    throw new Error('Installed isolation launcher digest drifted from pinned value');
  }
}

export function assertPinnedIsolationEpochMatches(
  pinned: PinnedIsolationEpoch,
  current: IsolationEpochState,
): void {
  if (
    current.grant.grantId !== pinned.grantId ||
    current.grant.installationId !== pinned.installationId ||
    current.grant.designatedDeviceId !== pinned.designatedDeviceId ||
    current.grant.releaseWorkerSha256 !== pinned.releaseWorkerSha256 ||
    current.policy.netnsNftSha256 !== pinned.netnsNftSha256
  ) {
    throw new Error('Isolation grant or netns policy epoch changed');
  }
  if (!displayDescriptorsEqual(pinned.display, current.display)) {
    throw new Error('Isolation display descriptor epoch changed or revoked');
  }
  if (computeIsolationEpochFingerprint(current) !== pinned.fingerprint) {
    throw new Error('Isolation epoch fingerprint drifted');
  }
}

function readStrictMonotonicClockNs(monotonicClockNs: () => bigint): bigint {
  const nowNs = monotonicClockNs();
  if (typeof nowNs !== 'bigint' || nowNs < 0n) {
    throw new Error('Monotonic clock returned an invalid nanosecond reading');
  }
  return nowNs;
}

/**
 * Pins initial grant/policy/display epoch and installed launcher SHA-256, runs one exact
 * preflight verification (zero downgrade or retry on failure), and re-checks both the
 * pinned epoch and launcher digest immediately after preflight and on every
 * `assertPolicyCurrent()`.
 *
 * When pinned to an active restricted display epoch (`display !== null`), exposes a
 * minimal read-only synchronous `displayStatus` bound to the pinned monotonic deadline.
 * Any observed `assertPolicyCurrent()` failure, clock error/invalid reading, monotonic
 * rollback, or exact expiry permanently latches that display unavailable and fences
 * subsequent display assertions (including concurrent stale successes) and spawns.
 * Headless/legacy sessions keep `displayStatus` absent and behavior unchanged.
 */
export async function createPinnedIsolationEpochSession(options: {
  readAndValidate: () => Promise<IsolationEpochState>;
  readLauncherSha256: () => Promise<string>;
  verifyLauncher: (request: LauncherVerifyRequest) => Promise<void>;
  launcherPath?: string;
  monotonicClockNs?: () => bigint;
}): Promise<{
  readonly designatedDeviceId: string;
  readonly pinned: PinnedIsolationEpoch;
  readonly requireExplicitRunEpoch: boolean;
  readonly displayStatus?: BrowserIsolationDisplayStatus;
  assertPolicyCurrent(): Promise<void>;
}> {
  const launcherPath = options.launcherPath ?? DEFAULT_BROWSER_ISOLATION_LAUNCHER;
  const monotonicClockNs = options.monotonicClockNs ?? (() => process.hrtime.bigint());
  const initial = await options.readAndValidate();
  const initialLauncherSha256 = assertHex64Fingerprint(await options.readLauncherSha256());
  const protocolMode = resolveLauncherProtocolMode({
    launcherPath,
    launcherSha256: initialLauncherSha256,
    display: initial.display,
  });
  const fingerprint = computeIsolationEpochFingerprint(initial);
  const pinned: PinnedIsolationEpoch = Object.freeze({
    grantId: initial.grant.grantId,
    installationId: initial.grant.installationId,
    designatedDeviceId: initial.grant.designatedDeviceId,
    releaseWorkerSha256: initial.grant.releaseWorkerSha256,
    netnsNftSha256: initial.policy.netnsNftSha256,
    display: initial.display,
    fingerprint,
    launcherSha256: initialLauncherSha256,
    protocolMode,
  });

  let preVerifyClockNs: bigint | null = null;
  if (pinned.display !== null) {
    preVerifyClockNs = readStrictMonotonicClockNs(monotonicClockNs);
    if (preVerifyClockNs >= pinned.display.expiresMonotonicNs) {
      throw new Error('Display grant/policy descriptor expired');
    }
  }

  const verifyRequest: LauncherVerifyRequest =
    protocolMode === 'legacy_headless_only'
      ? Object.freeze({
          mode: 'verify_legacy',
          commandLine: 'VERIFY_ONLY\n',
          expectedResponseLine: LAUNCHER_VERIFIED_LEGACY_LINE,
          epochFingerprint: fingerprint,
        })
      : Object.freeze({
          mode: 'verify_epoch',
          commandLine: formatLauncherVerifyEpochCommand(fingerprint),
          expectedResponseLine: LAUNCHER_VERIFIED_EPOCH_LINE,
          epochFingerprint: fingerprint,
        });

  await options.verifyLauncher(verifyRequest);

  const [afterVerify, afterLauncherSha256] = await Promise.all([
    options.readAndValidate(),
    options.readLauncherSha256(),
  ]);
  assertPinnedIsolationEpochMatches(pinned, afterVerify);
  assertPinnedLauncherDigestMatches(pinned, afterLauncherSha256);

  const requireExplicitRunEpoch = protocolMode !== 'legacy_headless_only';

  // Headless / legacy: preserve exact legacy behavior with no displayStatus and no clock reads.
  if (pinned.display === null) {
    return {
      designatedDeviceId: initial.grant.designatedDeviceId,
      pinned,
      requireExplicitRunEpoch,
      async assertPolicyCurrent() {
        const [current, currentLauncherSha256] = await Promise.all([
          options.readAndValidate(),
          options.readLauncherSha256(),
        ]);
        assertPinnedIsolationEpochMatches(pinned, current);
        assertPinnedLauncherDigestMatches(pinned, currentLauncherSha256);
      },
    };
  }

  const expiresMonotonicNs = pinned.display.expiresMonotonicNs;
  const postVerifyClockNs = readStrictMonotonicClockNs(monotonicClockNs);
  if (
    (preVerifyClockNs !== null && postVerifyClockNs < preVerifyClockNs) ||
    postVerifyClockNs >= expiresMonotonicNs
  ) {
    throw new Error('Pinned display epoch clock rolled back or expired during verification');
  }

  let displayLatchedUnavailable = false;
  let lastObservedMonotonicNs = postVerifyClockNs;

  const latchDisplayUnavailable = (): void => {
    displayLatchedUnavailable = true;
  };

  const checkDisplayClockOrLatch = (): boolean => {
    if (displayLatchedUnavailable) return false;
    let nowNs: bigint;
    try {
      nowNs = readStrictMonotonicClockNs(monotonicClockNs);
    } catch {
      latchDisplayUnavailable();
      return false;
    }
    if (nowNs < lastObservedMonotonicNs || nowNs >= expiresMonotonicNs) {
      latchDisplayUnavailable();
      return false;
    }
    lastObservedMonotonicNs = nowNs;
    return true;
  };

  const displayStatus: BrowserIsolationDisplayStatus = Object.freeze({
    isDisplayEpochActive(): boolean {
      return checkDisplayClockOrLatch();
    },
    isDisplayEpochLatchedUnavailable(): boolean {
      return displayLatchedUnavailable;
    },
  });
  DISPLAY_STATUS_BINDINGS.set(displayStatus, {
    pinned,
    latch: latchDisplayUnavailable,
  });

  return {
    designatedDeviceId: initial.grant.designatedDeviceId,
    pinned,
    requireExplicitRunEpoch,
    displayStatus,
    async assertPolicyCurrent() {
      if (!checkDisplayClockOrLatch()) {
        throw new Error('Pinned display epoch is permanently unavailable');
      }
      // Validate and latch synchronously in each branch's catch (zero microtask gap, no waiting on sibling).
      const checkEpoch = async (): Promise<void> => {
        try {
          assertPinnedIsolationEpochMatches(pinned, await options.readAndValidate());
        } catch (err) {
          latchDisplayUnavailable();
          throw err;
        }
      };
      const checkLauncher = async (): Promise<void> => {
        try {
          assertPinnedLauncherDigestMatches(pinned, await options.readLauncherSha256());
        } catch (err) {
          latchDisplayUnavailable();
          throw err;
        }
      };
      await Promise.all([checkEpoch(), checkLauncher()]);
      // Fence concurrent stale success: re-check latch and monotonic clock AFTER async I/O.
      if (!checkDisplayClockOrLatch()) {
        throw new Error('Pinned display epoch is permanently unavailable');
      }
    },
  };
}

/**
 * Re-verifies the pinned installed launcher digest immediately before spawning and
 * synchronously writes `RUN_EPOCH <fp>\n` unless explicitly pinned to the legacy
 * headless-only launcher digest. For display epochs, requires the session-owned
 * `displayStatus` handle and fences spawn if the display is expired or latched unavailable.
 */
export function spawnPinnedIsolationWorker<T extends SpawnedLauncherProcessLike>(options: {
  pinned: PinnedIsolationEpoch;
  readLauncherSha256Sync: () => string;
  spawnProcess: () => T;
  displayStatus?: BrowserIsolationDisplayStatus;
}): T {
  const displayBinding =
    options.pinned.display !== null && options.displayStatus
      ? DISPLAY_STATUS_BINDINGS.get(options.displayStatus)
      : undefined;
  const displayLatch =
    displayBinding && displayBinding.pinned === options.pinned
      ? displayBinding.latch
      : undefined;

  if (options.pinned.display !== null) {
    if (!options.displayStatus || !displayLatch) {
      throw new Error(
        'Display epoch spawn requires session-owned displayStatus handle for exact pinned epoch',
      );
    }
    if (!options.displayStatus.isDisplayEpochActive()) {
      throw new Error('Pinned display epoch is permanently unavailable');
    }
  }

  let currentLauncherSha256: string;
  try {
    currentLauncherSha256 = options.readLauncherSha256Sync();
    assertPinnedLauncherDigestMatches(options.pinned, currentLauncherSha256);
  } catch (err) {
    displayLatch?.();
    throw err;
  }

  if (
    options.pinned.display !== null &&
    !options.displayStatus!.isDisplayEpochActive()
  ) {
    throw new Error('Pinned display epoch is permanently unavailable');
  }

  if (options.pinned.protocolMode === 'legacy_headless_only') {
    if (
      options.pinned.display !== null ||
      options.pinned.launcherSha256 !== LEGACY_HEADLESS_ONLY_LAUNCHER_SHA256
    ) {
      throw new Error(
        'Legacy launcher protocol requires pinned legacy digest and absent display',
      );
    }
    return options.spawnProcess();
  }

  let child: T;
  try {
    child = options.spawnProcess();
  } catch (err) {
    displayLatch?.();
    throw err;
  }

  const abortChild = createIdempotentChildAbort(child, displayLatch);
  if (options.pinned.display !== null) {
    // Final synchronous check AFTER spawnProcess() and BEFORE writing RUN_EPOCH.
    let stillActive = false;
    try {
      stillActive = options.displayStatus!.isDisplayEpochActive() === true;
    } catch {
      stillActive = false;
    }
    if (!stillActive) {
      abortChild();
      throw new Error('Pinned display epoch is permanently unavailable');
    }
  }

  try {
    writeRunEpochCommandOrKill(child, options.pinned.fingerprint, abortChild);
  } catch (err) {
    abortChild();
    throw err;
  }
  return child;
}

/**
 * Pure in-process canonical host interface fingerprint (`os.networkInterfaces()`).
 * Never spawns a child process or blocks AppServer's event loop, and matches
 * Python `ipaddress.ip_address(...).compressed` (RFC 5952) byte-for-byte.
 */
export function computeHostNetworkFingerprintInProcess(): string {
  const entries = new Set<string>();
  for (const [ifname, list] of Object.entries(os.networkInterfaces())) {
    if (ifname === 'lo' || !list) continue;
    for (const info of list) {
      if (info.internal || !info.cidr) continue;
      if (info.family !== 'IPv4' && info.family !== 'IPv6') continue;
      const slashIdx = info.cidr.indexOf('/');
      if (slashIdx <= 0) continue;
      const addr = info.cidr.slice(0, slashIdx).split('%')[0]!.toLowerCase();
      const prefix = info.cidr.slice(slashIdx + 1);
      entries.add(`${ifname}|${info.family}|${addr}/${prefix}`);
    }
  }
  const sorted = [...entries].sort();
  return crypto.createHash('sha256').update(sorted.join('\n'), 'utf8').digest('hex');
}

function assertRootOwnedSegmentStat(
  st: Stats,
  isLeaf: boolean,
  requireExecutableLeaf: boolean,
): void {
  if (st.isSymbolicLink()) {
    throw new Error('Isolation path must not traverse symlinks');
  }
  if (isLeaf ? !st.isFile() : !st.isDirectory()) {
    throw new Error('Isolation path segment has unexpected file type');
  }
  if (st.uid !== 0 || (st.mode & 0o022) !== 0) {
    throw new Error(
      'Production isolation file and parent directories must be root-owned and non-writable',
    );
  }
  if (isLeaf && requireExecutableLeaf && (st.mode & 0o111) === 0) {
    throw new Error('Isolation launcher binary is not executable');
  }
}

async function assertRootOwnedPathChainAsync(
  targetPath: string,
  requireExecutableLeaf: boolean,
): Promise<Stats> {
  if (!path.isAbsolute(targetPath)) {
    throw new Error('Isolation path must be absolute');
  }
  const segments = targetPath.split(path.sep).filter(Boolean);
  if (segments.length === 0) {
    throw new Error('Isolation path must not be root directory');
  }
  let cursor: string = path.sep;
  let leafStat: Stats | undefined;
  for (let i = 0; i < segments.length; i++) {
    cursor = i === 0 ? path.join(path.sep, segments[0]!) : path.join(cursor, segments[i]!);
    const st = await fs.lstat(cursor);
    const isLeaf = i === segments.length - 1;
    assertRootOwnedSegmentStat(st, isLeaf, requireExecutableLeaf);
    if (isLeaf) leafStat = st;
  }
  return leafStat!;
}

function assertRootOwnedPathChainSync(
  targetPath: string,
  requireExecutableLeaf: boolean,
): Stats {
  if (!path.isAbsolute(targetPath)) {
    throw new Error('Isolation path must be absolute');
  }
  const segments = targetPath.split(path.sep).filter(Boolean);
  if (segments.length === 0) {
    throw new Error('Isolation path must not be root directory');
  }
  let cursor: string = path.sep;
  let leafStat: Stats | undefined;
  for (let i = 0; i < segments.length; i++) {
    cursor = i === 0 ? path.join(path.sep, segments[0]!) : path.join(cursor, segments[i]!);
    const st = fsSync.lstatSync(cursor);
    const isLeaf = i === segments.length - 1;
    assertRootOwnedSegmentStat(st, isLeaf, requireExecutableLeaf);
    if (isLeaf) leafStat = st;
  }
  return leafStat!;
}

function assertOpenedLauncherStatMatches(
  leafStat: Stats,
  fdStat: Stats,
): void {
  assertRootOwnedSegmentStat(fdStat, true, true);
  if (fdStat.dev !== leafStat.dev || fdStat.ino !== leafStat.ino) {
    throw new Error('Isolation launcher identity changed while reading digest');
  }
  if (fdStat.size <= 0 || fdStat.size > MAX_LAUNCHER_BYTES) {
    throw new Error('Isolation launcher binary size is invalid');
  }
}

async function readInstalledLauncherSha256Async(launcherPath: string): Promise<string> {
  if (launcherPath !== DEFAULT_BROWSER_ISOLATION_LAUNCHER) {
    throw new Error('Isolation launcher path must match fixed installed launcher');
  }
  await assertRootOwnedPathChainAsync('/usr/bin/sudo', true);
  const leafStat = await assertRootOwnedPathChainAsync(launcherPath, true);
  const openFlags = fsSync.constants.O_RDONLY | (fsSync.constants.O_NOFOLLOW ?? 0);
  const handle = await fs.open(launcherPath, openFlags);
  try {
    const fdStat = await handle.stat();
    assertOpenedLauncherStatMatches(leafStat, fdStat);
    const bytes = await handle.readFile();
    return crypto.createHash('sha256').update(bytes).digest('hex');
  } finally {
    await handle.close();
  }
}

function readInstalledLauncherSha256Sync(launcherPath: string): string {
  if (launcherPath !== DEFAULT_BROWSER_ISOLATION_LAUNCHER) {
    throw new Error('Isolation launcher path must match fixed installed launcher');
  }
  assertRootOwnedPathChainSync('/usr/bin/sudo', true);
  const leafStat = assertRootOwnedPathChainSync(launcherPath, true);
  const openFlags = fsSync.constants.O_RDONLY | (fsSync.constants.O_NOFOLLOW ?? 0);
  const fd = fsSync.openSync(launcherPath, openFlags);
  try {
    const fdStat = fsSync.fstatSync(fd);
    assertOpenedLauncherStatMatches(leafStat, fdStat);
    const bytes = fsSync.readFileSync(fd);
    return crypto.createHash('sha256').update(bytes).digest('hex');
  } finally {
    fsSync.closeSync(fd);
  }
}

async function observePinnedDisplay(
  display: BrowserIsolationDisplayStatus, pinned: PinnedIsolationEpoch, checkPolicy: () => Promise<void>,
) {
  const binding = DISPLAY_STATUS_BINDINGS.get(display);
  if (!binding || binding.pinned !== pinned || !pinned.display || !display.isDisplayEpochActive())
    throw new Error('Missing display authority');
  const launcher = DEFAULT_BROWSER_ISOLATION_LAUNCHER;
  assertPinnedLauncherDigestMatches(pinned, readInstalledLauncherSha256Sync(launcher));
  const child = spawn('/usr/bin/sudo', ['-n', '--', launcher], {
    cwd: '/', env: { PATH: '/usr/bin:/bin', LANG: 'C' }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  let dead = false, closing = false, last = -Infinity, pending = '', checking = false;
  let ready!: (ok: boolean) => void;
  const started = new Promise<boolean>((resolve) => { ready = resolve; });
  const revoke = () => {
    if (!closing) binding.latch();
    dead = true;
    ready(false);
  };
  for (const stream of [child.stdin, child.stdout, child.stderr]) stream.on('error', revoke);
  child.stderr.on('data', revoke);
  child.on('error', revoke);
  child.once('exit', revoke);
  child.stdout.once('end', revoke);
  child.stdout.on('data', (chunk: Buffer) => {
    if (dead || chunk.length > 256) return revoke();
    pending += chunk.toString('latin1');
    while (pending.startsWith('LIVE\n')) {
      if (last !== -Infinity && performance.now() - last >= 500) return revoke();
      last = performance.now();
      pending = pending.slice(5);
      ready(true);
    }
    if (!'LIVE\n'.startsWith(pending)) revoke();
  });
  const alive = () => {
    if (dead || !display.isDisplayEpochActive() || performance.now() - last >= 500) {
      revoke();
      return false;
    }
    return true;
  };
  let policyTimer: NodeJS.Timeout | undefined;
  let stopping: Promise<void> | undefined;
  const stop = () => stopping ??= (async () => {
    closing = dead = true;
    binding.latch();
    clearInterval(policyTimer);
    child.stdin.end();
    let timeout: NodeJS.Timeout | undefined;
    try {
      await Promise.race([closed, new Promise<never>((_, reject) => {
        timeout = setTimeout(() => { child.kill('SIGTERM'); reject(new Error('Observer stop unconfirmed')); }, 2000);
      })]);
    } finally { clearTimeout(timeout); }
  })();
  const deadline = setTimeout(revoke, 3500);
  try {
    if (!display.isDisplayEpochActive()) throw new Error('Expired display');
    child.stdin.write(`WATCH_EPOCH ${pinned.fingerprint}\n`);
    if (!(await started) || !alive()) throw new Error('Display observer unavailable');
    policyTimer = setInterval(() => {
      if (!alive() || checking) return;
      checking = true;
      void checkPolicy().catch(revoke).finally(() => { checking = false; });
    }, 1000);
    policyTimer.unref();
    return Object.freeze({ alive, stop });
  } catch (error) {
    await stop();
    throw error;
  } finally { clearTimeout(deadline); }
}

async function runZeroArgLauncherVerifyPipeAsync(
  launcherPath: string,
  request: LauncherVerifyRequest,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    // Zero CLI arguments passed to launcher; pipes/socketpairs only (`['pipe', 'pipe', 'pipe']`).
    const child = spawn('/usr/bin/sudo', ['-n', '--', launcherPath], {
      cwd: '/',
      env: { PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let settled = false;
    const finish = (err?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve();
    };
    const failAndKill = (err: Error): void => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore if already exited.
      }
      try {
        child.stdin.destroy();
      } catch {
        // Ignore if already destroyed.
      }
      finish(err);
    };
    const timer = setTimeout(() => {
      failAndKill(new Error('Isolation preflight timed out'));
    }, 8000);
    timer.unref();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (stdout.length < 4096) stdout += chunk;
    });
    child.stderr.resume();
    child.once('error', (err) => {
      finish(err);
    });
    child.once('close', (code, signal) => {
      if (
        code === 0 &&
        signal === null &&
        stdout === `${request.expectedResponseLine}\n`
      ) {
        finish();
      } else {
        finish(new Error('Isolation launcher preflight failed'));
      }
    });
    child.stdin.on('error', () => {
      failAndKill(new Error('Isolation launcher stdin write failed'));
    });
    try {
      child.stdin.end(request.commandLine, 'ascii');
    } catch {
      failAndKill(new Error('Isolation launcher stdin write failed'));
    }
  });
}

async function readDisplayLease(): Promise<string | undefined> {
  const dir = path.dirname(DISPLAY_HOST_SOCKET_PATH);
  const directory = await fs.lstat(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!directory) return undefined;
  // A partial runtime must never be interpreted as an absent display.
  if (!directory.isDirectory() || directory.uid !== 0 || directory.gid !== 0 || (directory.mode & 0o7777) !== 0o711)
    throw new Error('Invalid display runtime custody');
  const file = path.join(dir, 'lease.json');
  const before = await assertRootOwnedPathChainAsync(file, false);
  if (before.gid !== 0 || before.nlink !== 1 || (before.mode & 0o7777) !== 0o644 || before.size < 1 || before.size > 4096)
    throw new Error('Invalid display lease custody');
  const handle = await fs.open(file, fsSync.constants.O_RDONLY | fsSync.constants.O_NOFOLLOW);
  try {
    const opened = await handle.stat({ bigint: true });
    const buffer = Buffer.alloc(4097);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const after = await fs.lstat(file, { bigint: true });
    if (after.dev !== opened.dev || after.ino !== opened.ino || !opened.isFile() || opened.uid !== 0n ||
        opened.gid !== 0n || opened.nlink !== 1n || (opened.mode & 0o7777n) !== 0o644n ||
        bytesRead !== before.size || BigInt(bytesRead) !== opened.size || after.ctimeNs !== opened.ctimeNs)
      throw new Error('Display lease changed');
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, bytesRead));
  } finally { await handle.close(); }
}

export async function createVerifiedProductionIsolationDriver(options: {
  installationId: string;
  expectedDeviceId: string;
  mainStateRoot: string;
  releaseWorkerScriptPath: string;
  launcherPath?: string;
  grantFilePath?: string;
  policyFilePath?: string;
}): Promise<BrowserIsolationDriver> {
  const launcherPath = options.launcherPath ?? DEFAULT_BROWSER_ISOLATION_LAUNCHER;
  const grantFilePath = options.grantFilePath ?? DEFAULT_BROWSER_ISOLATION_GRANT_FILE;
  const policyFilePath = options.policyFilePath ?? DEFAULT_BROWSER_ISOLATION_POLICY_FILE;

  await assertRootOwnedPathChainAsync('/usr/bin/sudo', true);
  await assertRootOwnedPathChainAsync(launcherPath, true);
  const [realStateRoot, releaseWorkerBytes] = await Promise.all([
    fs.realpath(options.mainStateRoot),
    fs.readFile(options.releaseWorkerScriptPath),
  ]);
  const expectedWorkerSha256 = crypto
    .createHash('sha256')
    .update(releaseWorkerBytes)
    .digest('hex');

  const monotonicClockNs = () => process.hrtime.bigint();
  const checkFilesAsync = async (): Promise<IsolationEpochState> => {
    await Promise.all([
      assertRootOwnedPathChainAsync(grantFilePath, false),
      assertRootOwnedPathChainAsync(policyFilePath, false),
    ]);
    const [grantRaw, policyRaw] = await Promise.all([
      fs.readFile(grantFilePath, 'utf8'),
      fs.readFile(policyFilePath, 'utf8'),
    ]);
    const leaseRaw = grantFilePath === DEFAULT_BROWSER_ISOLATION_GRANT_FILE &&
      policyFilePath === DEFAULT_BROWSER_ISOLATION_POLICY_FILE ? await readDisplayLease() : undefined;
    return verifyIsolationGrantAndPolicyJson({
      grantRaw,
      policyRaw,
      ...(leaseRaw !== undefined ? { leaseRaw } : {}),
      installationId: options.installationId,
      expectedDeviceId: options.expectedDeviceId,
      realStateRoot,
      expectedWorkerSha256,
      hostNetworkFingerprint: computeHostNetworkFingerprintInProcess(),
      currentUid: typeof process.getuid === 'function' ? process.getuid() : undefined,
      monotonicClockNs,
    });
  };

  const session = await createPinnedIsolationEpochSession({
    launcherPath,
    readAndValidate: checkFilesAsync,
    readLauncherSha256: () => readInstalledLauncherSha256Async(launcherPath),
    verifyLauncher: (request) => runZeroArgLauncherVerifyPipeAsync(launcherPath, request),
    monotonicClockNs,
  });

  let observed: { alive(): boolean } | undefined;
  let claimed = false;
  return {
    designatedDeviceId: session.designatedDeviceId,
    ...(session.displayStatus ? {
      displayStatus: session.displayStatus,
      observeDisplay: async () => {
        if (claimed) throw new Error('Display observer already claimed');
        claimed = true;
        const monitor = await observePinnedDisplay(session.displayStatus!, session.pinned, session.assertPolicyCurrent);
        observed = monitor;
        return monitor;
      },
    } : {}),
    assertPolicyCurrent: session.assertPolicyCurrent,
    spawnWorker() {
      if (session.displayStatus && !observed?.alive()) throw new Error('Unobserved display');
      return spawnPinnedIsolationWorker({
        pinned: session.pinned,
        displayStatus: session.displayStatus,
        readLauncherSha256Sync: () => readInstalledLauncherSha256Sync(launcherPath),
        spawnProcess: () =>
          spawn('/usr/bin/sudo', ['-n', '--', launcherPath], {
            cwd: '/',
            env: { PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8' },
            stdio: ['pipe', 'pipe', 'pipe'],
          }),
      });
    },
  };
}
