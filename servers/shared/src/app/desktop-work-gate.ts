import type { CompanionBrowser } from './browser.js';
import type { OwnerDesktopHold } from './owner-desktop.js';
import { AppError } from './errors.js';

type BrowserBarrier = Pick<CompanionBrowser,
  'acquireDesktopPause' | 'desktopPauseState' | 'doneDesktopPause' | 'resumeDesktopPause'>;

// One instance per workstation. Call run() around the entire lifetime of each
// conflicting action/observation, including background work and cancellation cleanup.
// Chat and Stop do not enter this gate. Never treat a cancellation request as drain.
export class DesktopWorkGate {
  private exclusive?: symbol;
  private count = 0;
  private empty?: () => void;

  get blocked() { return this.exclusive !== undefined; }

  // Synchronous admission for child processes whose lifetime outlasts the initiating request.
  enter(): () => void {
    if (this.blocked) throw new AppError(409, 'Desktop work is paused', 'desktop_paused');
    this.count++;
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      if (--this.count === 0) this.empty?.();
    };
  }

  async run<T>(operation: () => Promise<T>): Promise<T> {
    const leave = this.enter();
    try {
      return await operation();
    } finally {
      leave();
    }
  }

  async pause(browser: BrowserBarrier, authorize: () => void): Promise<OwnerDesktopHold> {
    if (this.exclusive) throw new AppError(409, 'Desktop is busy', 'desktop_busy');
    const key = this.exclusive = Symbol('exclusive desktop');
    let timer: NodeJS.Timeout | undefined;
    try {
      if (this.count) await new Promise<void>((resolve, reject) => {
        this.empty = resolve;
        timer = setTimeout(() => reject(new AppError(409,
          'Desktop work is still finishing', 'desktop_busy')), 4_000);
      });
      const handle = await browser.acquireDesktopPause(authorize);
      // A fresh connection can reuse a parked hold without an automation gap.
      let parked = false;
      const held = () => this.exclusive === key && this.count === 0 &&
        browser.desktopPauseState() === (parked ? 'parked' : 'active');
      const requireHeld = () => {
        if (!held()) throw new AppError(409, 'Desktop pause changed', 'desktop_busy');
      };
      return Object.freeze({
        held,
        park: () => {
          requireHeld();
          if (!parked) browser.doneDesktopPause(handle, requireHeld);
          parked = true;
        },
        release: (check: () => void, commit?: () => void) => {
          requireHeld();
          if (!parked) throw new AppError(409, 'Desktop is not parked', 'desktop_busy');
          browser.resumeDesktopPause(handle, check, commit);
          this.exclusive = undefined;
        },
      });
    } catch (error) {
      this.exclusive = undefined;
      throw error;
    } finally {
      clearTimeout(timer);
      this.empty = undefined;
    }
  }
}
