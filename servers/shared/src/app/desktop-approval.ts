import crypto from "node:crypto";
import { parseTrustedAsciiHttpsOrigin } from "./browser-worker-protocol.js";
import { AppError } from "./errors.js";

export const DESKTOP_SAVE_MAX_TTL_MS = 30_000;
export const DESKTOP_SAVE_MAX_NOTES_LENGTH = 256;
export const DESKTOP_SAVE_MAX_BODY_BYTES = 1024;
export const DESKTOP_SAVE_PATH = "/save" as const;

const UUID_V4_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const PRINTABLE_ASCII_RE = /^[ -~]{1,256}$/u;
const RAW_NOTES_BODY_RE = /^notes=(?:[A-Za-z0-9._*+-]|%[0-9A-F]{2})+$/u;
const CONTENT_TYPE_RE =
  /^application\/x-www-form-urlencoded(?:\s*;\s*charset=utf-8)?$/iu;
const MAX_TERMINAL_HISTORY = 512;

export type DesktopSaveAttemptState =
  "pending" | "consumed" | "cancelled" | "expired" | "unknown";

export interface DesktopSaveBinding {
  readonly requester: string;
  readonly anchor: string;
  readonly chatId: string;
  readonly handoffId: string;
  readonly takeoverId: string;
  readonly pageId: string;
  readonly documentGeneration: number;
}

export interface DesktopSaveAttemptSnapshot extends DesktopSaveBinding {
  readonly method: string;
  readonly origin: string;
  readonly path: string;
  readonly contentType: string;
  readonly body: Uint8Array;
}

/** Public display payload shown to the owner; strictly excludes internal IDs/bytes/secrets. */
export interface DesktopSaveReviewView {
  readonly reviewId: string;
  readonly origin: string;
  readonly path: typeof DESKTOP_SAVE_PATH;
  readonly notes: string;
}

export interface DesktopApprovedSave {
  readonly reviewId: string;
  readonly pageId: string;
  readonly documentGeneration: number;
  readonly origin: string;
  readonly path: typeof DESKTOP_SAVE_PATH;
  readonly notes: string;
  readonly body: Uint8Array;
}

export interface DesktopSaveConfirmInput {
  readonly reviewId: string;
  readonly current: DesktopSaveAttemptSnapshot;
}

interface NormalizedSnapshot {
  readonly requester: string;
  readonly anchor: string;
  readonly chatId: string;
  readonly handoffId: string;
  readonly takeoverId: string;
  readonly pageId: string;
  readonly documentGeneration: number;
  readonly origin: string;
  readonly path: typeof DESKTOP_SAVE_PATH;
  readonly contentType: string;
  readonly notes: string;
  readonly bodyBytes: Buffer;
}

interface PendingAttempt {
  readonly reviewId: string;
  readonly snapshot: NormalizedSnapshot;
  readonly createdAt: number;
  readonly expiresAt: number;
}

function assertUuidV4(value: unknown, label: string): string {
  if (typeof value !== "string" || !UUID_V4_RE.test(value)) {
    throw new AppError(400, `Invalid ${label}`, "desktop_approval_invalid");
  }
  return value;
}

function assertDocumentGeneration(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new AppError(
      400,
      "Invalid document generation",
      "desktop_approval_invalid",
    );
  }
  return value;
}

function normalizeBinding(raw: DesktopSaveBinding): DesktopSaveBinding {
  if (!raw || typeof raw !== "object") {
    throw new AppError(
      400,
      "Invalid session binding",
      "desktop_approval_invalid",
    );
  }
  return Object.freeze({
    requester: assertUuidV4(raw.requester, "requester"),
    anchor: assertUuidV4(raw.anchor, "anchor"),
    chatId: assertUuidV4(raw.chatId, "chatId"),
    handoffId: assertUuidV4(raw.handoffId, "handoffId"),
    takeoverId: assertUuidV4(raw.takeoverId, "takeoverId"),
    pageId: assertUuidV4(raw.pageId, "pageId"),
    documentGeneration: assertDocumentGeneration(raw.documentGeneration),
  });
}

