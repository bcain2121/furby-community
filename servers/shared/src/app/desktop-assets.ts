// Fixed trusted local noVNC asset snapshot loader for DesktopGateway.
// Loads only plain files pinned for Debian novnc 1:1.6.0-2 under /usr/share/novnc
// (zero symlinks, exact size + SHA-256 verification, and existing compatibility transforms).
// Not wired into any server or listener.
import crypto from "node:crypto";
import fs, { type Stats } from "node:fs";
import path from "node:path";
import { NOVNC_PINS } from "./desktop-asset-pins.js";
import { isSafeAssetPath } from "./desktop-gateway-policy.js";

export const TRUSTED_NOVNC_ROOT = "/usr/share/novnc";
export const VIEWER_ENTRY_ASSET_PATH = "/vnc.html";

export const MAX_DESKTOP_ASSET_FILES = 512;
export const MAX_DESKTOP_ASSET_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_DESKTOP_ASSET_TOTAL_BYTES = 16 * 1024 * 1024;
export const MAX_DESKTOP_ASSET_DEPTH = 8;

// Exact Debian novnc 1:1.6.0-2 source SHA-256 pins copied from tools/live-browser/desktop-compat.py.
export const NOVNC_BROWSER_COMPAT_PATH = "/core/util/browser.js";
export const NOVNC_BROWSER_COMPAT_SOURCE_SHA256 =
  "e45d2a95c9b4388042e52e19f280edd791cc2be9749d93f851afb7d0a2d055bc";

export const NOVNC_WEBUTIL_COMPAT_PATH = "/app/webutil.js";
export const NOVNC_WEBUTIL_COMPAT_SOURCE_SHA256 =
  "717a031caabde9ff9e3e937f0875367789a5f8916e24f22756f97c8bf6d19a3e";

/** Frozen pinned asset tuple: [assetPath, sourceBytes, lowercaseSha256]. */
export type DesktopAssetPinTuple = readonly [string, number, string];

export interface LoadPinnedDesktopAssetsForTestOptions {
  readonly rootDir: string;
  readonly pins: readonly DesktopAssetPinTuple[];
  readonly requireRootOwned?: boolean;
  readonly enforceProductionCompatSourcePins?: boolean;
}

const HEX64_RE = /^[0-9a-f]{64}$/u;
const CTRL_RE = /[\x00-\x1f\x7f]/u;

const BROWSER_H264_PROBE =
  "supportsWebCodecsH264Decode = await _checkWebCodecsH264DecodeSupport();";
const BROWSER_H264_FALLBACK =
  "supportsWebCodecsH264Decode = false; // Furby practice: no H.264 probe";

const WEBUTIL_EDITS: ReadonlyArray<readonly [string, string]> = Object.freeze([
  [
    "r = localStorage.getItem(name);",
    "r = null; /* Furby Android trial: settings stay in memory */",
  ],
  [
    "localStorage.setItem(name, value);",
    "/* Furby Android trial: no persistent settings */",
  ],
  [
    "localStorage.removeItem(name);",
    "/* Furby Android trial: no persistent settings */",
  ],
]);
const WEBUTIL_LOG_PREFIX = `logOnce("'localStorage.`;
const WEBUTIL_LOG_NAMES = new Set(["getItem(", "setItem(", "removeItem("]);

function sha256Hex(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx < 0) return count;
    count++;
    pos = idx + needle.length;
  }
}

function assertHex64(value: string, label: string): string {
  if (typeof value !== "string" || !HEX64_RE.test(value)) {
    throw new Error(`Invalid SHA-256 hex digest for ${label}`);
  }
  return value;
}

/**
 * In-memory compatibility transform for `/core/util/browser.js` matching
 * `tools/live-browser/desktop-compat.py:compatible()`.
 */
export function applyNoVncBrowserCompatTransform(
  source: Uint8Array,
  expectedSourceSha256: string = NOVNC_BROWSER_COMPAT_SOURCE_SHA256,
): Uint8Array {
  const expected = assertHex64(expectedSourceSha256, "browser.js compat pin");
  if (sha256Hex(source) !== expected) {
    throw new Error(
      "Unexpected noVNC browser.js digest; review startup compatibility before use",
    );
  }
  const text = Buffer.from(source).toString("utf8");
  if (countOccurrences(text, BROWSER_H264_PROBE) !== 1) {
    throw new Error(
      "Unexpected noVNC browser.js H.264 probe callsite; review before use",
    );
  }
  const transformed = text.replace(BROWSER_H264_PROBE, BROWSER_H264_FALLBACK);
  if (transformed.includes(BROWSER_H264_PROBE)) {
    throw new Error("Failed to remove noVNC browser.js H.264 probe callsite");
  }
  return Uint8Array.from(Buffer.from(transformed, "utf8"));
}

