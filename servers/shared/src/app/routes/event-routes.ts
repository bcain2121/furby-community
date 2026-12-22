import { beginEventReplay } from '../event-replay.js';
import { AppError } from '../store.js';
import { APP_LIMITS } from '../contracts.js';
import { defineRoute, type RouteEntry } from '../http-routing.js';
import type { RouteServices } from '../route-services.js';

export function createEventRoutes({
  store,
  streams,
  deviceStreams,
  eventStops,
}: Pick<RouteServices, 'store' | 'streams' | 'deviceStreams' | 'eventStops'>): RouteEntry[] {
  return [
    defineRoute(
      { path: '/v1/events', method: 'GET' },
      async ({ request, response, url, token, actor }) => {
        const after = Number(
          url.searchParams.get('after') ?? request.headers['last-event-id'] ?? 0,
        );
        if (!Number.isSafeInteger(after) || after < 0)
          throw new AppError(400, 'Invalid event cursor');
        const channel = request.headers['x-furby-event-channel'];
        if (channel !== undefined && channel !== 'foreground' && channel !== 'background')
          throw new AppError(400, 'Invalid event channel');
        store.pruneEvents();
        store.validateCursor(after);
        // A mobile network can disappear without closing its old TCP socket. The same
        // authenticated phone/channel replaces that socket; it cannot evict another device.
        const streamKey = channel === undefined ? undefined : `${actor.id}:${channel}`;
        const previous = streamKey ? deviceStreams.get(streamKey) : undefined;
        if (previous) {
          streams.delete(previous);
          previous.destroy();
        }
        if (streams.size >= APP_LIMITS.eventStreams)
          throw new AppError(429, 'Too many live streams', 'event_stream_limit');
        response.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-store',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
          // Capture the authenticated stream's initial replay boundary before its pump starts.
          // Clients still apply every frame; this watermark only fences decorative transitions.
          'X-Furby-Replay-Through': String(store.cursor()),
        });
        response.write(': connected\n\n');
        streams.add(response);
        if (streamKey) deviceStreams.set(streamKey, response);
        const stop = beginEventReplay(store, response, token, after, () => {
          eventStops.delete(stop);
          streams.delete(response);
          if (streamKey && deviceStreams.get(streamKey) === response)
            deviceStreams.delete(streamKey);
        });
        eventStops.add(stop);
        return true;
      },
    ),
  ];
}
