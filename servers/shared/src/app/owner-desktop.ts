import { z } from 'zod';
import { DesktopViewerAuthority, type ViewerState } from './desktop-viewer-authority.js';
import { AppError } from './errors.js';
import type { OwnerDesktopJournal } from './owner-desktop-journal.js';

// No task, browser, page, or model identity is part of this protocol.
const uuid = z.string().regex(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u);
const query = z.object({ requestId: uuid }).strict();
const scope = query.extend({ sessionId: uuid });
const open = scope.extend({ launchProof: z.string().regex(/^[a-f0-9]{64}$/u) });
type Session = ViewerState & {
  state: 'ready' | 'connected' | 'closing' | 'parked' | 'resumed';
  sessionId: string;
  device: string;
  resumeId?: string;
};

export interface OwnerDesktopHold {
  // Must remain exclusive even after viewer disconnect and across a fresh Open.
  held(): boolean;
  park(): void;
  release(authorize: () => void, commit?: () => void): void;
}

interface Options {
  journal: OwnerDesktopJournal;
  pairedOwner(device: string): boolean;
  hostLive(): boolean;
  confirmEmpty(): Promise<boolean>;
  processesIdle?(streaming: boolean): boolean;
  // Close admission before draining. Must roll back only uncommitted acquisition on failure.
  pause(authorize: () => void): Promise<OwnerDesktopHold>;
  now?: () => number;
}

function unavailable(): never {
  throw new AppError(409, 'Desktop control is unavailable', 'desktop_unavailable');
}

export class OwnerDesktop extends DesktopViewerAuthority<Session> {
  private stopped = false;
  private busy = false;
  private hold?: OwnerDesktopHold;
  private readonly spent = new Set<string>();
  private last = 0;
  private clockFailed = false;

  private recovering = false;

  // Called before the runner, request handlers or background jobs are started.
  static async create(ops: Options) {
    const owner = new OwnerDesktop(ops);
    const prior = ops.journal.prior();
    if (!prior) return owner;
    const { device, sessionId } = prior;
    if (prior.phase === 'released') {
      owner.current = { device, sessionId, deadline: 0, state: 'resumed', resumeId: prior.resumeId };
    } else {
      // Restore exclusion, never credentials. A new pinned host must independently
      // prove absence before a recovered session can be parked or replaced.
      owner.hold = await ops.pause(() => {});
      owner.current = { device, sessionId, deadline: 0, state: 'closing' };
      owner.recovering = true;
    }
    return owner;
  }

  private constructor(private readonly ops: Options) {
    super(() => {
      const time = (ops.now ?? (() => performance.now()))();
      if (this.clockFailed || !Number.isFinite(time) || time < this.last) {
        this.clockFailed = true;
        unavailable();
      }
      return this.last = time;
    });
  }

  // No one-phase stream admission. Only the validated bridge may confirm a reservation.
  override attach() { return undefined; }

  private check(device: string) {
    if (this.stopped || this.ops.pairedOwner(device) !== true) unavailable();
  }

  private checkProcesses(streaming = false) {
    if (this.ops.processesIdle && this.ops.processesIdle(streaming) !== true)
      throw new AppError(409, 'Desktop work has not confirmed shutdown', 'desktop_busy');
  }

  protected live(s: Session) {
    if (this.current !== s || (s.state !== 'ready' && s.state !== 'connected')) return false;
    try {
      this.check(s.device);
      if (this.ops.hostLive() === true && this.hold?.held() === true && this.now() < s.deadline)
        return true;
    } catch { /* Loss of proof is a disconnect, never a release. */ }
    this.end(s);
    return false;
  }

  protected end(s: Session) {
    if (this.current !== s || (s.state !== 'ready' && s.state !== 'connected')) return;
    s.state = 'closing';
    clearInterval(s.timer);
    s.cookie = s.assetCookie = s.proof = undefined;
    s.streamReservation = undefined;
    const close = s.closeViewer;
    s.closeViewer = undefined;
    // The bridge verifies both sockets and the independent zero-client reading.
    // Before a reservation there are no sockets to close, but still require zero.
    void Promise.resolve().then(async () => {
      if (close) await close();
      else if (await this.ops.confirmEmpty() !== true) return;
      if (this.current === s && s.state === 'closing' && this.hold?.held() === true) {
        this.hold.park();
        s.state = 'parked';
      }
    }).catch(() => { /* Unconfirmed teardown remains fenced. */ });
  }