function parsePlainNotesBody(rawBody: Uint8Array): {
  notes: string;
  bodyBytes: Buffer;
} {
  if (!(rawBody instanceof Uint8Array)) {
    throw new AppError(
      400,
      "Save body must be raw bytes",
      "desktop_approval_unsupported",
    );
  }
  if (
    rawBody.byteLength === 0 ||
    rawBody.byteLength > DESKTOP_SAVE_MAX_BODY_BYTES
  ) {
    throw new AppError(
      400,
      "Unsupported Save body size",
      "desktop_approval_unsupported",
    );
  }
  const bodyBytes = Buffer.from(rawBody);
  for (let i = 0; i < bodyBytes.length; i++) {
    const b = bodyBytes[i]!;
    if (b < 0x21 || b > 0x7e) {
      throw new AppError(
        400,
        "Save body must be strict ASCII form encoding",
        "desktop_approval_unsupported",
      );
    }
  }
  const encoded = bodyBytes.toString("ascii");
  if (!RAW_NOTES_BODY_RE.test(encoded)) {
    throw new AppError(
      400,
      "Only a single urlencoded notes field is supported",
      "desktop_approval_unsupported",
    );
  }
  const params = new URLSearchParams(encoded);
  const entries = [...params.entries()];
  if (entries.length !== 1 || entries[0]![0] !== "notes") {
    throw new AppError(
      400,
      "Ambiguous or extra form fields are not supported",
      "desktop_approval_unsupported",
    );
  }
  const notes = entries[0]![1];
  if (
    notes.length === 0 ||
    notes.length > DESKTOP_SAVE_MAX_NOTES_LENGTH ||
    !PRINTABLE_ASCII_RE.test(notes) ||
    notes.trim().length === 0
  ) {
    throw new AppError(
      400,
      "Save notes must be non-blank bounded printable ASCII",
      "desktop_approval_unsupported",
    );
  }
  const canonical = new URLSearchParams([["notes", notes]]).toString();
  const canonicalBytes = Buffer.from(canonical, "ascii");
  if (
    canonicalBytes.length !== bodyBytes.length ||
    !crypto.timingSafeEqual(canonicalBytes, bodyBytes)
  ) {
    throw new AppError(
      400,
      "Save body did not roundtrip canonically",
      "desktop_approval_unsupported",
    );
  }
  return { notes, bodyBytes };
}

function normalizeSnapshot(
  raw: DesktopSaveAttemptSnapshot,
): NormalizedSnapshot {
  if (!raw || typeof raw !== "object") {
    throw new AppError(
      400,
      "Invalid Save snapshot",
      "desktop_approval_invalid",
    );
  }
  const binding = normalizeBinding(raw);
  if (raw.method !== "POST") {
    throw new AppError(
      400,
      "Only POST /save is supported",
      "desktop_approval_unsupported",
    );
  }
  if (raw.path !== DESKTOP_SAVE_PATH) {
    throw new AppError(
      400,
      "Only literal /save path is supported",
      "desktop_approval_unsupported",
    );
  }
  if (
    typeof raw.contentType !== "string" ||
    !CONTENT_TYPE_RE.test(raw.contentType)
  ) {
    throw new AppError(
      400,
      "Only application/x-www-form-urlencoded is supported",
      "desktop_approval_unsupported",
    );
  }
  let origin: string;
  try {
    origin = parseTrustedAsciiHttpsOrigin(raw.origin);
  } catch {
    throw new AppError(
      400,
      "Save requires a canonical ASCII HTTPS origin",
      "desktop_approval_unsupported",
    );
  }
  if (origin !== raw.origin) {
    throw new AppError(
      400,
      "Save origin must already be canonical",
      "desktop_approval_unsupported",
    );
  }
  const { notes, bodyBytes } = parsePlainNotesBody(raw.body);
  return Object.freeze({
    ...binding,
    origin,
    path: DESKTOP_SAVE_PATH,
    contentType: raw.contentType,
    notes,
    bodyBytes,
  });
}

