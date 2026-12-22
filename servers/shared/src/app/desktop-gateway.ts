// Reusable, default-off, unmounted desktop viewer admission adapter.
// No filesystem I/O, HTTP/TLS listener, WebSocket relay, logging, or request-derived config.
import {
  classifyDesktopGatewayRequestForValidatedOrigin,
  isCanonicalValidatedOrigin,
  isSafeAssetPath,
  parseCanonicalOrigin,
  type DesktopGatewayConfig,
  type ValidatedDesktopOrigin,
} from "./desktop-gateway-policy.js";

export interface DesktopGatewayStreamHandle {
  readonly allowed: () => boolean;
  readonly disconnected: () => void;
}

export interface DesktopGatewayStreamReservation {
  readonly allowed: () => boolean;
  readonly confirm: () => DesktopGatewayStreamHandle | undefined;
  readonly disconnected: () => void;
}

export interface DesktopGatewayAuthority {
  bootstrap(secret: string): string | undefined;
  authorizeAsset(cookie: string): boolean;
  attach(
    cookie: string,
    closeViewer: () => Promise<void>,
  ): DesktopGatewayStreamHandle | undefined;
  reserve?(
    cookie: string,
    closeViewer: () => Promise<void>,
  ): DesktopGatewayStreamReservation | undefined;
}

export interface DesktopGatewayOptions {
  readonly enabled?: boolean;
  readonly config?: DesktopGatewayConfig | null;
  readonly sessions?: DesktopGatewayAuthority | null;
  readonly assets?: ReadonlyMap<string, Uint8Array>;
}

export interface DesktopGatewayHttpRequest {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly rawHeaders: readonly string[];
  readonly bodyLength?: number;
}

export interface DesktopGatewayHttpResponse {
  readonly status: 200 | 303 | 403 | 404;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
}

export interface DesktopGatewayUpgradeRequest {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly rawHeaders: readonly string[];
  readonly headLength: number;
}

export type DesktopGatewayAdmittedStream = DesktopGatewayStreamHandle;

// Once confirm() returns a stream handle, ownership transfers to that handle:
// callers must route real disconnects to the confirmed handle, and any stale
// reservation.disconnected() call is ignored.
export interface DesktopGatewayReservedStream {
  readonly allowed: () => boolean;
  readonly confirm: () => DesktopGatewayAdmittedStream | null;
  readonly disconnected: () => void;
}

interface ActiveConfig {
  readonly origin: ValidatedDesktopOrigin;
  readonly sessions: DesktopGatewayAuthority;
}

interface PinnedAsset {
  readonly contentType: string;
  readonly body: Uint8Array;
}

interface ActiveStreamState {
  ended: boolean;
  allowed: () => boolean;
}

const HEX64_RE = /^[0-9a-f]{64}$/u;
const VIEWER_ASSET_PATH = "/vnc.html";
const VIEWER_ENTRY_URL = "/vnc.html?autoconnect=1&resize=scale";
const DESK_COOKIE_PREFIX = "__Host-desk=";

const ASSET_MIME = new Map<string, string>([
  ["js", "text/javascript"],
  ["css", "text/css"],
  ["json", "application/json"],
  ["svg", "image/svg+xml"],
  ["png", "image/png"],
  ["ico", "image/x-icon"],
  ["html", "text/html"],
  ["ogg", "audio/ogg"],
  ["oga", "audio/ogg"],
  ["mp3", "audio/mpeg"],
  ["woff", "font/woff"],
  ["woff2", "font/woff2"],
]);

const DISABLED_CSP =
  "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

function buildViewerCsp(host: string): string {
  return `default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; media-src 'self'; connect-src 'self' wss://${host}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`;
}

function pinAssets(
  assets: ReadonlyMap<string, Uint8Array> | undefined,
): ReadonlyMap<string, PinnedAsset> {
  const pinned = new Map<string, PinnedAsset>();
  if (!assets) return pinned;
  for (const [path, bytes] of assets) {
    if (
      typeof path !== "string" ||
      !(path === VIEWER_ASSET_PATH || isSafeAssetPath(path)) ||
      !(bytes instanceof Uint8Array)
    ) {
      continue;
    }
    const ext = path.slice(path.lastIndexOf(".") + 1);
    const contentType = ASSET_MIME.get(ext);
    if (!contentType) continue;
    pinned.set(path, { contentType, body: Uint8Array.from(bytes) });
  }
  return pinned;
}

