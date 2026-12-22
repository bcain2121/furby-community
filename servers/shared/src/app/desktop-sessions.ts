import { DesktopViewerAuthority, type ViewerState } from "./desktop-viewer-authority.js";
import { z } from "zod";
import type { CompanionBrowser, DesktopPauseHandle } from "./browser.js";
import type { BrowserHandoffs } from "./browser-handoffs.js";
import { AppError } from "./errors.js";

// Session receipts are scoped to the current process, never replayed on restart.
// Host sessions additionally require the live display witness and owned transport.
// A persisted continuation still requires the exact worker session in assertResumedRun.
const uuid = z
  .string()
  .regex(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
  );
const hex = /^[0-9a-f]{64}$/u;
const ids = z
  .object({ chatId: uuid, handoffId: uuid, takeoverId: uuid, requestId: uuid })
  .strict();
const take = ids.extend({ launchProof: z.string().regex(hex) });
type Ids = z.infer<typeof ids>;
type State =
  | "ready"
  | "connected"
  | "closing"
  | "parked"
  | "resuming"
  | "resumed"
  | "abandoned";
type Session = Omit<Ids, "requestId"> & {
  device: string;
  anchor: string;
  page: string;
  handle: DesktopPauseHandle;
  mutations: Set<string>;
  // A generic snapshot is never proof that a specific Resume succeeded or failed.
  resumeId?: string;
  releaseFailed?: boolean;
  state: State;
} & ViewerState;
function deny(): never {
  throw new AppError(
    409,
    "Desktop control is unavailable",
    "desktop_unavailable",
  );
}

export class DesktopSessions extends DesktopViewerAuthority<Session> {
  private preparing = false;
  private stopped = false;
  private readonly spent = new Set<string>();
  // Retain completed receipts for this bounded trial, not launch secrets or streams.
  private readonly completed = new Map<
    string,
    Ids & { device: string; anchor: string }
  >();
  constructor(
    private readonly browser: CompanionBrowser,
    private readonly jobs: BrowserHandoffs,
    private readonly cancelHeld: (id: string) => void,
    now = () => performance.now(),
    private readonly hostAuthority?: () => boolean,
  ) { super(now); }

  private requireHost() {
    if (!this.hostAuthority) return;
    try {
      if (this.hostAuthority() === true) return;
    } catch { /* Never accept an indeterminate host. */ }
    deny();
  }

  private check(s: Session) {
    if (
      this.stopped ||
      s !== this.current ||
      this.jobs.assertDesignatedDevice() !== s.anchor
    )
      deny();
    this.jobs.assertActivePairedDevice(s.device);
  }
  private checkJob(s: Session) {
    this.check(s);
    const view = this.jobs.view(s.chatId, s.handoffId, s.device);
    if (
      view.state !== "paused" ||
      view.pageId !== s.page ||
      !s.handle.sessionId ||
      !this.browser.hasActiveHandoff(s.handoffId, s.handle.sessionId)
    )
      deny();
  }
  protected live(s: Session) {
    if (s.state !== "ready" && s.state !== "connected") return false;
    try {
      this.requireHost();
      this.checkJob(s);
      if (
        this.browser.desktopPauseState() === "active" &&
        this.now() < s.deadline
      )
        return true;
    } catch {
      /* any loss of authority terminates the stream */
    }
    this.end(s);
    return false;
  }

  protected end(s: Session) {
    if (s !== this.current || (s.state !== "connected" && s.state !== "ready"))
      return;
    s.state = "closing";
    s.cookie = undefined;
    s.assetCookie = undefined;
    s.proof = undefined;
    s.streamReservation = undefined;
    clearInterval(s.timer);
    const close = s.closeViewer;
    s.closeViewer = undefined;
    void Promise.resolve()
      .then(() => close?.())
      .then(() => {
        this.browser.doneDesktopPause(s.handle, () => {
          if (this.current !== s || s.state !== "closing") deny();
        });
        s.state = "parked";
      })
      .catch(() => {
        /* Unknown closure stays fenced. Never convert a timeout to success. */
      });
  }
  stop() {
    this.stopped = true;
    if (this.current) this.end(this.current);
  }

