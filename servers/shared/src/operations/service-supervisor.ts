import { workerNodeArgs } from '../runtime/worker-module.js';
import crypto from 'node:crypto';
import { fork, type ChildProcess } from 'node:child_process';
import { z } from 'zod';

const uuid = z.uuid(),
  port = z.number().int().min(1).max(65535);
/** One replacement, only after a matching request/release and the old process's actual exit. No crash loop. */
export async function superviseService(
  worker: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  declaredPort: number,
) {
  const managerId = crypto.randomUUID();
  let active: ChildProcess | undefined,
    stopping = false,
    rebindPort: number | null = declaredPort || null,
    resumeCommandId: string | null = null;
  const stop = (signal: NodeJS.Signals) => {
    stopping = true;
    active?.kill(signal);
  };
  const interrupt = () => stop('SIGINT'),
    terminate = () => stop('SIGTERM');
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  try {
    while (!stopping) {
      const child = fork(worker, args, {
        execArgv: workerNodeArgs(worker),
        env: { ...env, FURBY_CONTROL_MANAGER: 'v1' },
        stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
      });
      active = child;
      let nonce: string | undefined,
        expected: string | undefined,
        released = false,
        listening = false,
        failed = false,
        drainTimer: NodeJS.Timeout | undefined;
      const send = (message: object) => {
        if (child.connected)
          child.send(message, () => {
            /* Disconnect/exit is handled by the lifecycle below. */
          });
      };
      child.on('message', (raw: unknown) => {
        if (active !== child || stopping || !raw || typeof raw !== 'object') return;
        const message = raw as Record<string, unknown>;
        if (message.type === 'service-ready' && !nonce) {
          const parsed = uuid.safeParse(message.nonce);
          if (!parsed.success) return;
          nonce = parsed.data;
          send({
            type: 'service-bound',
            nonce,
            managerId,
            resumeCommandId,
            rebindPort: declaredPort === 0 ? rebindPort : null,
          });
          return;
        }
        if (!nonce || message.nonce !== nonce) return;
        if (message.type === 'service-listening') {
          const parsed = port.safeParse(message.port);
          if (!parsed.success || (rebindPort !== null && parsed.data !== rebindPort)) {
            failed = true;
            child.kill('SIGTERM');
            return;
          }
          rebindPort = parsed.data;
          listening = true;
          return;
        }
        if (message.type === 'service-request' && listening && !expected && !failed) {
          const id = uuid.safeParse(message.commandId);
          if (!id.success) return;
          expected = id.data;
          drainTimer = setTimeout(() => {
            failed = true;
            console.error(
              JSON.stringify({ operation: 'backend-restart-refused', reason: 'drain-timeout' }),
            );
          }, 45_000);
          drainTimer.unref();
          send({ type: 'service-accepted', nonce, commandId: expected });
          return;
        }
        if (
          message.type === 'service-released' &&
          expected &&
          message.commandId === expected &&
          !failed
        ) {
          released = true;
          send({ type: 'service-exit', nonce, commandId: expected });
        }
      });
      const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolve) => {
          child.once('error', () => {
            failed = true;
            resolve({ code: 1, signal: null });
          });
          child.once('exit', (code, signal) => resolve({ code, signal }));
        },
      );
      if (drainTimer) clearTimeout(drainTimer);
      active = undefined;
      child.removeAllListeners('message');
      if (stopping) return 0;
      if (result.code === 75 && expected && released && !failed && listening) {
        resumeCommandId = expected;
        console.log(JSON.stringify({ operation: 'backend-restarting', commandId: expected }));
        continue;
      }
      if (result.code === 75) return 1;
      return result.code ?? 1;
    }
    return 0;
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  }
}