function singleHeader(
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

function singleDeskCookie(rawHeaders: readonly string[]): string | null {
  const raw = singleHeader(rawHeaders, "cookie");
  if (!raw || !raw.startsWith(DESK_COOKIE_PREFIX)) return null;
  const val = raw.slice(DESK_COOKIE_PREFIX.length);
  return HEX64_RE.test(val) ? val : null;
}

export function hasRawHeader(
  rawHeaders: readonly string[],
  lowerName: string,
): boolean {
  if (!Array.isArray(rawHeaders) || rawHeaders.length % 2 !== 0) return true;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = rawHeaders[i];
    if (typeof name !== "string") return true;
    if (name.toLowerCase() === lowerName) return true;
  }
  return false;
}

export function hasSingleRawHeader(
  rawHeaders: readonly string[],
  lowerName: string,
): boolean {
  return singleHeader(rawHeaders, lowerName) !== null;
}

export function hasExactSingleHost(
  rawHeaders: readonly string[],
  expectedHost: string | null,
): boolean {
  return (
    expectedHost !== null && singleHeader(rawHeaders, "host") === expectedHost
  );
}

export function isDesktopViewerHttpPath(url: string | undefined): boolean {
  if (typeof url !== "string" || url.length === 0) return false;
  return (
    url === "/launch" ||
    url.startsWith("/launch?") ||
    url === "/vnc.html" ||
    url.startsWith("/vnc.html?") ||
    url === "/defaults.json" ||
    url.startsWith("/defaults.json?") ||
    url === "/mandatory.json" ||
    url.startsWith("/mandatory.json?") ||
    url === "/package.json" ||
    url.startsWith("/package.json?") ||
    url.startsWith("/core/") ||
    url.startsWith("/vendor/") ||
    url.startsWith("/app/")
  );
}

export class DesktopGateway {
  private readonly active: ActiveConfig | null;
  private readonly baseHeaders: Readonly<Record<string, string>>;
  private readonly pinnedAssets: ReadonlyMap<string, PinnedAsset>;
  private activeStream?: ActiveStreamState;

  protected resolveValidatedOrigin(
    config: DesktopGatewayConfig | null | undefined,
  ): ValidatedDesktopOrigin | null {
    return parseCanonicalOrigin(config?.pairedOrigin);
  }

  constructor(options?: DesktopGatewayOptions) {
    this.pinnedAssets = pinAssets(options?.assets);
    const resolved =
      options?.enabled === true &&
      options.sessions &&
      this.pinnedAssets.has(VIEWER_ASSET_PATH)
        ? this.resolveValidatedOrigin(options.config)
        : null;
    const validOrigin = isCanonicalValidatedOrigin(resolved)
      ? Object.freeze({ origin: resolved.origin, host: resolved.host })
      : null;
    this.active =
      validOrigin && options?.sessions
        ? Object.freeze({
            origin: validOrigin,
            sessions: options.sessions,
          })
        : null;
    this.baseHeaders = Object.freeze({
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": this.active
        ? buildViewerCsp(this.active.origin.host)
        : DISABLED_CSP,
    });
  }

  get isActive(): boolean {
    return this.active !== null;
  }

  get pairedHost(): string | null {
    return this.active ? this.active.origin.host : null;
  }

  denyHttp(): DesktopGatewayHttpResponse {
    return this.deny();
  }

  private deny(): DesktopGatewayHttpResponse {
    return {
      status: 403,
      headers: { ...this.baseHeaders },
      body: new Uint8Array(0),
    };
  }

  handleHttp(req: DesktopGatewayHttpRequest): DesktopGatewayHttpResponse {
    if (!this.active) return this.deny();
    const classified = classifyDesktopGatewayRequestForValidatedOrigin(
      this.active.origin,
      {
        transport: "http",
        method: req.method,
        url: req.url,
        rawHeaders: req.rawHeaders,
        ...(req.bodyLength !== undefined ? { bodyLength: req.bodyLength } : {}),
      },
    );
    if (!classified) return this.deny();

    if (classified.kind === "launch") {
      if (this.activeStream) return this.deny();
      const secret = singleHeader(req.rawHeaders, "x-furby-desktop-launch");
      if (!secret) return this.deny();
      const cookie = this.active.sessions.bootstrap(secret);
      if (typeof cookie !== "string" || !HEX64_RE.test(cookie))
        return this.deny();
      return {
        status: 303,
        headers: {
          ...this.baseHeaders,
          "Set-Cookie": `${DESK_COOKIE_PREFIX}${cookie}; Secure; HttpOnly; SameSite=Strict; Path=/`,
          Location: VIEWER_ENTRY_URL,
        },
        body: new Uint8Array(0),
      };
    }

    if (classified.kind !== "viewer" && classified.kind !== "asset")
      return this.deny();
    const cookie = singleDeskCookie(req.rawHeaders);
    if (!cookie || !this.active.sessions.authorizeAsset(cookie))
      return this.deny();
    if (this.activeStream && !this.activeStream.allowed()) return this.deny();

    const asset = this.pinnedAssets.get(classified.assetPath);
    if (!asset) {
      return {
        status: 404,
        headers: { ...this.baseHeaders },
        body: new Uint8Array(0),
      };
    }
    return {
      status: 200,
      headers: {
        ...this.baseHeaders,
        "Content-Type": asset.contentType,
      },
      body: Uint8Array.from(asset.body),
    };
  }

