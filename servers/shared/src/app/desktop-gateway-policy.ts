// Pure, default-off paired-origin viewer request classifier (no I/O, logging, or session state).

export interface DesktopGatewayConfig {
  readonly pairedOrigin?: string | null;
}

export interface ValidatedDesktopOrigin {
  readonly origin: string;
  readonly host: string;
}

export type DesktopGatewayRequest =
  | {
      readonly transport: "http";
      readonly method: string | undefined;
      readonly url: string | undefined;
      readonly rawHeaders: readonly string[];
      readonly bodyLength?: number;
    }
  | {
      readonly transport: "upgrade";
      readonly method: string | undefined;
      readonly url: string | undefined;
      readonly rawHeaders: readonly string[];
      readonly headLength: number;
    };

export type DesktopGatewayClassification =
  | { readonly kind: "launch" }
  | { readonly kind: "viewer"; readonly assetPath: "/vnc.html" }
  | { readonly kind: "asset"; readonly assetPath: string }
  | { readonly kind: "websockify" };

const CANONICAL_ORIGIN_RE =
  /^https:\/\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+)(?::([1-9][0-9]{0,4}))?$/u;
const HEX64_RE = /^[0-9a-f]{64}$/u;
const DESK_COOKIE_RE = /^__Host-desk=[0-9a-f]{64}$/u;
const WS_KEY_RE = /^[A-Za-z0-9+\/]{22}==$/u;
const TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u;
const CTRL_RE = /[\x00-\x08\x0a-\x1f\x7f]/u;
const VIEWER_ENTRY_URL = "/vnc.html?autoconnect=1&resize=scale";
const SAFE_ASSET_RE =
  /^\/(?:(?:defaults|mandatory|package)\.json|(?:core|vendor|app)\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\.(?:js|css|json|svg|png|ico|ogg|oga|mp3|woff|woff2))$/u;

const SINGLE_HEADERS = new Set([
  "host",
  "origin",
  "cookie",
  "authorization",
  "proxy-authorization",
  "x-furby-desktop-launch",
  "upgrade",
  "connection",
  "sec-websocket-version",
  "sec-websocket-key",
  "content-length",
  "transfer-encoding",
]);

export function isCanonicalValidatedOrigin(
  v: ValidatedDesktopOrigin | null | undefined,
): v is ValidatedDesktopOrigin {
  if (
    !v ||
    typeof v.origin !== "string" ||
    typeof v.host !== "string" ||
    v.origin.length > 267 ||
    v.origin !== `https://${v.host}` ||
    !/^[a-z0-9.\-:\[\]]+$/u.test(v.host)
  ) {
    return false;
  }
  try {
    return new URL(v.origin).origin === v.origin;
  } catch {
    return false;
  }
}

export function parseCanonicalOrigin(
  raw: string | null | undefined,
): ValidatedDesktopOrigin | null {
  if (typeof raw !== "string" || raw.length > 267) return null;
  const m = CANONICAL_ORIGIN_RE.exec(raw);
  if (!m) return null;
  const hostname = m[1];
  const port = m[2];
  if (!hostname || hostname.length > 253 || hostname.endsWith(".localhost"))
    return null;
  const tld = hostname.slice(hostname.lastIndexOf(".") + 1);
  if (!/^[a-z]/u.test(tld)) return null;
  if (port !== undefined) {
    const portNum = Number(port);
    if (
      !Number.isSafeInteger(portNum) ||
      portNum < 1 ||
      portNum > 65535 ||
      portNum === 443
    ) {
      return null;
    }
  }
  try {
    if (new URL(raw).origin !== raw) return null;
  } catch {
    return null;
  }
  return { origin: raw, host: port ? `${hostname}:${port}` : hostname };
}

function parseRawHeaders(rawHeaders: readonly string[]): {
  readonly single: ReadonlyMap<string, string>;
  readonly hasWsOffer: boolean;
} | null {
  if (!Array.isArray(rawHeaders) || rawHeaders.length % 2 !== 0) return null;
  const single = new Map<string, string>();
  let hasWsOffer = false;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = rawHeaders[i];
    const value = rawHeaders[i + 1];
    if (typeof name !== "string" || typeof value !== "string") return null;
    if (!TOKEN_RE.test(name) || CTRL_RE.test(value)) return null;
    const lower = name.toLowerCase();
    if (
      lower === "sec-websocket-protocol" ||
      lower === "sec-websocket-extensions"
    ) {
      hasWsOffer = true;
    } else if (SINGLE_HEADERS.has(lower)) {
      if (single.has(lower)) return null;
      single.set(lower, value);
    }
  }
  return { single, hasWsOffer };
}

