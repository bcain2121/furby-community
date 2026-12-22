import type http from 'node:http';
import { z } from 'zod';
import type { AppStore } from './store.js';
import type { CompanionBrowser } from './browser.js';
import type { BrowserStorage } from './browser-storage.js';
import { LiveViewerRoutes } from './browser-live.js';
import { AppError } from './errors.js';
import {
  browserStartSchema,
  browserControlSchema,
  browserSessionSchema,
  browserRequestSchema,
} from './browser-contracts.js';
import {
  browserStorageReviewRequest,
  browserStorageClearRequest,
} from './browser-storage-contracts.js';
import { parseRouteInput, readRouteInput } from './route-validation.js';

type Send = (response: http.ServerResponse, status: number, data: unknown) => void;

/** Browser effects retain their device, session, shutdown and review checks in the owning services. */
export class BrowserRoutes {
  private readonly live = new LiveViewerRoutes();

  close() {
    this.live.close();
  }

  constructor(
    private readonly store: AppStore,
    private readonly browser: CompanionBrowser,
    private readonly storage: BrowserStorage,
  ) {}

  async handle(
    request: http.IncomingMessage,
    response: http.ServerResponse,
    url: URL,
    token: string,
    deviceId: string,
    read: () => Promise<unknown>,
    send: Send,
  ): Promise<boolean> {
    const route = url.pathname,
      method = request.method;
    if (!route.startsWith('/v1/browser')) return false;
    const authenticated = () => {
      if (this.store.authenticate(token).id !== deviceId)
        throw new AppError(401, 'Device changed');
    };
    if (route === '/v1/browser/handoffs' || route.startsWith('/v1/browser/handoffs/')) {
      const handoffs = this.store.browserHandoffs;
      if (!handoffs?.exposed) throw new AppError(404, 'Browser handoffs are unavailable');
      authenticated();
      if (route === '/v1/browser/handoffs' && method === 'GET') {
        const chat = parseRouteInput(z.uuid(), url.searchParams.get('chatId'));
        send(response, 200, { handoffs: handoffs.list(chat, deviceId) });
        return true;
      }
      const match = route.match(
        /^\/v1\/browser\/handoffs\/([a-f0-9-]{36})\/(take|park|resume|input|check|frame|live)$/u,
      );
      if (!match) throw new AppError(404, 'Browser handoff endpoint not found');
      const id = parseRouteInput(z.uuid(), match[1]);
      const op = match[2];
      if (op === 'live') {
        if (!handoffs.liveTrial) throw new AppError(404, 'Live viewer unavailable');
        if (method === 'GET') {
          const chat = parseRouteInput(z.uuid(), url.searchParams.get('chatId'));
          const viewer = parseRouteInput(z.uuid(), request.headers['x-furby-browser-viewer']);
          if (request.headers['transfer-encoding'] || Number(request.headers['content-length'] ?? 0) !== 0)
            throw new AppError(400, 'Live viewer requests have no body');
          await this.live.open(handoffs, response, chat, id, deviceId, viewer, authenticated);
        } else if (method === 'POST') {
          await this.live.receive(id, deviceId, authenticated, read, response);
          send(response, 200, { accepted: true });
        } else throw new AppError(404, 'Live viewer unavailable');
        return true;
      }
      if (op === 'frame' && method === 'GET') {
        const chat = parseRouteInput(z.uuid(), url.searchParams.get('chatId'));
        const viewer = parseRouteInput(z.uuid(), request.headers['x-furby-browser-viewer']);
        const legacy = handoffs.liveTrial ? this.live.legacy(id, viewer, authenticated) : authenticated;
        const frame = await handoffs.frame(chat, id, deviceId, viewer, legacy);
        legacy();
        response
          .writeHead(200, {
            'Content-Type': 'image/jpeg',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'X-Furby-Browser-Frame': frame.frameId,
            'X-Furby-Browser-Origin': frame.origin,
          })
          .end(frame.bytes);
        return true;
      }
      if (method !== 'POST') throw new AppError(404, 'Browser handoff endpoint not found');
      const body = z
        .object({
          chatId: z.uuid(),
          viewerId: z.uuid().optional(),
          frameId: z.uuid().optional(),
          origin: z.string().min(8).max(255).optional(),
          action: z.unknown().optional(),
        })
        .strict();
      const input = await readRouteInput(body, read, authenticated);
      if (
        (op === 'take' || op === 'resume') &&
        !input.viewerId &&
        !input.frameId &&
        input.origin === undefined &&
        input.action === undefined
      ) {
        const result =
          op === 'take'
            ? await handoffs.claim(input.chatId, id, deviceId, authenticated)
            : await handoffs.resume(input.chatId, id, deviceId, authenticated);
        send(response, 200, result);
      } else if (
        op === 'park' &&
        input.viewerId &&
        !input.frameId &&
        input.origin === undefined &&
        input.action === undefined
      ) {
        send(response, 200, await handoffs.park(input.chatId, id, deviceId, input.viewerId, authenticated));
      } else if (
        op === 'input' &&
        input.viewerId &&
        input.frameId &&
        input.origin !== undefined &&
        input.action !== undefined
      ) {
        const dispatch = () => handoffs.input(
          input.chatId,
          id,
          deviceId,
          input.viewerId!,
          input.action,
          handoffs.liveTrial ? this.live.legacy(id, input.viewerId!, authenticated) : authenticated,
          input.frameId!,
          input.origin!,
        );
        if (handoffs.liveTrial) await this.live.input(id, dispatch);
        else await dispatch();
        send(response, 200, { accepted: true });
      } else if (
        op === 'check' &&
        input.viewerId &&
        input.frameId &&
        input.origin !== undefined &&
        input.action === undefined
      ) {
        const checked = await handoffs.check(
          input.chatId,
          id,
          deviceId,
          input.viewerId,
          authenticated,
          input.frameId,
          input.origin,
        );
        authenticated();
        send(response, 200, { valid: checked.valid });
      } else throw new AppError(400, 'Invalid browser handoff request');
      return true;
    }
    const authorize = () => {
      authenticated();
      this.browser.assertLegacyRoutes();
      this.browser.assertOwnerDevice(deviceId);
    };
    authorize();
    if (route === '/v1/browser/storage' && method === 'GET') {
      const value = await this.storage.info();
      authorize();
      send(response, 200, value);
      return true;
    }
    if (route === '/v1/browser/storage/reviews' && method === 'POST') {
      const input = await readRouteInput(browserStorageReviewRequest, read, authorize);
      authorize();
      send(response, 200, this.storage.review(deviceId, input));
      return true;
    }
    if (route === '/v1/browser/storage/clear' && method === 'POST') {
      const input = await readRouteInput(browserStorageClearRequest, read, authorize);
      const result = await this.storage.clear(deviceId, input, authorize);
      authorize();
      send(response, 200, result);
      return true;
    }
    const receipt = route.match(/^\/v1\/browser\/storage\/by-request\/([a-f0-9-]{36})$/u);
    if (receipt && method === 'GET') {
      const key = parseRouteInput(z.uuid(), receipt[1]);
      authorize();
      send(response, 200, this.storage.get(key, deviceId));
      return true;
    }
    if (route === '/v1/browser' && method === 'GET') {
      send(response, 200, this.browser.status());
      return true;
    }
    if (route === '/v1/browser/start' && method === 'POST') {
      const input = await readRouteInput(browserStartSchema, read, authorize);
      const value = await (input.waitForReady === false
        ? this.browser.beginStart('owner', authorize, deviceId)
        : this.browser.start('owner', authorize, deviceId));
      authorize();
      send(response, 200, value);
      return true;
    }
    if (route === '/v1/browser/control' && method === 'POST') {
      const input = await readRouteInput(browserControlSchema, read, authorize);
      const status = await this.browser.control(input.sessionId, input.mode, authorize, deviceId);
      authorize();
      send(response, 200, status);
      return true;
    }
    if (route === '/v1/browser/close' && method === 'POST') {
      const input = await readRouteInput(browserSessionSchema, read, authorize);
      authorize();
      send(response, 200, this.browser.closeOwnedSession(input.sessionId, authorize, deviceId));
      return true;
    }
    if (route === '/v1/browser/action' && method === 'POST') {
      const input = await readRouteInput(browserRequestSchema, read, authorize);
      const page = await this.browser.action(input.sessionId, 'owner', input.action, authorize);
      authorize();
      send(response, 200, { ...this.browser.status(), page });
      return true;
    }
    if (route === '/v1/browser/frame' && method === 'GET') {
      const { sessionId } = parseRouteInput(z.object({ sessionId: z.uuid() }), {
        sessionId: url.searchParams.get('sessionId'),
      });
      const page = await this.browser.action(sessionId, 'owner', { operation: 'frame' }, authorize);
      authorize();
      const bytes = Buffer.from(page.jpeg!, 'base64');
      response
        .writeHead(200, {
          'Content-Type': 'image/jpeg',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        })
        .end(bytes);
      return true;
    }
    return false;
  }
}
