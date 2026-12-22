import type http from 'node:http';
import type { AppStore } from './store.js';

/** Durable bounded replay, woken by commits; slower reads also observe child-process writes/revocation. */
export function beginEventReplay(
  store: AppStore,
  response: http.ServerResponse,
  token: string,
  after: number,
  onClose: () => void,
) {
  let cursor = after,
    heartbeatAt = Date.now(),
    closed = false,
    pending: NodeJS.Immediate | undefined;
  const queue = () => {
    if (!closed && !pending)
      pending = setImmediate(() => {
        pending = undefined;
        pump();
      });
  };
  const unsubscribe = store.changes.subscribe(queue);
  const fallback = setInterval(queue, 1000);
  fallback.unref();
  function cleanup() {
    if (closed) return;
    closed = true;
    unsubscribe();
    clearInterval(fallback);
    if (pending) clearImmediate(pending);
    pending = undefined;
    onClose();
  }
  function stop() {
    cleanup();
    if (!response.destroyed && !response.writableEnded) response.end();
  }
  function pump() {
    if (closed) return;
    if (response.destroyed || response.writableEnded) {
      cleanup();
      return;
    }
    try {
      store.authenticate(token);
      const events = store.events(cursor); // AppStore retains its 100-record replay cap and cursor policy.
      for (const event of events) {
        cursor = event.seq;
        if (!response.write(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`)) {
          response.destroy();
          cleanup();
          return;
        }
      }
      if (Date.now() - heartbeatAt >= 15000) {
        if (!response.write(': heartbeat\n\n')) {
          response.destroy();
          cleanup();
          return;
        }
        heartbeatAt = Date.now();
      }
      if (events.length === 100) queue(); // Catch up in bounded turns, without waiting another fallback interval.
    } catch {
      stop();
    }
  }
  response.once('close', cleanup);
  queue();
  return stop;
}
