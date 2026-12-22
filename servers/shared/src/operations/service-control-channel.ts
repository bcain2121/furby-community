import crypto from 'node:crypto';
import { z } from 'zod';
import type { RuntimeControlHost } from '../app/service-contracts.js';

const boundSchema = z
  .object({
    type: z.literal('service-bound'),
    nonce: z.uuid(),
    managerId: z.uuid(),
    resumeCommandId: z.uuid().nullable(),
    rebindPort: z.number().int().min(1).max(65535).nullable(),
  })
  .strict();
/** The worker receives this only over its own parent's IPC channel, never from HTTP/config/chat. */
export async function bindServiceControl() {
  if (process.env.FURBY_CONTROL_MANAGER !== 'v1' || !process.connected || !process.send)
    return undefined;
  const nonce = crypto.randomUUID();
  const wait = (type: string, commandId?: string) =>
    new Promise<unknown>((resolve, reject) => {
      const finish = (error?: Error, value?: unknown) => {
        clearTimeout(timer);
        process.off('message', message);
        process.off('disconnect', disconnected);
        error ? reject(error) : resolve(value);
      };
      const message = (raw: unknown) => {
        if (
          raw &&
          typeof raw === 'object' &&
          (raw as any).type === type &&
          (raw as any).nonce === nonce &&
          (!commandId || (raw as any).commandId === commandId)
        )
          finish(undefined, raw);
      };
      const disconnected = () => finish(Error('Supervisor disconnected'));
      const timer = setTimeout(() => finish(Error('Supervisor did not acknowledge')), 3000);
      timer.unref();
      process.on('message', message);
      process.once('disconnect', disconnected);
    });
  const send = (message: object) =>
    new Promise<void>((resolve, reject) => {
      if (!process.connected || !process.send) {
        reject(Error('Supervisor disconnected'));
        return;
      }
      process.send(message, (error) => (error ? reject(error) : resolve()));
    });
  const exchange = async (message: object, type: string, commandId?: string) => {
    const reply = wait(type, commandId);
    try {
      await send(message);
      return await reply;
    } catch (error) {
      void reply.catch(() => undefined);
      throw error;
    }
  };
  const value = boundSchema.parse(
    await exchange({ type: 'service-ready', nonce }, 'service-bound'),
  );
  const host: RuntimeControlHost = {
    managerId: value.managerId,
    resumeCommandId: value.resumeCommandId,
    connected: () => process.connected === true,
    async restart(commandId, drain) {
      await exchange({ type: 'service-request', nonce, commandId }, 'service-accepted', commandId);
      await drain();
      await exchange({ type: 'service-released', nonce, commandId }, 'service-exit', commandId);
      process.exitCode = 75;
      if (process.connected) process.disconnect();
    },
  };
  return {
    host,
    rebindPort: value.rebindPort,
    listening: (port: number) => send({ type: 'service-listening', nonce, port }),
  };
}