function runSyncCallback(
  fn: () => void,
  asyncMessage: string,
  asyncCode: string,
): void {
  if (typeof fn !== "function") {
    throw new AppError(400, asyncMessage, asyncCode);
  }
  const result: unknown = fn();
  if (result !== undefined) {
    if (result instanceof Promise) {
      void result.catch(() => {});
    }
    throw new AppError(403, asyncMessage, asyncCode);
  }
}

function sameBinding(a: DesktopSaveBinding, b: DesktopSaveBinding): boolean {
  return (
    a.requester === b.requester &&
    a.anchor === b.anchor &&
    a.chatId === b.chatId &&
    a.handoffId === b.handoffId &&
    a.takeoverId === b.takeoverId &&
    a.pageId === b.pageId &&
    a.documentGeneration === b.documentGeneration
  );
}

function sameSnapshot(a: NormalizedSnapshot, b: NormalizedSnapshot): boolean {
  return (
    sameBinding(a, b) &&
    a.origin === b.origin &&
    a.path === b.path &&
    a.contentType === b.contentType &&
    a.notes === b.notes &&
    a.bodyBytes.length === b.bodyBytes.length &&
    crypto.timingSafeEqual(a.bodyBytes, b.bodyBytes)
  );
}

function toReviewView(attempt: PendingAttempt): DesktopSaveReviewView {
  return Object.freeze({
    reviewId: attempt.reviewId,
    origin: attempt.snapshot.origin,
    path: attempt.snapshot.path,
    notes: attempt.snapshot.notes,
  });
}

/**
 * Internal one-pending-attempt approval guard for an intercepted held plain-note
 * `POST <origin>/save` request. Never grants general submission permission,
 * never retries, and consumes irreversibly before synchronous dispatch.
 */
export class DesktopSaveApproval {
  private readonly now: () => number;
  private readonly ttlMs: number;
  private lastNow: number;
  private pending: PendingAttempt | null = null;
  private inTransition = false;
  private reentryDetected = false;
  private readonly terminal = new Map<
    string,
    "consumed" | "cancelled" | "expired"
  >();

  constructor(options: { now?: () => number; ttlMs?: number } = {}) {
    this.now = options.now ?? (() => performance.now());
    const ttl = options.ttlMs ?? DESKTOP_SAVE_MAX_TTL_MS;
    if (
      typeof ttl !== "number" ||
      !Number.isInteger(ttl) ||
      ttl <= 0 ||
      ttl > DESKTOP_SAVE_MAX_TTL_MS
    ) {
      throw new AppError(
        400,
        `Desktop approval TTL must be 1..${DESKTOP_SAVE_MAX_TTL_MS} ms`,
        "desktop_approval_invalid",
      );
    }
    this.ttlMs = ttl;
    const initial = this.now();
    if (typeof initial !== "number" || !Number.isFinite(initial)) {
      throw new AppError(
        500,
        "Monotonic clock unavailable",
        "desktop_approval_clock",
      );
    }
    this.lastNow = initial;
  }

  private recordTerminal(
    reviewId: string,
    state: "consumed" | "cancelled" | "expired",
  ): void {
    if (this.terminal.size >= MAX_TERMINAL_HISTORY) {
      const oldest = this.terminal.keys().next().value;
      if (oldest !== undefined) this.terminal.delete(oldest);
    }
    this.terminal.set(reviewId, state);
  }

  private readNow(): number {
    const current = this.now();
    if (
      typeof current !== "number" ||
      !Number.isFinite(current) ||
      current < this.lastNow
    ) {
      if (this.pending) {
        const dropped = this.pending;
        this.pending = null;
        this.recordTerminal(dropped.reviewId, "cancelled");
      }
      throw new AppError(
        409,
        "Desktop approval clock is not monotonic",
        "desktop_approval_clock",
      );
    }
    this.lastNow = current;
    return current;
  }

  private expireIfDue(nowMs: number): void {
    if (this.pending && nowMs >= this.pending.expiresAt) {
      const expired = this.pending;
      this.pending = null;
      this.recordTerminal(expired.reviewId, "expired");
    }
  }

