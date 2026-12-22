import type http from 'node:http';
import type { AppStore } from './store.js';
import { AppError } from './errors.js';
import { VOICE_LIMITS, voiceUploadSchema, voiceActionSchema } from './voice-contracts.js';
import type { VoiceWorker } from './voice.js';
import { z } from 'zod';

export class VoiceRoutes {
  private readonly uploads = new Set<http.IncomingMessage>();
  private closing = false;
  constructor(
    private readonly store: AppStore,
    private readonly worker: VoiceWorker,
  ) {}
  async handle(
    request: http.IncomingMessage,
    response: http.ServerResponse,
    url: URL,
    token: string,
    send: (r: http.ServerResponse, status: number, data: unknown) => void,
  ) {
    const authorize = () => {
      if (this.closing) throw new AppError(503, 'Voice transfers are stopping');
      this.store.authenticate(token);
    };
    const discard = url.pathname.match(/^\/v1\/threads\/([a-f0-9-]{36})\/voice\/cancel-upload$/u);
    if (discard && request.method === 'POST') {
      let size = 0;
      const blocks: Buffer[] = [];
      for await (const chunk of request) {
        size += chunk.length;
        if (size > 1024) throw new AppError(413, 'Voice control is too large');
        blocks.push(chunk);
      }
      let fields: ReturnType<typeof voiceUploadSchema.parse>;
      try {
        fields = voiceUploadSchema.parse(JSON.parse(Buffer.concat(blocks).toString('utf8')));
      } catch {
        throw new AppError(400, 'Use the original recording upload key');
      }
      authorize();
      const result = this.store.voice.cancelUpload(discard[1], fields.requestKey);
      if (result.jobId) this.worker.cancel(result.jobId);
      send(response, 200, result);
      return true;
    }
    const upload = url.pathname.match(/^\/v1\/threads\/([a-f0-9-]{36})\/voice$/u);
    if (upload && request.method === 'GET') {
      const input = z
        .object({ before: z.uuid().optional() })
        .strict()
        .parse(Object.fromEntries(url.searchParams));
      send(response, 200, this.store.voice.messages.page(upload[1], input.before));
      return true;
    }
    if (upload && request.method === 'POST') {
      if (request.headers['content-type'] !== 'audio/wav')
        throw new AppError(415, 'Use a PCM WAV recording');
      if (Number(request.headers['content-length'] ?? 0) > VOICE_LIMITS.uploadBytes)
        throw new AppError(413, 'Recording exceeds 20 MiB');
      if (this.uploads.size >= 2) throw new AppError(429, 'Recording uploads are busy');
      let fields: ReturnType<typeof voiceUploadSchema.parse>;
      try {
        const header = request.headers['x-furby-voice'];
        if (typeof header !== 'string' || header.length > 512) throw Error();
        fields = voiceUploadSchema.parse(
          JSON.parse(Buffer.from(header, 'base64url').toString('utf8')),
        );
      } catch {
        throw new AppError(400, 'Use a valid bounded X-Furby-Voice header');
      }
      if (!this.worker.engine.status().ready && !this.store.voice.hasRequestKey(fields.requestKey))
        throw new AppError(503, 'Configure local speech transcription on this server first');
      this.uploads.add(request);
      try {
        let size = 0;
        const chunks: Buffer[] = [];
        for await (const chunk of request) {
          size += chunk.length;
          if (size > VOICE_LIMITS.uploadBytes) throw new AppError(413, 'Recording exceeds 20 MiB');
          chunks.push(chunk);
        }
        authorize();
        const device = this.store.authenticate(token);
        const accepted = await this.store.voice.accept(
          upload[1],
          fields,
          Buffer.concat(chunks),
          authorize,
          device.id,
        );
        authorize();
        this.worker.tick();
        send(response, accepted.created ? 202 : 200, accepted);
      } finally {
        this.uploads.delete(request);
      }
      return true;
    }
    const audio = url.pathname.match(/^\/v1\/voice\/([a-f0-9-]{36})\/audio$/u);
    if (audio && request.method === 'GET') {
      const bytes = await this.store.voice.messages.audio(audio[1], authorize);
      authorize();
      response.writeHead(200, {
        'Content-Type': 'audio/wav',
        'Content-Length': bytes.length,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      response.end(bytes);
      return true;
    }
    const job = url.pathname.match(/^\/v1\/voice\/([a-f0-9-]{36})(?:\/(retry|cancel))?$/u);
    if (!job) return false;
    if (request.method === 'GET' && !job[2]) {
      send(response, 200, this.store.voice.get(job[1]));
      return true;
    }
    if (request.method === 'POST' && job[2]) {
      let size = 0;
      const blocks: Buffer[] = [];
      for await (const chunk of request) {
        size += chunk.length;
        if (size > 1024) throw new AppError(413, 'Voice control is too large');
        blocks.push(chunk);
      }
      let fields: ReturnType<typeof voiceActionSchema.parse>;
      try {
        fields = voiceActionSchema.parse(JSON.parse(Buffer.concat(blocks).toString('utf8')));
      } catch {
        throw new AppError(400, 'Review the current recording revision');
      }
      authorize();
      const result =
        job[2] === 'retry'
          ? this.store.voice.retry(job[1], fields.revision)
          : this.store.voice.cancel(job[1], fields.revision);
      if (job[2] === 'cancel') this.worker.cancel(job[1]);
      else this.worker.tick();
      send(response, 200, result);
      return true;
    }
    return false;
  }
  close() {
    this.closing = true;
    for (const r of this.uploads) r.destroy();
    this.uploads.clear();
  }
}
