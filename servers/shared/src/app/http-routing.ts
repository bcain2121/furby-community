import type http from 'node:http';
import { APP_LIMITS, APP_PROTOCOL } from './contracts.js';
import { AppError } from './store.js';

/** Request authority is supplied after authentication, never captured by a route factory. */
export interface RouteRequest {
  request: http.IncomingMessage;
  response: http.ServerResponse;
  url: URL;
  route: string;
  method: string | undefined;
  token: string;
  actor: { id: string };
}
interface RouteSelector {
  path: string | RegExp | ((path: string) => boolean);
  method?: string;
  where?: (match: readonly string[]) => boolean;
  name?: string;
}
export interface RouteEntry extends RouteSelector {
  handle: (request: RouteRequest, match: readonly string[]) => Promise<boolean | void>;
}

/** An unhandled family or delegate explicitly falls through to the next ordered row. */
export function defineRoute(selector: RouteSelector, handle: RouteEntry['handle']): RouteEntry {
  return { ...selector, handle };
}
export async function dispatchRoutes(entries: readonly RouteEntry[], request: RouteRequest) {
  for (const entry of entries) {
    if (entry.method !== undefined && entry.method !== request.method) continue;
    const match =
      typeof entry.path === 'string'
        ? request.route === entry.path
          ? [request.route]
          : null
        : typeof entry.path === 'function'
          ? entry.path(request.route)
            ? [request.route]
            : null
          : request.route.match(entry.path);
    if (!match || (entry.where && !entry.where(match))) continue;
    if ((await entry.handle(request, match)) === true) return true;
  }
  return false;
}

// Public pairing and authenticated routes use exactly the same bounded body and response handling.
export async function readJson(request: http.IncomingMessage) {
  if (!request.headers['content-type']?.startsWith('application/json'))
    throw new AppError(415, 'Use application/json');
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > APP_LIMITS.requestBytes) throw new AppError(413, 'Request exceeds 64 KiB');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new AppError(400, 'Invalid JSON');
  }
}
export function send(response: http.ServerResponse, status: number, data: unknown): true {
  const body = JSON.stringify(data);
  if (Buffer.byteLength(body, 'utf8') > APP_LIMITS.responseBytes)
    throw new AppError(500, 'Response exceeds the supported download limit');
  response
    .writeHead(status, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Furby-Protocol': String(APP_PROTOCOL),
    })
    .end(body);
  return true;
}