/**
 * In-memory compatibility transform for `/app/webutil.js` matching
 * `tools/live-browser/desktop-compat.py:android_settings()`.
 */
export function applyNoVncWebutilCompatTransform(
  source: Uint8Array,
  expectedSourceSha256: string = NOVNC_WEBUTIL_COMPAT_SOURCE_SHA256,
): Uint8Array {
  const expected = assertHex64(expectedSourceSha256, "webutil.js compat pin");
  if (sha256Hex(source) !== expected) {
    throw new Error(
      "Unexpected noVNC webutil.js digest; review settings compatibility before use",
    );
  }
  let text = Buffer.from(source).toString("utf8");
  for (const [oldCall, replacement] of WEBUTIL_EDITS) {
    if (countOccurrences(text, oldCall) !== 1) {
      throw new Error("Unexpected noVNC webutil.js callsites; review before use");
    }
    text = text.replace(oldCall, replacement);
  }
  const totalMentions = countOccurrences(text, "localStorage.");
  const mentionLines = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.includes("localStorage."));
  const observedLogNames = new Set<string>();
  for (const line of mentionLines) {
    if (!line.startsWith(WEBUTIL_LOG_PREFIX)) {
      throw new Error("Unexpected remaining storage access in noVNC webutil.js");
    }
    const rest = line.slice(WEBUTIL_LOG_PREFIX.length);
    const quoteIdx = rest.indexOf('"');
    if (quoteIdx <= 0) {
      throw new Error("Unexpected remaining storage diagnostic in noVNC webutil.js");
    }
    observedLogNames.add(rest.slice(0, quoteIdx));
  }
  if (
    totalMentions !== 3 ||
    mentionLines.length !== 3 ||
    observedLogNames.size !== WEBUTIL_LOG_NAMES.size ||
    [...WEBUTIL_LOG_NAMES].some((name) => !observedLogNames.has(name))
  ) {
    throw new Error("Unexpected remaining storage access in noVNC webutil.js");
  }
  return Uint8Array.from(Buffer.from(text, "utf8"));
}

export function validateDesktopAssetPins(
  pins: readonly DesktopAssetPinTuple[],
  options?: { readonly enforceProductionCompatSourcePins?: boolean },
): void {
  if (!Array.isArray(pins) || pins.length === 0) {
    throw new Error("Desktop asset pin table must be non-empty");
  }
  if (pins.length > MAX_DESKTOP_ASSET_FILES) {
    throw new Error("Desktop asset pin table exceeds maximum file count bound");
  }

  const enforceCompatPins =
    options?.enforceProductionCompatSourcePins ?? true;
  let prevPath: string | null = null;
  let totalSourceBytes = 0;
  let hasEntry = false;
  let hasBrowserCompat = false;
  let hasWebutilCompat = false;

  for (const tuple of pins) {
    if (!Array.isArray(tuple) || tuple.length !== 3) {
      throw new Error("Malformed desktop asset pin tuple");
    }
    const [assetPath, sourceBytes, sourceSha256] = tuple;
    if (
      typeof assetPath !== "string" ||
      (assetPath !== VIEWER_ENTRY_ASSET_PATH && !isSafeAssetPath(assetPath))
    ) {
      throw new Error("Disallowed assetPath in desktop asset pins");
    }
    if (prevPath !== null && !(prevPath < assetPath)) {
      throw new Error(
        "Desktop asset pins must be strictly lexically sorted without duplicates",
      );
    }
    prevPath = assetPath;

    const depth = assetPath.slice(1).split("/").length - 1;
    if (depth > MAX_DESKTOP_ASSET_DEPTH) {
      throw new Error("Desktop asset pin path exceeds depth bound");
    }
    if (
      typeof sourceBytes !== "number" ||
      !Number.isSafeInteger(sourceBytes) ||
      sourceBytes < 0 ||
      sourceBytes > MAX_DESKTOP_ASSET_FILE_BYTES
    ) {
      throw new Error("Desktop asset pin exceeds byte size bound");
    }
    totalSourceBytes += sourceBytes;
    if (totalSourceBytes > MAX_DESKTOP_ASSET_TOTAL_BYTES) {
      throw new Error("Desktop asset pins exceed total byte bound");
    }
    assertHex64(sourceSha256, assetPath);

    if (assetPath === VIEWER_ENTRY_ASSET_PATH) {
      hasEntry = true;
    } else if (assetPath === NOVNC_BROWSER_COMPAT_PATH) {
      hasBrowserCompat = true;
      if (
        enforceCompatPins &&
        sourceSha256 !== NOVNC_BROWSER_COMPAT_SOURCE_SHA256
      ) {
        throw new Error(
          "Pinned /core/util/browser.js digest does not match compat source pin",
        );
      }
    } else if (assetPath === NOVNC_WEBUTIL_COMPAT_PATH) {
      hasWebutilCompat = true;
      if (
        enforceCompatPins &&
        sourceSha256 !== NOVNC_WEBUTIL_COMPAT_SOURCE_SHA256
      ) {
        throw new Error(
          "Pinned /app/webutil.js digest does not match compat source pin",
        );
      }
    }
  }

  if (!hasEntry) {
    throw new Error("Desktop asset pins must include /vnc.html");
  }
  if (!hasBrowserCompat) {
    throw new Error("Desktop asset pins must include /core/util/browser.js");
  }
  if (!hasWebutilCompat) {
    throw new Error("Desktop asset pins must include /app/webutil.js");
  }
}