function hasUpgradeToken(raw: string | undefined): boolean | null {
  if (raw === undefined) return false;
  let found = false;
  for (const part of raw.split(",")) {
    const tok = part.replace(/^[ \t]+|[ \t]+$/gu, "");
    if (!tok || !TOKEN_RE.test(tok)) return null;
    if (tok.toLowerCase() === "upgrade") found = true;
  }
  return found;
}

function isCanonicalWsKey(key: string | undefined): boolean {
  if (typeof key !== "string" || !WS_KEY_RE.test(key)) return false;
  const decoded = Buffer.from(key, "base64");
  return decoded.length === 16 && decoded.toString("base64") === key;
}

export function isSafeAssetPath(url: string): boolean {
  if (
    url.length > 256 ||
    CTRL_RE.test(url) ||
    /[?#%\x5c]/u.test(url) ||
    url.includes("//") ||
    url.includes("..")
  ) {
    return false;
  }
  const segs = url.slice(1).split("/");
  if (segs.some((s) => s === "" || s === "." || s === "..")) return false;
  return SAFE_ASSET_RE.test(url);
}

/**
 * Classifies a paired-origin desktop viewer request from Node `rawHeaders`.
 * Fails closed (`null`) when disabled, misconfigured, or any constraint fails.
 * Never returns credential material; session authority remains separate.
 */
export function classifyDesktopGatewayRequestForValidatedOrigin(
  paired: ValidatedDesktopOrigin | null | undefined,
  req: DesktopGatewayRequest,
): DesktopGatewayClassification | null {
  if (
    !isCanonicalValidatedOrigin(paired) ||
    req.method !== "GET" ||
    typeof req.url !== "string" ||
    req.url.length === 0
  ) {
    return null;
  }
  const parsed = parseRawHeaders(req.rawHeaders);
  if (!parsed || parsed.single.get("host") !== paired.host) return null;
  const { single: h, hasWsOffer } = parsed;
  if (
    h.has("authorization") ||
    h.has("proxy-authorization") ||
    h.has("content-length") ||
    h.has("transfer-encoding")
  ) {
    return null;
  }
  const connUpgrade = hasUpgradeToken(h.get("connection"));
  if (connUpgrade === null) return null;

  if (req.transport === "upgrade") {
    if (
      req.url !== "/websockify" ||
      !Number.isSafeInteger(req.headLength) ||
      req.headLength !== 0
    ) {
      return null;
    }
    if (h.has("x-furby-desktop-launch") || h.get("origin") !== paired.origin)
      return null;
    const cookie = h.get("cookie");
    if (typeof cookie !== "string" || !DESK_COOKIE_RE.test(cookie)) return null;
    if (
      h.get("upgrade")?.toLowerCase() !== "websocket" ||
      !connUpgrade ||
      h.get("sec-websocket-version") !== "13" ||
      !isCanonicalWsKey(h.get("sec-websocket-key"))
    ) {
      return null;
    }
    return { kind: "websockify" };
  }
  if (req.transport !== "http") return null;

  if (
    req.bodyLength !== undefined &&
    (!Number.isSafeInteger(req.bodyLength) || req.bodyLength !== 0)
  ) {
    return null;
  }
  if (
    h.has("upgrade") ||
    h.has("sec-websocket-key") ||
    h.has("sec-websocket-version") ||
    hasWsOffer ||
    connUpgrade
  ) {
    return null;
  }
  if (req.url === "/launch") {
    if (h.has("cookie") || h.has("origin")) return null;
    const launch = h.get("x-furby-desktop-launch");
    return typeof launch === "string" && HEX64_RE.test(launch)
      ? { kind: "launch" }
      : null;
  }
  if (h.has("x-furby-desktop-launch")) return null;
  const origin = h.get("origin");
  if (origin !== undefined && origin !== paired.origin) return null;
  const cookie = h.get("cookie");
  if (typeof cookie !== "string" || !DESK_COOKIE_RE.test(cookie)) return null;
  if (req.url === VIEWER_ENTRY_URL)
    return { kind: "viewer", assetPath: "/vnc.html" };
  return isSafeAssetPath(req.url)
    ? { kind: "asset", assetPath: req.url }
    : null;
}

export function classifyDesktopGatewayRequest(
  config: DesktopGatewayConfig | null | undefined,
  req: DesktopGatewayRequest,
): DesktopGatewayClassification | null {
  return classifyDesktopGatewayRequestForValidatedOrigin(
    parseCanonicalOrigin(config?.pairedOrigin),
    req,
  );
}