  private async acquire(
    input: z.infer<typeof take>,
    device: string,
    authorize: () => void,
    canAcquire?: () => void,
  ) {
    const { chatId, handoffId, takeoverId, launchProof, requestId } = input;
    if (
      this.preparing ||
      (this.current &&
        this.current.state !== "resumed" &&
        this.current.state !== "abandoned") ||
      this.spent.has(takeoverId) ||
      this.spent.has(launchProof) ||
      this.spent.has(requestId) ||
      this.spent.size >= 3072
    )
      deny();
    const anchor = this.jobs.assertDesignatedDevice();
    const verify = () => {
      authorize();
      canAcquire?.();
      this.requireHost();
      if (this.stopped || this.jobs.assertDesignatedDevice() !== anchor) deny();
      this.jobs.assertActivePairedDevice(device);
    };
    verify();
    const view = this.jobs.view(chatId, handoffId, device);
    const page = view.pageId;
    if (!page || !["waiting", "paused"].includes(view.state)) deny();
    this.preparing = true;
    this.spent.add(takeoverId);
    this.spent.add(launchProof);
    this.spent.add(requestId);
    try {
      // Select the exact task through the worker's custody protocol. This lease
      // is internal: no legacy viewer receives it. Park before global exclusion.
      const { viewerId } = await this.jobs.claim(
        chatId,
        handoffId,
        device,
        verify,
      );
      await this.jobs.park(chatId, handoffId, device, viewerId, verify);
      const parked = () => {
        verify();
        const v = this.jobs.view(chatId, handoffId, device);
        if (v.state !== "paused" || v.pageId !== page) deny();
      };
      const handle = await this.browser.acquireDesktopPause(parked);
      const s: Session = {
        chatId,
        handoffId,
        takeoverId,
        device,
        anchor,
        page,
        handle,
        mutations: new Set([requestId]),
        state: "ready",
        proof: launchProof,
        deadline: this.now() + 15_000,
      };
      this.current = s;
      s.timer = setInterval(() => this.live(s), 100);
      s.timer.unref();
      if (!this.live(s)) deny();
      return s;
    } finally {
      this.preparing = false;
    }
  }

  // Discovery and mutation share the same eligibility check. Never return a
  // stream credential or permit discovery while handback is still executing.
  private recovery(s: Session | undefined, device: string) {
    if (
      !s ||
      this.stopped ||
      this.current !== s ||
      this.browser.desktopPauseState() !== "parked" ||
      this.jobs.assertDesignatedDevice() !== s.anchor
    )
      deny();
    this.jobs.assertActivePairedDevice(device);
    const active = this.jobs.isActivePairedDevice(s.device);
    if (device !== (active ? s.device : s.anchor)) deny();
    if (s.state === "resuming" && s.releaseFailed) {
      this.jobs.desktopAdmission(
        s.chatId,
        s.handoffId,
        s.handle.sessionId,
        s.page,
      );
      return s;
    }
    if (s.state !== "parked") deny();
    const view = this.jobs.view(s.chatId, s.handoffId, device);
    if (
      !["expired", "ended", "browser_lost"].includes(view.state) &&
      (active || view.state !== "paused" || view.pageId !== s.page)
    )
      deny();
    return s;
  }