function assertSegmentPermissions(
  st: Stats,
  expectFile: boolean,
  requireRootOwned: boolean,
): void {
  if (st.isSymbolicLink()) {
    throw new Error("Symlinks are forbidden in trusted desktop asset path");
  }
  if (expectFile ? !st.isFile() : !st.isDirectory()) {
    throw new Error("Unexpected file type in trusted desktop asset path");
  }
  if ((st.mode & 0o022) !== 0) {
    throw new Error("Trusted desktop asset path must not be group/world writable");
  }
  if (requireRootOwned && st.uid !== 0) {
    throw new Error("Trusted desktop asset path must be root-owned");
  }
}

function assertCanonicalAbsoluteDir(rootDir: string): string {
  if (
    typeof rootDir !== "string" ||
    !path.isAbsolute(rootDir) ||
    CTRL_RE.test(rootDir) ||
    rootDir === "/" ||
    path.posix.normalize(rootDir) !== rootDir
  ) {
    throw new Error("Trusted desktop asset root must be a canonical absolute directory");
  }
  return rootDir;
}

function verifyRootDirectorySync(
  rootDir: string,
  checkFullChain: boolean,
  requireRootOwned: boolean,
): void {
  assertCanonicalAbsoluteDir(rootDir);
  if (checkFullChain) {
    const segments = rootDir.split("/").filter(Boolean);
    let cursor = "/";
    for (let i = 0; i < segments.length; i++) {
      cursor = i === 0 ? `/${segments[0]!}` : `${cursor}/${segments[i]!}`;
      assertSegmentPermissions(fs.lstatSync(cursor), false, requireRootOwned);
    }
  } else {
    // Non-root test seam anchors checks at the private mkdtemp root because /tmp and /dev/shm are sticky-writable.
    assertSegmentPermissions(fs.lstatSync(rootDir), false, requireRootOwned);
  }
}

function verifyRelativeFileUnderRootSync(
  rootDir: string,
  assetPath: string,
  requireRootOwned: boolean,
): { readonly fullPath: string; readonly leafStat: Stats } {
  const relSegments = assetPath.slice(1).split("/");
  let cursor = rootDir;
  let leafStat: Stats | undefined;
  for (let i = 0; i < relSegments.length; i++) {
    cursor = `${cursor}/${relSegments[i]!}`;
    const isLeaf = i === relSegments.length - 1;
    const st = fs.lstatSync(cursor);
    assertSegmentPermissions(st, isLeaf, requireRootOwned);
    if (isLeaf) leafStat = st;
  }
  return { fullPath: cursor, leafStat: leafStat! };
}