  admitUpgrade(
    req: DesktopGatewayUpgradeRequest,
    closeViewer: () => Promise<void>,
  ): DesktopGatewayAdmittedStream | null {
    if (!this.active || typeof closeViewer !== "function") return null;
    const classified = classifyDesktopGatewayRequestForValidatedOrigin(
      this.active.origin,
      {
        transport: "upgrade",
        method: req.method,
        url: req.url,
        rawHeaders: req.rawHeaders,
        headLength: req.headLength,
      },
    );
    if (!classified || classified.kind !== "websockify") return null;
    if (this.activeStream) return null;

    const cookie = singleDeskCookie(req.rawHeaders);
    if (!cookie) return null;

    let closePromise: Promise<void> | undefined;
    const streamState: ActiveStreamState = {
      ended: false,
      allowed: () => false,
    };
    const guardedClose = (): Promise<void> => {
      streamState.ended = true;
      if (!closePromise) {
        closePromise = Promise.resolve()
          .then(() => closeViewer())
          .then(() => {
            if (this.activeStream === streamState) {
              this.activeStream = undefined;
            }
          });
      }
      return closePromise;
    };

    const handle = this.active.sessions.attach(cookie, guardedClose);
    if (!handle) return null;

    streamState.allowed = () => {
      if (streamState.ended || this.activeStream !== streamState) return false;
      const ok = handle.allowed();
      if (!ok) streamState.ended = true;
      return ok;
    };
    this.activeStream = streamState;

    if (!streamState.allowed()) {
      streamState.ended = true;
      handle.disconnected();
      return null;
    }

    return {
      allowed: () => streamState.allowed(),
      disconnected: () => {
        streamState.ended = true;
        handle.disconnected();
      },
    };
  }

  reserveUpgrade(
    req: DesktopGatewayUpgradeRequest,
    closeViewer: () => Promise<void>,
  ): DesktopGatewayReservedStream | null {
    if (
      !this.active ||
      typeof closeViewer !== "function" ||
      typeof this.active.sessions.reserve !== "function"
    ) {
      return null;
    }
    const classified = classifyDesktopGatewayRequestForValidatedOrigin(
      this.active.origin,
      {
        transport: "upgrade",
        method: req.method,
        url: req.url,
        rawHeaders: req.rawHeaders,
        headLength: req.headLength,
      },
    );
    if (!classified || classified.kind !== "websockify") return null;
    if (this.activeStream) return null;

    const cookie = singleDeskCookie(req.rawHeaders);
    if (!cookie) return null;

    let closePromise: Promise<void> | undefined;
    let settled = false;
    let confirmed = false;
    const streamState: ActiveStreamState = {
      ended: false,
      allowed: () => false,
    };
    const guardedClose = (): Promise<void> => {
      streamState.ended = true;
      settled = true;
      if (!closePromise) {
        closePromise = Promise.resolve()
          .then(() => closeViewer())
          .then(() => {
            if (this.activeStream === streamState) {
              this.activeStream = undefined;
            }
          });
      }
      return closePromise;
    };

    const reservation = this.active.sessions.reserve(cookie, guardedClose);
    if (!reservation) return null;

    streamState.allowed = () => {
      if (streamState.ended || this.activeStream !== streamState) return false;
      const ok = reservation.allowed();
      if (!ok) streamState.ended = true;
      return ok;
    };
    this.activeStream = streamState;

    if (!streamState.allowed()) {
      streamState.ended = true;
      settled = true;
      reservation.disconnected();
      return null;
    }

    return {
      allowed: () => !settled && streamState.allowed(),
      confirm: (): DesktopGatewayAdmittedStream | null => {
        if (settled || streamState.ended || this.activeStream !== streamState) {
          return null;
        }
        settled = true;
        const handle = reservation.confirm();
        if (!handle) {
          streamState.ended = true;
          reservation.disconnected();
          return null;
        }
        streamState.allowed = () => {
          if (streamState.ended || this.activeStream !== streamState) {
            return false;
          }
          const ok = handle.allowed();
          if (!ok) streamState.ended = true;
          return ok;
        };
        if (!streamState.allowed()) {
          streamState.ended = true;
          handle.disconnected();
          return null;
        }
        confirmed = true;
        return {
          allowed: () => streamState.allowed(),
          disconnected: () => {
            streamState.ended = true;
            handle.disconnected();
          },
        };
      },
      disconnected: () => {
        if (confirmed) return;
        streamState.ended = true;
        settled = true;
        reservation.disconnected();
      },
    };
  }
}
