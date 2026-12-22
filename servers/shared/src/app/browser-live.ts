import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import type { BrowserHandoffs } from './browser-handoffs.js';
import { browserActionSchema } from './browser-contracts.js';
import { AppError } from './errors.js';
import { readRouteInput } from './route-validation.js';

// Development protocol: exactly one outstanding offer. Credit may either advance
// the display or carry one owner gesture. Neither is authority to retry an effect.
const credit = z
  .object({
    chatId: z.uuid(),
    viewerId: z.uuid(),
    streamId: z.uuid(),
    sequence: z.number().int().positive().max(0x7fffffff),
    frameId: z.uuid(),
    origin: z.string().min(9).max(255),
    viewportDelta: z
      .number()
      .int()
      .min(-800)
      .max(800)
      .refine((n) => n !== 0)
      .optional(),
    action: browserActionSchema
      .refine((a) => a.operation === 'click' && a.x < 1200 && a.y < 800)
      .optional(),
  })
  .strict()
  .refine(
    (m) =>
      m.viewportDelta === undefined ||
      (!m.action && /^https:\/\/127[.]0[.]0[.]1:[1-9][0-9]{0,4}$/u.test(m.origin)),
  );

type Credit = z.infer<typeof credit>;
type Auth = () => void;
const stale = () => new AppError(409, 'The live browser picture is no longer current');
const MIME = 'application/vnd.furby.browser-live-v1';
const MAX_STALL = 5000;
const MAX_AGE = 1500;

/** Big endian: seq u32, JPEG length u32, ASCII origin length u16, UUID, origin, JPEG. */
export function livePacket(
  sequence: number,
  frame: { bytes: Buffer; origin: string; frameId: string },
) {
  if (
    !Number.isSafeInteger(sequence) ||
    sequence < 1 ||
    sequence > 0x7fffffff ||
    frame.bytes.length < 1 ||
    frame.bytes.length > 524288 ||
    !z.uuid().safeParse(frame.frameId).success ||
    frame.frameId !== frame.frameId.toLowerCase() ||
    frame.origin.length > 255 ||
    !/^https:\/\/[!-~]+$/u.test(frame.origin)
  )
    throw stale();
  const head = Buffer.alloc(46);
  head.writeUInt32BE(sequence);
  head.writeUInt32BE(frame.bytes.length, 4);
  head.writeUInt16BE(frame.origin.length, 8);
  head.write(frame.frameId, 10, 'ascii');
  return Buffer.concat([head, Buffer.from(frame.origin, 'ascii'), frame.bytes]);
}

class LiveViewer {
  private readonly key = randomUUID();
  private sequence = 0;
  private issued = 0;
  private deadline = 0;
  private ready?: { frameId: string; origin: string };
  private closed = false;
  private timer?: NodeJS.Timeout;
  private pacing?: NodeJS.Timeout;

  constructor(
    private readonly handoffs: BrowserHandoffs,
    private readonly out: ServerResponse,
    private readonly chat: string,
    private readonly id: string,
    private readonly device: string,
    readonly viewer: string,
    private readonly authenticate: Auth,
    private readonly remove: Auth,
  ) {}

  private check = () => {
    if (
      this.closed ||
      this.out.destroyed ||
      this.out.writableEnded ||
      performance.now() >= this.deadline
    )
      throw stale();
    this.authenticate();
    this.handoffs.assertLiveViewer(this.chat, this.id, this.device, this.viewer);
  };

  close = () => {
    if (this.closed) return;
    this.closed = true;
    this.ready = undefined;
    clearInterval(this.timer);
    clearTimeout(this.pacing);
    this.remove();
    this.handoffs.resetLivePictures(this.id, this.viewer);
    if (!this.out.destroyed) this.out.destroy();
  };

  async start() {
    this.deadline = performance.now() + MAX_STALL;
    this.out.once('close', this.close);
    this.out.once('error', this.close);
    this.handoffs.resetLivePictures(this.id, this.viewer);
    this.timer = setInterval(() => {
      try {
        this.check();
      } catch {
        this.close();
      }
    }, 250).unref();
    try {
      await this.capture();
    } catch (error) {
      this.close();
      throw error;
    }
  }

