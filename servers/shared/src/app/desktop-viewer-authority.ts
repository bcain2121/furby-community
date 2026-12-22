import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { DesktopGatewayAuthority } from "./desktop-gateway.js";

// The gateway exchanges a native launch proof for a one-use private stream.
// The owning session type, not this protocol, decides who can control it.
export interface ViewerState {
  state: string;
  deadline: number;
  proof?: string;
  cookie?: string;
  assetCookie?: string;
  streamReservation?: symbol;
  closeViewer?: () => Promise<void>;
  timer?: NodeJS.Timeout;
}

const hex = /^[0-9a-f]{64}$/u;
const digest = (v: string) => createHash("sha256").update(v, "ascii").digest();
const assetDigest = (v: string) =>
  createHash("sha256")
    .update("desktop-asset:", "ascii")
    .update(v, "ascii")
    .digest();
function matches(secret: string, proof?: string, hash = digest) {
  return (
    typeof secret === "string" &&
    !!proof &&
    hex.test(secret) &&
    timingSafeEqual(hash(secret), Buffer.from(proof, "hex"))
  );
}

export abstract class DesktopViewerAuthority<S extends ViewerState> implements DesktopGatewayAuthority {
  protected current?: S;
  protected abstract live(session: S): boolean;
  protected abstract end(session: S): void;
  constructor(protected readonly now: () => number) {}

  // Called only after the viewer host has validated its fixed TLS origin and path.
  // The one-use native header and socket cookie never become JavaScript values.
  bootstrap(secret: string): string | undefined {
    const s = this.current;
    if (
      !s ||
      s.state !== "ready" ||
      s.streamReservation !== undefined ||
      !matches(secret, s.proof) ||
      !this.live(s)
    )
      return;
    s.proof = undefined;
    const cookie = randomBytes(32).toString("hex");
    s.cookie = digest(cookie).toString("hex");
    s.assetCookie = assetDigest(cookie).toString("hex");
    return cookie;
  }
  authorizeAsset(cookie: string): boolean {
    const s = this.current;
    if (
      !s ||
      (s.state !== "ready" && s.state !== "connected") ||
      !matches(cookie, s.assetCookie, assetDigest)
    )
      return false;
    return this.live(s);
  }
  // Reserve before opening any upstream. closeViewer resolves only after both
  // sockets have shut down and the independent upstream reports zero clients.
  attach(cookie: string, closeViewer: () => Promise<void>) {
    const s = this.current;
    if (
      !s ||
      s.state !== "ready" ||
      s.streamReservation !== undefined ||
      s.closeViewer !== undefined ||
      typeof closeViewer !== "function" ||
      !matches(cookie, s.cookie) ||
      !this.live(s)
    )
      return;
    s.cookie = undefined;
    s.closeViewer = closeViewer;
    s.state = "connected";
    s.deadline = this.now() + 5 * 60_000;
    return {
      allowed: () => s.state === "connected" && this.live(s),
      disconnected: () => this.end(s),
    };
  }
  // Two-phase admission: consume the one-use stream cookie while staying in
  // "ready" under the original 15s deadline, then enter "connected" and start
  // the 5-minute deadline only on confirm() after positive stream setup.
  // Ownership transfers to the returned handle once confirm() succeeds; callers
  // must route real disconnects to that handle (stale reservation.disconnected() is a no-op).
  reserve(cookie: string, closeViewer: () => Promise<void>) {
    const s = this.current;
    if (
      !s ||
      s.state !== "ready" ||
      s.streamReservation !== undefined ||
      s.closeViewer !== undefined ||
      typeof closeViewer !== "function" ||
      !matches(cookie, s.cookie) ||
      !this.live(s)
    )
      return;
    const token = Symbol("desktop-stream-reservation");
    s.cookie = undefined;
    s.streamReservation = token;
    s.closeViewer = closeViewer;
    let settled = false;
    let confirmed = false;
    return {
      allowed: () =>
        !settled &&
        s.state === "ready" &&
        s.streamReservation === token &&
        this.live(s),
      confirm: () => {
        if (
          settled ||
          s !== this.current ||
          s.state !== "ready" ||
          s.streamReservation !== token
        )
          return;
        settled = true;
        if (!this.live(s)) return;
        let now: number;
        try {
          now = this.now();
        } catch {
          this.end(s);
          return;
        }
        if (!Number.isFinite(now) || !(now < s.deadline)) {
          this.end(s);
          return;
        }
        s.streamReservation = undefined;
        s.state = "connected";
        s.deadline = now + 5 * 60_000;
        if (!this.live(s)) return;
        confirmed = true;
        return {
          allowed: () => s.state === "connected" && this.live(s),
          disconnected: () => this.end(s),
        };
      },
      disconnected: () => {
        if (confirmed) return;
        settled = true;
        this.end(s);
      },
    };
  }
}
