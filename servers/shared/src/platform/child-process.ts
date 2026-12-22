import type { ChildProcess } from 'node:child_process';

export const supportsProcessGroups = (platform: NodeJS.Platform = process.platform) =>
  platform === 'darwin' || platform === 'linux';

/** Only use processGroup for a child actually spawned as its own detached group. */
export function signalOwnedChild(
  child: ChildProcess,
  signal: NodeJS.Signals,
  processGroup = false,
) {
  if (!child.pid || !Number.isSafeInteger(child.pid) || child.pid <= 0) return false;
  if (processGroup && supportsProcessGroups())
    try {
      process.kill(-child.pid, signal);
      return true;
    } catch {
      /* The owned child may already be gone; try its direct handle. */
    }
  return child.kill(signal);
}

/**
 * Drain only a child spawned as its own detached group. The leader's exit is not proof that its
 * descendants exited. Keep escalation alive through cleanup, including after a successful preview.
 * This is ordinary process-group cleanup, not containment of a process that deliberately escapes it.
 */
export async function cleanupOwnedProcessGroup(child: ChildProcess, graceMs = 2000) {
  if (!supportsProcessGroups() || !child.pid || !Number.isSafeInteger(child.pid) || child.pid <= 0)
    return;
  if (!Number.isFinite(graceMs) || graceMs < 0 || graceMs > 10000)
    throw Error('Owned process-group cleanup requires a bounded grace period');
  const group = -child.pid;
  const exists = async () => {
    const settleUntil = performance.now() + 250;
    while (true) {
      try {
        process.kill(group, 0);
        return true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ESRCH') return false;
        // macOS can briefly return EPERM while an exited leader's killed group disappears.
        // Retry only after confirmed leader exit; lasting permission failures are never success.
        if (
          code !== 'EPERM' ||
          (child.exitCode === null && child.signalCode === null) ||
          performance.now() >= settleUntil
        )
          throw error;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
  };
  const signal = (value: NodeJS.Signals) => {
    try {
      process.kill(group, value);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  };
  if (!(await exists())) return;
  signal('SIGTERM');
  const end = performance.now() + graceMs;
  while (performance.now() < end && (await exists()))
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(25, Math.max(1, end - performance.now()))),
    );
  if (await exists()) signal('SIGKILL');
}