  private async capture() {
    this.check();
    this.issued = performance.now();
    const frame = await this.handoffs.frame(
      this.chat,
      this.id,
      this.device,
      this.viewer,
      this.check,
    );
    this.check();
    if (performance.now() - this.issued >= MAX_AGE) throw stale();
    const bytes = livePacket(++this.sequence, frame);
    this.deadline = performance.now() + MAX_STALL;
    if (!this.out.headersSent)
      this.out.writeHead(200, {
        'Content-Type': MIME,
        'X-Furby-Protocol': '1',
        'X-Furby-Live': this.key,
        'Cache-Control': 'private, no-store, no-transform',
        'X-Accel-Buffering': 'no',
        'X-Content-Type-Options': 'nosniff',
      });
    // Do not request the next capture until this write completes AND the viewer
    // returns the offer. Nothing queues behind a slow reader.
    this.out.write(bytes, (error) => {
      if (error || this.closed) {
        this.close();
        return;
      }
      this.ready = { frameId: frame.frameId, origin: frame.origin };
    });
  }

  async receive(device: string, msg: Credit, authorize: Auth, response: ServerResponse) {
    if (
      device !== this.device ||
      msg.chatId !== this.chat ||
      msg.viewerId !== this.viewer ||
      msg.streamId !== this.key ||
      msg.sequence !== this.sequence ||
      !this.ready ||
      msg.frameId !== this.ready.frameId ||
      msg.origin !== this.ready.origin
    )
      throw stale();
    this.ready = undefined; // spend synchronously, before any possible await
    const check = () => {
      if (response.destroyed) throw stale();
      authorize();
      this.check();
    };
    try {
      check();
      if (performance.now() - this.issued >= MAX_AGE) throw stale();
      const viewport = msg.viewportDelta !== undefined;
      if (msg.action || viewport) {
        // Never extend an ageing gesture while waiting in the worker queue.
        this.deadline = this.issued + MAX_AGE;
        await this.handoffs.input(
          this.chat,
          this.id,
          this.device,
          this.viewer,
          msg.action ?? { operation: 'scroll', delta: msg.viewportDelta },
          check,
          msg.frameId,
          msg.origin,
          viewport,
        );
        check();
      }
      this.deadline = performance.now() + MAX_STALL;
      const wait = msg.action || viewport ? 0 : Math.max(0, 67 - (performance.now() - this.issued));
      this.pacing = setTimeout(() => {
        void this.capture().catch(this.close);
      }, wait).unref();
    } catch (error) {
      this.close();
      throw error;
    }
  }
}

export class LiveViewerRoutes {
  private readonly viewers = new Map<string, LiveViewer>();
  private stopped = false;
  private readonly dispatching = new Set<string>();

  async input(id: string, dispatch: () => Promise<unknown>) {
    if (this.stopped || this.dispatching.has(id)) throw stale();
    this.dispatching.add(id);
    try {
      await dispatch();
    } finally {
      this.dispatching.delete(id);
    }
  }

  close() {
    this.stopped = true;
    for (const viewer of this.viewers.values()) viewer.close();
  }

  legacy(id: string, viewer: string, authenticate: Auth): Auth {
    const check = () => {
      authenticate();
      if (this.viewers.get(id)?.viewer === viewer) throw stale();
    };
    check();
    return check;
  }

  async open(
    handoffs: BrowserHandoffs,
    response: ServerResponse,
    chat: string,
    id: string,
    device: string,
    viewer: string,
    authenticate: Auth,
  ) {
    authenticate();
    handoffs.assertLiveViewer(chat, id, device, viewer);
    if (this.stopped || this.dispatching.has(id) || response.destroyed) throw stale();
    const old = this.viewers.get(id);
    if (old?.viewer === viewer) throw stale();
    old?.close(); // only after the replacement lease was verified
    if (this.viewers.size >= 2) throw new AppError(429, 'Live browser busy');
    const current = new LiveViewer(
      handoffs,
      response,
      chat,
      id,
      device,
      viewer,
      authenticate,
      () => {
        if (this.viewers.get(id) === current) this.viewers.delete(id);
      },
    );
    this.viewers.set(id, current);
    await current.start();
  }

  async receive(
    id: string,
    device: string,
    authorize: Auth,
    read: () => Promise<unknown>,
    response: ServerResponse,
  ) {
    const msg = await readRouteInput(credit, read, authorize);
    const current = this.viewers.get(id);
    if (!current) throw stale();
    const run = () => current.receive(device, msg, authorize, response);
    if (msg.action || msg.viewportDelta !== undefined) await this.input(id, run);
    else await run();
  }
}
