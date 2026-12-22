import type http from 'node:http';
import { z } from 'zod';
import type { AppStore } from './store.js';
import { AppError } from './errors.js';
import { ARTIFACT_LIMITS, artifactUploadSchema } from './artifact-contracts.js';

type Send = (response: http.ServerResponse, status: number, data: unknown) => void;
/** Called after owner-device authentication; worker/model callers never use this owner union route. */
export class ArtifactRoutes {
  private incoming = 0;
  private closing = false;
  private readonly uploads = new Set<http.IncomingMessage>();
  private readonly downloads = new Map<http.ServerResponse, string>();
  constructor(private readonly store: AppStore) {}
  async handle(
    request: http.IncomingMessage,
    response: http.ServerResponse,
    url: URL,
    token: string,
    send: Send,
  ) {
    const route = url.pathname;
    const method = request.method;
    const library = this.store.artifacts;
    const authorize = () => {
      if (this.closing) throw new AppError(503, 'File transfers are stopping');
      this.store.authenticate(token);
    };
    if (method === 'GET' && route === '/v1/artifacts') {
      send(
        response,
        200,
        library.page(
          Object.fromEntries(
            ['agentId', 'category', 'query', 'before']
              .filter((name) => url.searchParams.has(name))
              .map((name) => [name, url.searchParams.get(name)!]),
          ),
        ),
      );
      return true;
    }
    const artifact = route.match(/^\/v1\/artifacts\/([a-f0-9-]{36})(?:\/(versions))?$/u);
    if (artifact && method === 'GET') {
      send(
        response,
        200,
        artifact[2] ? { versions: library.versions(artifact[1]) } : library.artifact(artifact[1]),
      );
      return true;
    }
    const version = route.match(
      /^\/v1\/artifact-versions\/([a-f0-9-]{36})(?:\/(content|thumbnail|text))?$/u,
    );
    if (version && method === 'GET') {
      const id = version[1];
      const info = library.version(id);
      if (!version[2]) send(response, 200, info);
      else if (version[2] === 'text') {
        const page = await library.text(
          id,
          z.coerce
            .number()
            .int()
            .nonnegative()
            .parse(url.searchParams.get('offset') ?? 0),
        );
        authorize();
        send(response, 200, page);
      } else {
        const device = this.store.authenticate(token);
        if (
          this.downloads.size >= ARTIFACT_LIMITS.downloadWorkers ||
          [...this.downloads.values()].filter((id) => id === device.id).length >= 2
        )
          throw new AppError(429, 'File downloads are busy. Try again shortly.');
        this.downloads.set(response, device.id);
        try {
          const bytes = await library.read(id, version[2] === 'thumbnail');
          authorize();
          const preview = version[2] === 'thumbnail';
          response.writeHead(200, {
            'Content-Type': preview ? 'image/png' : 'application/octet-stream',
            'Content-Length': bytes.length,
            'Content-Disposition': `attachment; filename="file"; filename*=UTF-8''${encodeURIComponent(info.name).replace(/['()*]/gu, (char) => '%' + char.charCodeAt(0).toString(16).toUpperCase())}`,
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': "sandbox; default-src 'none'",
          });
          const timer = setInterval(() => {
            try {
              authorize();
            } catch {
              response.destroy();
            }
          }, 200);
          const timeout = setTimeout(
            () => response.destroy(),
            ARTIFACT_LIMITS.transferSeconds * 1000,
          );
          try {
            for (let offset = 0; offset < bytes.length; offset += 64 * 1024) {
              authorize();
              if (response.destroyed) break;
              if (!response.write(bytes.subarray(offset, offset + 64 * 1024)))
                await new Promise<void>((resolve, reject) => {
                  const cleanup = () => {
                    response.off('drain', drained);
                    response.off('close', closed);
                  };
                  const drained = () => {
                    cleanup();
                    resolve();
                  };
                  const closed = () => {
                    cleanup();
                    reject(new Error('Download closed'));
                  };
                  response.once('drain', drained);
                  response.once('close', closed);
                });
            }
            if (!response.destroyed) {
              authorize();
              response.end();
            }
          } catch {
            response.destroy();
          } finally {
            clearInterval(timer);
            clearTimeout(timeout);
          }
        } finally {
          this.downloads.delete(response);
        }
      }
      return true;
    }
    const upload = route.match(/^\/v1\/threads\/([a-f0-9-]{36})\/artifacts$/u);
    if (upload && method === 'POST') {
      const thread = this.store.thread(upload[1]);
      if (this.store.agent(thread.agentId).status === 'archived')
        throw new AppError(409, 'Restore this identity before adding files');
      const header = request.headers['x-furby-artifact'];
      let fields: ReturnType<typeof artifactUploadSchema.parse>;
      try {
        if (typeof header !== 'string' || header.length > 2048) throw Error();
        fields = artifactUploadSchema.parse(
          JSON.parse(Buffer.from(header, 'base64url').toString('utf8')),
        );
      } catch {
        throw new AppError(400, 'Use a valid bounded X-Furby-Artifact metadata header');
      }
      if (Number(request.headers['content-length'] ?? 0) > ARTIFACT_LIMITS.uploadBytes)
        throw new AppError(413, 'File exceeds 16 MiB');
      if (this.incoming >= ARTIFACT_LIMITS.workers)
        throw new AppError(429, 'File uploads are busy. Try again shortly.');
      this.incoming++;
      this.uploads.add(request);
      try {
        let size = 0;
        const chunks: Buffer[] = [];
        for await (const chunk of request) {
          size += chunk.length;
          if (size > ARTIFACT_LIMITS.uploadBytes) throw new AppError(413, 'File exceeds 16 MiB');
          chunks.push(chunk);
        }
        authorize();
        const result = await library.upload(
          thread.id,
          fields,
          Buffer.concat(chunks),
          (request.headers['content-type'] ?? 'application/octet-stream')
            .split(';')[0]
            .trim()
            .toLowerCase(),
          authorize,
        );
        authorize();
        send(response, result.created ? 201 : 200, result);
      } finally {
        this.incoming--;
        this.uploads.delete(request);
      }
      return true;
    }
    return false;
  }
  close() {
    this.closing = true;
    for (const response of this.downloads.keys()) response.destroy();
    this.downloads.clear();
    for (const request of this.uploads) request.destroy();
    this.uploads.clear();
  }
}