function readExactPinnedRegularFileSync(
  fullPath: string,
  expectedLeafStat: Stats,
  expectedBytes: number,
  expectedSha256: string,
  requireRootOwned: boolean,
): Uint8Array {
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(fullPath, openFlags);
  try {
    const fdStat = fs.fstatSync(fd);
    assertSegmentPermissions(fdStat, true, requireRootOwned);
    if (
      fdStat.dev !== expectedLeafStat.dev ||
      fdStat.ino !== expectedLeafStat.ino
    ) {
      throw new Error("Desktop asset file identity changed during read");
    }
    if (
      fdStat.size !== expectedBytes ||
      fdStat.size > MAX_DESKTOP_ASSET_FILE_BYTES
    ) {
      throw new Error("Desktop asset byte size does not match pin");
    }
    const probeBuf = Buffer.allocUnsafe(expectedBytes + 1);
    let offset = 0;
    while (offset <= expectedBytes) {
      const n = fs.readSync(fd, probeBuf, offset, expectedBytes + 1 - offset, null);
      if (n === 0) break;
      offset += n;
    }
    if (offset !== expectedBytes) {
      throw new Error("Desktop asset read byte count did not match pin");
    }
    const exactBytes = Uint8Array.from(probeBuf.subarray(0, expectedBytes));
    if (sha256Hex(exactBytes) !== expectedSha256) {
      throw new Error("Desktop asset SHA-256 digest does not match pin");
    }
    return exactBytes;
  } finally {
    fs.closeSync(fd);
  }
}

function loadPinnedDesktopAssetsInternal(options: {
  readonly rootDir: string;
  readonly pins: readonly DesktopAssetPinTuple[];
  readonly checkFullChain: boolean;
  readonly requireRootOwned: boolean;
  readonly enforceProductionCompatSourcePins: boolean;
}): ReadonlyMap<string, Uint8Array> {
  validateDesktopAssetPins(options.pins, {
    enforceProductionCompatSourcePins: options.enforceProductionCompatSourcePins,
  });
  verifyRootDirectorySync(
    options.rootDir,
    options.checkFullChain,
    options.requireRootOwned,
  );

  const snapshot = new Map<string, Uint8Array>();
  let totalOutputBytes = 0;

  for (const [assetPath, sourceBytesExpected, sourceSha256] of options.pins) {
    const { fullPath, leafStat } = verifyRelativeFileUnderRootSync(
      options.rootDir,
      assetPath,
      options.requireRootOwned,
    );
    const sourceBytes = readExactPinnedRegularFileSync(
      fullPath,
      leafStat,
      sourceBytesExpected,
      sourceSha256,
      options.requireRootOwned,
    );

    let finalBytes: Uint8Array = sourceBytes;
    if (assetPath === NOVNC_BROWSER_COMPAT_PATH) {
      const pin = options.enforceProductionCompatSourcePins
        ? NOVNC_BROWSER_COMPAT_SOURCE_SHA256
        : sourceSha256;
      finalBytes = applyNoVncBrowserCompatTransform(sourceBytes, pin);
    } else if (assetPath === NOVNC_WEBUTIL_COMPAT_PATH) {
      const pin = options.enforceProductionCompatSourcePins
        ? NOVNC_WEBUTIL_COMPAT_SOURCE_SHA256
        : sourceSha256;
      finalBytes = applyNoVncWebutilCompatTransform(sourceBytes, pin);
    }

    if (finalBytes.byteLength > MAX_DESKTOP_ASSET_FILE_BYTES) {
      throw new Error("Transformed desktop asset exceeds maximum file byte bound");
    }
    totalOutputBytes += finalBytes.byteLength;
    if (totalOutputBytes > MAX_DESKTOP_ASSET_TOTAL_BYTES) {
      throw new Error("Desktop asset snapshot exceeds maximum total byte bound");
    }
    snapshot.set(assetPath, finalBytes);
  }

  return snapshot;
}

/**
 * Production zero-arg trusted noVNC asset snapshot loader.
 * Locked to fixed `/usr/share/novnc`, full root-owned symlink-free path chain,
 * `NOVNC_PINS` (Debian `novnc 1:1.6.0-2`), and both pinned compatibility transforms.
 * No overrides, no symlinks, no fallback.
 */
export function loadTrustedDesktopAssets(): ReadonlyMap<string, Uint8Array> {
  return loadPinnedDesktopAssetsInternal({
    rootDir: TRUSTED_NOVNC_ROOT,
    pins: NOVNC_PINS,
    checkFullChain: true,
    requireRootOwned: true,
    enforceProductionCompatSourcePins: true,
  });
}

/**
 * Portable synthetic test seam anchored at a private mkdtemp root directory
 * (does not inspect sticky-writable `/tmp` or `/dev/shm` ancestors).
 */
export function loadPinnedDesktopAssetsForTest(
  options: LoadPinnedDesktopAssetsForTestOptions,
): ReadonlyMap<string, Uint8Array> {
  return loadPinnedDesktopAssetsInternal({
    rootDir: options.rootDir,
    pins: options.pins,
    checkFullChain: false,
    requireRootOwned: options.requireRootOwned ?? false,
    enforceProductionCompatSourcePins:
      options.enforceProductionCompatSourcePins ?? false,
  });
}