  async dispatch(
    action: string,
    body: unknown,
    device: string,
    authorize: () => void,
    canAcquire?: () => void,
  ) {
    if (this.stopped) deny();
    authorize();
    this.jobs.assertActivePairedDevice(device);
    if (action === "recovery") {
      const { requestId } = ids.pick({ requestId: true }).strict().parse(body);
      const { chatId, handoffId, takeoverId } = this.recovery(
        this.current,
        device,
      );
      return { chatId, handoffId, takeoverId, requestId, state: "abandonable" };
    }
    const launch = action === "take" ? take.parse(body) : undefined;
    const { chatId, handoffId, takeoverId, requestId } =
      launch ?? ids.parse(body);
    if (action === "receipt") {
      const saved = this.completed.get(takeoverId);
      if (
        saved &&
        saved.requestId === requestId &&
        saved.device === device &&
        saved.chatId === chatId &&
        saved.handoffId === handoffId &&
        this.jobs.assertDesignatedDevice() === saved.anchor
      )
        return { chatId, handoffId, takeoverId, requestId, state: "resumed" };
    }
    const s = launch
      ? await this.acquire(launch, device, authorize, canAcquire)
      : this.current;
    if (
      !s ||
      (s.device !== device && !(action === "abandon" && s.anchor === device)) ||
      s.chatId !== chatId ||
      s.handoffId !== handoffId ||
      s.takeoverId !== takeoverId
    )
      deny();
    if (action === "abandon") {
      const guard = () => {
        authorize();
        if (s.mutations.has(requestId)) deny();
        this.recovery(s, device);
      };
      guard();
      if (s.releaseFailed) {
        // The worker returned, but release was refused after commit. Cancel
        // only that still-held run via the normal stop path before unlocking.
        const admission = () =>
          this.jobs.desktopAdmission(
            chatId,
            handoffId,
            s.handle.sessionId,
            s.page,
          );
        const run = admission();
        if (run.status === "queued") this.cancelHeld(run.id);
        if (admission().status !== "cancelled") deny();
      }
      this.browser.resumeDesktopPause(s.handle, guard);
      s.state = "abandoned";
      return { chatId, handoffId, takeoverId, requestId, state: s.state };
    }
    this.check(s);
    if (action === "receipt") {
      if (
        s.resumeId !== requestId ||
        !["parked", "resuming", "resumed"].includes(s.state)
      )
        deny();
      return { chatId, handoffId, takeoverId, requestId, state: s.state };
    }
    if (action === "done" || action === "resume") {
      if (s.mutations.has(requestId) || s.mutations.size >= 128) deny();
      s.mutations.add(requestId);
    }
    if (action === "done") {
      this.end(s);
      if (s.state !== "closing" && s.state !== "parked") deny();
    } else if (action === "resume") {
      if (s.state !== "parked") deny();
      const verify = () => {
        authorize();
        this.check(s);
        this.requireHost();
      };
      this.checkJob(s);
      s.resumeId = requestId;
      s.state = "resuming";
      try {
        await this.jobs.resume(
          chatId,
          handoffId,
          device,
          verify,
          s.handle,
          true,
        );
      } catch (error) {
        // Never infer a refusal from a closed viewer. Confirm no durable admission
        // and no release even when the requesting pairing expired mid-check.
        if (
          this.current === s &&
          this.browser.desktopPauseState() === "parked" &&
          this.jobs.assertDesignatedDevice() === s.anchor &&
          ["paused", "browser_lost", "expired", "ended"].includes(
            this.jobs.view(chatId, handoffId, s.anchor).state,
          )
        ) {
          s.state = "parked";
        } else if (
          this.current === s &&
          this.browser.desktopPauseState() === "parked"
        ) {
          // No second admission, no automatic release. A separate authorized
          // recovery may cancel the exact still-held run and only then unlock.
          s.releaseFailed = true;
        }
        throw error;
      }
      if (this.browser.desktopPauseState() !== "idle") deny();
      s.state = "resumed";
      this.completed.set(takeoverId, {
        chatId,
        handoffId,
        takeoverId,
        requestId,
        device,
        anchor: s.anchor,
      });
    } else if (action === "status") {
      this.live(s);
    } else if (action !== "take") deny();
    authorize();
    return { chatId, handoffId, takeoverId, requestId, state: s.state };
  }
}