  private withTransition<T>(fn: () => T): T {
    if (this.inTransition) {
      this.reentryDetected = true;
      throw new AppError(
        409,
        "Desktop approval cannot be re-entered during a transition",
        "desktop_approval_reentrant",
      );
    }
    this.inTransition = true;
    this.reentryDetected = false;
    try {
      return fn();
    } finally {
      this.inTransition = false;
      this.reentryDetected = false;
    }
  }

  hasPending(): boolean {
    const nowMs = this.readNow();
    this.expireIfDue(nowMs);
    return this.pending !== null;
  }

  stateOf(reviewId: string): DesktopSaveAttemptState {
    if (typeof reviewId !== "string" || !UUID_V4_RE.test(reviewId)) {
      return "unknown";
    }
    const nowMs = this.readNow();
    this.expireIfDue(nowMs);
    if (this.pending?.reviewId === reviewId) {
      return "pending";
    }
    return this.terminal.get(reviewId) ?? "unknown";
  }

  /**
   * Hold one externally intercepted plain-note Save attempt for explicit owner review.
   * Rejects while another unexpired attempt is pending.
   */
  hold(
    snapshot: DesktopSaveAttemptSnapshot,
    authorize: () => void,
  ): DesktopSaveReviewView {
    return this.withTransition(() => {
      const nowMs = this.readNow();
      this.expireIfDue(nowMs);
      runSyncCallback(
        authorize,
        "Desktop approval authorization must succeed synchronously",
        "desktop_approval_unauthorized",
      );
      if (this.reentryDetected) {
        throw new AppError(
          409,
          "Desktop approval cannot be re-entered during authorization",
          "desktop_approval_reentrant",
        );
      }
      const holdNow = this.readNow();
      this.expireIfDue(holdNow);
      if (this.pending !== null) {
        throw new AppError(
          409,
          "Another desktop Save approval is already pending",
          "desktop_approval_conflict",
        );
      }
      const normalized = normalizeSnapshot(snapshot);
      const attempt: PendingAttempt = Object.freeze({
        reviewId: crypto.randomUUID(),
        snapshot: normalized,
        createdAt: holdNow,
        expiresAt: holdNow + this.ttlMs,
      });
      this.pending = attempt;
      return toReviewView(attempt);
    });
  }

  /**
   * Read-only view of the currently pending review for the exact authenticated owner/session.
   * Never extends expiry and never exposes internal binding/body fields.
   */
  peek(
    binding: DesktopSaveBinding,
    authorize: () => void,
  ): DesktopSaveReviewView | null {
    return this.withTransition(() => {
      const nowMs = this.readNow();
      this.expireIfDue(nowMs);
      runSyncCallback(
        authorize,
        "Desktop approval authorization must succeed synchronously",
        "desktop_approval_unauthorized",
      );
      if (this.reentryDetected) {
        throw new AppError(
          409,
          "Desktop approval cannot be re-entered during authorization",
          "desktop_approval_reentrant",
        );
      }
      const peekNow = this.readNow();
      this.expireIfDue(peekNow);
      const normalizedBinding = normalizeBinding(binding);
      const active = this.pending;
      if (!active) return null;
      if (active.snapshot.requester !== normalizedBinding.requester) {
        throw new AppError(
          403,
          "Only the active takeover owner may view this approval",
          "desktop_approval_forbidden",
        );
      }
      if (!sameBinding(active.snapshot, normalizedBinding)) {
        throw new AppError(
          409,
          "Desktop session state no longer matches the pending approval",
          "desktop_approval_stale",
        );
      }
      return toReviewView(active);
    });
  }

  /**
   * Cancel any pending attempt (e.g. on disconnect, Done, revoke, navigation, or teardown).
   * Permitted even during an authorization callback; idempotent and never un-consumes.
   */
  cancel(): boolean {
    if (!this.pending) return false;
    const dropped = this.pending;
    this.pending = null;
    this.recordTerminal(dropped.reviewId, "cancelled");
    return true;
  }

