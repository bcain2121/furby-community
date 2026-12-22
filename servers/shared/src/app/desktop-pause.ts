import crypto from 'node:crypto';
import { AppError } from './errors.js';

export type DesktopPauseState = 'idle' | 'pausing' | 'active' | 'parked';

export interface DesktopPauseHandle {
  readonly id: string;
  readonly sessionId: string | null;
}

/**
 * Internal exclusive automation barrier for CompanionBrowser.
 * Unused while state === 'idle' (zero behavior change).
 * Once pausing/active/parked, automation, observation, startup/control, and storage
 * are synchronously denied until explicit Done followed by separate Resume with
 * the exact matching handle and refreshed authorization guard.
 */
export class DesktopPauseBarrier {
  private _state: DesktopPauseState = 'idle';
  private _handle: DesktopPauseHandle | null = null;
  private _workerUncertain = false;

  get state(): DesktopPauseState {
    return this._state;
  }

  get blocking(): boolean {
    return this._state !== 'idle';
  }

  get pausing(): boolean {
    return this._state === 'pausing';
  }

  assertAutomationAllowed(): void {
    if (this._state !== 'idle') {
      throw new AppError(
        409,
        'Browser automation is paused for desktop control',
        'browser_desktop_paused',
      );
    }
  }

  begin(sessionId: string | null): DesktopPauseHandle {
    if (this._state !== 'idle') {
      throw new AppError(
        409,
        'Desktop browser pause is already active or pending',
        'browser_desktop_pause_conflict',
      );
    }
    const handle: DesktopPauseHandle = Object.freeze({
      id: crypto.randomUUID(),
      sessionId,
    });
    this._state = 'pausing';
    this._handle = handle;
    this._workerUncertain = false;
    return handle;
  }

  markWorkerUncertain(): void {
    if (this._state === 'pausing') {
      this._workerUncertain = true;
    }
  }

  /** Safety teardown aborts an ungranted pause but NEVER auto-resumes an active or parked barrier. */
  onSafetyTeardown(): void {
    if (this._state === 'pausing') {
      this._state = 'idle';
      this._handle = null;
      this._workerUncertain = false;
    }
  }

  abortPending(handle: DesktopPauseHandle): void {
    if (this._state === 'pausing' && this._handle?.id === handle.id) {
      this._state = 'idle';
      this._handle = null;
      this._workerUncertain = false;
    }
  }

  completeAcquire(handle: DesktopPauseHandle): DesktopPauseHandle {
    if (this._state !== 'pausing' || this._handle?.id !== handle.id || this._workerUncertain) {
      this.abortPending(handle);
      throw new AppError(
        409,
        'Browser state changed or became uncertain while pausing for desktop control',
        'browser_desktop_pause_uncertain',
      );
    }
    this._state = 'active';
    return handle;
  }

  private assertMatchingHandle(handle: DesktopPauseHandle): void {
    if (
      !this._handle ||
      !handle ||
      typeof handle.id !== 'string' ||
      handle.id !== this._handle.id ||
      handle.sessionId !== this._handle.sessionId
    ) {
      throw new AppError(
        409,
        'Desktop pause handle does not match the active barrier',
        'browser_desktop_pause_handle_mismatch',
      );
    }
  }

  markDone(handle: DesktopPauseHandle): void {
    if (this._state !== 'active') {
      throw new AppError(
        409,
        'Desktop pause must be active before Done',
        'browser_desktop_pause_invalid_state',
      );
    }
    this.assertMatchingHandle(handle);
    this._state = 'parked';
  }

  assertParkedHandle(handle: DesktopPauseHandle): void {
    if (this._state !== 'parked') {
      throw new AppError(
        409,
        'Desktop pause must be parked before job-bound return',
        'browser_desktop_pause_invalid_state',
      );
    }
    this.assertMatchingHandle(handle);
  }

  resume(handle: DesktopPauseHandle): void {
    if (this._state !== 'parked') {
      throw new AppError(
        409,
        'Desktop pause requires explicit Done before Resume',
        'browser_desktop_pause_invalid_state',
      );
    }
    this.assertMatchingHandle(handle);
    this._state = 'idle';
    this._handle = null;
    this._workerUncertain = false;
  }
}