  stop() {
    this.stopped = true;
    if (this.current) this.end(this.current);
  }

  async dispatch(action: string, body: unknown, device: string, authorize: () => void) {
    const auth = () => {
      if (authorize() !== undefined) unavailable();
      this.check(device);
    };
    auth();
    const previous = this.current;
    if (previous && this.recovering) {
      if (this.busy || (previous.device !== device && action !== 'open')) unavailable();
      if (action === 'open') open.parse(body);
      else if (action === 'current') query.parse(body);
      else if (scope.parse(body).sessionId !== previous.sessionId) unavailable();
      this.busy = true;
      try {
        if (this.ops.hostLive() !== true || await this.ops.confirmEmpty() !== true) unavailable();
        auth();
        if (this.ops.hostLive() !== true || this.hold?.held() !== true) unavailable();
        this.hold.park();
        previous.state = 'parked';
        this.recovering = false;
      } catch { unavailable(); }
      finally { this.busy = false; }
    }
    if (action === 'current') {
      const { requestId } = query.parse(body);
      if (!previous || previous.device !== device) unavailable();
      this.live(previous);
      return { requestId, sessionId: previous.sessionId, state: previous.state };
    }
    const launch = action === 'open' ? open.parse(body) : undefined;
    const { requestId, sessionId } = launch ?? scope.parse(body);
    const reply = (s: Session) => ({ requestId, sessionId, state: s.state });
    if (!launch) {
      if (!previous || previous.device !== device || previous.sessionId !== sessionId) unavailable();
      if (action === 'status') {
        this.live(previous);
        return reply(previous);
      }
      if (action === 'receipt') {
        if (previous.state !== 'resumed' || previous.resumeId !== requestId) unavailable();
        return reply(previous);
      }
      if (action === 'close') {
        if (previous.state === 'resumed') unavailable();
        this.end(previous);
        return reply(previous);
      }
      if (action !== 'resume' || previous.state !== 'parked') unavailable();
    } else if (previous && previous.state !== 'parked' && previous.state !== 'resumed') {
      unavailable();
    }
    const keys = launch ? [requestId, sessionId, launch.launchProof] : [requestId];
    if (this.busy || new Set(keys).size !== keys.length || this.spent.size + keys.length > 4096 ||
        keys.some(key => this.spent.has(key))) unavailable();
    const verify = () => {
      if (this.current !== previous || this.ops.hostLive() !== true ||
          (this.hold && this.hold.held() !== true)) unavailable();
      auth();
    };
    this.busy = true;
    try {
      verify();
      this.ops.journal.assertFresh(keys);
      keys.forEach(key => this.spent.add(key));
      let empty = false;
      try { empty = await this.ops.confirmEmpty(); } catch { unavailable(); }
      if (empty !== true) unavailable();
      verify();
      if (!launch) {
        if (!previous || !this.hold || previous.state !== 'parked') unavailable();
        this.checkProcesses();
        this.hold.release(verify, () => this.ops.journal.release(device, sessionId, requestId));
        this.hold = undefined;
        previous.state = 'resumed';
        previous.resumeId = requestId;
        return reply(previous);
      }
      // Reconnection rotates ALL stream credentials while retaining the exact automation hold.
      const deadline = this.now() + 15_000;
      const commit = () => {
        verify();
        this.checkProcesses();
        if (this.now() >= deadline) unavailable();
      };
      this.ops.journal.requireReader();
      if (!this.hold) this.hold = await this.ops.pause(commit);
      // A failed write cannot hand out a viewer. Retain exclusion for a fresh Open.
      commit();
      this.ops.journal.hold(device, sessionId, requestId, launch.launchProof);
      const s: Session = { device, sessionId, deadline, state: 'ready', proof: launch.launchProof };
      this.current = s;
      // Keep process enumeration off the per-payload path. A lost proof ends
      // input; only a separately verified Resume can release the pause.
      s.timer = setInterval(() => {
        if (!this.live(s)) return;
        try { this.checkProcesses(s.state === 'connected' || !!s.streamReservation); }
        catch { this.end(s); }
      }, 100);
      s.timer.unref();
      try {
        auth();
        if (!this.live(s)) unavailable();
        return reply(s);
      } catch (error) {
        this.end(s);
        throw error;
      }
    } finally {
      this.busy = false;
    }
  }
}