  /**
   * Confirm the exact pending review once. Verifies fresh synchronous live auth,
   * non-extendable monotonic expiry, exact owner/session binding, and exact held
   * request bytes. Consumes irreversibly BEFORE invoking the single synchronous
   * dispatch callback so throws, reentry, or uncertain outcomes can never replay.
   */
  confirm(
    input: DesktopSaveConfirmInput,
    authorize: () => void,
    dispatch: (approved: DesktopApprovedSave) => void,
  ): void {
    this.withTransition(() => {
      if (typeof dispatch !== "function") {
        throw new AppError(
          400,
          "Desktop approval requires a synchronous dispatch callback",
          "desktop_approval_invalid",
        );
      }
      const reviewId = assertUuidV4(input?.reviewId, "reviewId");
      const nowMs = this.readNow();
      this.expireIfDue(nowMs);

      const active = this.pending;
      if (!active || active.reviewId !== reviewId) {
        const prior = this.terminal.get(reviewId);
        if (prior === "expired") {
          throw new AppError(
            409,
            "Desktop approval expired",
            "desktop_approval_expired",
          );
        }
        throw new AppError(
          409,
          "Desktop approval is no longer pending",
          "desktop_approval_unavailable",
        );
      }

      const terminateActive = () => {
        if (this.pending === active) {
          this.pending = null;
          this.recordTerminal(active.reviewId, "cancelled");
        }
      };

      try {
        runSyncCallback(
          authorize,
          "Desktop approval authorization must succeed synchronously",
          "desktop_approval_unauthorized",
        );
      } catch (err) {
        terminateActive();
        throw err;
      }
      if (this.reentryDetected) {
        terminateActive();
        throw new AppError(
          409,
          "Desktop approval cannot be re-entered during authorization",
          "desktop_approval_reentrant",
        );
      }
      if (this.pending !== active) {
        throw new AppError(
          409,
          "Desktop approval is no longer pending",
          "desktop_approval_unavailable",
        );
      }

      const commitNow = this.readNow();
      if (commitNow >= active.expiresAt) {
        this.pending = null;
        this.recordTerminal(active.reviewId, "expired");
        throw new AppError(
          409,
          "Desktop approval expired",
          "desktop_approval_expired",
        );
      }

      const currentRequester = assertUuidV4(
        input?.current?.requester,
        "requester",
      );
      if (currentRequester !== active.snapshot.requester) {
        throw new AppError(
          403,
          "Only the active takeover owner may confirm this approval",
          "desktop_approval_forbidden",
        );
      }

      let current: NormalizedSnapshot;
      try {
        current = normalizeSnapshot(input.current);
      } catch (err) {
        terminateActive();
        throw err;
      }

      if (!sameSnapshot(active.snapshot, current)) {
        terminateActive();
        throw new AppError(
          409,
          "Held Save request changed before confirmation",
          "desktop_approval_changed",
        );
      }

      if (this.pending !== active) {
        throw new AppError(
          409,
          "Desktop approval is no longer pending",
          "desktop_approval_unavailable",
        );
      }

      // Consume irreversibly BEFORE invoking the single synchronous dispatch callback.
      this.pending = null;
      this.recordTerminal(active.reviewId, "consumed");

      const approved: DesktopApprovedSave = Object.freeze({
        reviewId: active.reviewId,
        pageId: active.snapshot.pageId,
        documentGeneration: active.snapshot.documentGeneration,
        origin: active.snapshot.origin,
        path: active.snapshot.path,
        notes: active.snapshot.notes,
        body: Uint8Array.from(active.snapshot.bodyBytes),
      });

      const outcome: unknown = dispatch(approved);
      if (outcome !== undefined) {
        if (outcome instanceof Promise) {
          void outcome.catch(() => {});
        }
        throw new AppError(
          500,
          "Desktop approval dispatch must complete synchronously",
          "desktop_approval_async_dispatch",
        );
      }
    });
  }

  toJSON(): Record<string, never> {
    return {};
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return "[DesktopSaveApproval]";
  }
}
