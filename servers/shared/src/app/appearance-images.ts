import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { assertStillImage } from './image-policy.js';
import { AppError, AppStore, uuid, now } from './store.js';
import { APP_LIMITS, appearanceCropSchema } from './contracts.js';
import type { z } from 'zod';

export type AppearanceCrop = z.infer<typeof appearanceCropSchema>;
type ImageRow = {
  id: string;
  agent_id: string;
  payload_hash: string;
  width: number;
  height: number;
  crop_json: string;
};

/** Immutable protected assets; appearance changes only on the identity's revision-checked apply. */
export class AppearanceImages {
  private readonly directory: string;
  private readonly inFlight = new Map<
    string,
    { hash: string; promise: Promise<ReturnType<AppearanceImages['describe']>> }
  >();
  constructor(private readonly store: AppStore) {
    this.directory = path.join(store.root, '.data', 'appearance-images');
    if (fs.existsSync(this.directory) && fs.lstatSync(this.directory).isSymbolicLink())
      throw Error('Appearance storage must not be symlinked');
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    fs.chmodSync(this.directory, 0o700);
  }
  private describe(row: ImageRow) {
    return {
      id: row.id,
      agentId: row.agent_id,
      width: row.width,
      height: row.height,
      crop: JSON.parse(row.crop_json) as AppearanceCrop,
    };
  }
  private row(id: string) {
    const row = this.store.db.prepare('SELECT * FROM app_appearance_images WHERE id=?').get(id) as
      ImageRow | undefined;
    if (!row) throw new AppError(404, 'Image is unavailable');
    if (this.store.minionDeletions.isDeleted(row.agent_id))
      throw new AppError(410, 'This Minion image was deleted and is no longer available');
    return row;
  }
  describeImage(id: string) {
    return this.describe(this.row(id));
  }
  async upload(
    agentId: string,
    requestKey: string,
    bytes: Buffer,
    mime: string,
    crop: AppearanceCrop,
    authorize: () => void = () => {},
  ) {
    this.store.agent(agentId);
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(mime))
      throw new AppError(415, 'Choose a PNG, JPEG or WebP image');
    if (!bytes.length || bytes.length > APP_LIMITS.appearanceUploadBytes)
      throw new AppError(413, 'Image exceeds the 8 MiB upload limit');
    assertStillImage(bytes, mime);
    crop = appearanceCropSchema.parse(crop);
    const hash = crypto
      .createHash('sha256')
      .update(agentId)
      .update(JSON.stringify(crop))
      .update(bytes)
      .digest('hex');
    const existing = this.store.db
      .prepare('SELECT * FROM app_appearance_images WHERE request_key=?')
      .get(requestKey) as ImageRow | undefined;
    if (existing) {
      if (existing.payload_hash !== hash)
        throw new AppError(409, 'Image request key was used with different content');
      return this.describe(existing);
    }
    const pending = this.inFlight.get(requestKey);
    if (pending) {
      if (pending.hash !== hash)
        throw new AppError(409, 'Image request key was used with different content');
      return pending.promise;
    }
    if (this.inFlight.size >= APP_LIMITS.appearanceWorkers)
      throw new AppError(429, 'Image processing is busy. Try again shortly.');
    const promise = this.process(agentId, requestKey, bytes, crop, hash, authorize).finally(() =>
      this.inFlight.delete(requestKey),
    );
    this.inFlight.set(requestKey, { hash, promise });
    return promise;
  }
  private async process(
    agentId: string,
    requestKey: string,
    bytes: Buffer,
    crop: AppearanceCrop,
    hash: string,
    authorize: () => void,
  ) {
    let original: Buffer;
    let avatar: Buffer;
    let width: number;
    let height: number;
    try {
      const options = { limitInputPixels: APP_LIMITS.appearancePixels, failOn: 'warning' as const };
      const metadata = await sharp(bytes, options).metadata();
      if (!['png', 'jpeg', 'webp'].includes(metadata.format ?? '') || (metadata.pages ?? 1) !== 1)
        throw Error('Unsupported image');
      const normalized = await sharp(bytes, options)
        .rotate()
        .resize({ width: 2048, height: 2048, fit: 'inside', withoutEnlargement: true })
        .png()
        .timeout({ seconds: 10 })
        .toBuffer({ resolveWithObject: true });
      original = normalized.data;
      width = normalized.info.width;
      height = normalized.info.height;
      const side = Math.max(1, Math.round(Math.min(width, height) / crop.zoom));
      avatar = await sharp(original, options)
        .extract({
          left: Math.round((width - side) * crop.horizontal),
          top: Math.round((height - side) * crop.vertical),
          width: side,
          height: side,
        })
        .resize(512, 512)
        .png()
        .timeout({ seconds: 10 })
        .toBuffer();
    } catch {
      throw new AppError(
        400,
        'This image could not be decoded safely. Choose a still image up to 16 million pixels.',
      );
    }
    const id = uuid();
    const originalPath = this.filename(id, 'original');
    const avatarPath = this.filename(id, 'avatar');
    try {
      authorize();
      await fs.promises.writeFile(originalPath, original, { flag: 'wx', mode: 0o600 });
      await fs.promises.writeFile(avatarPath, avatar, { flag: 'wx', mode: 0o600 });
      const row = this.store.db.transaction(() => {
        authorize();
        const usage = this.store.db
          .prepare(
            'SELECT count(*) AS n,COALESCE(sum(bytes),0) AS bytes FROM app_appearance_images',
          )
          .get() as { n: number; bytes: number };
        if (
          usage.n >= APP_LIMITS.appearanceImages ||
          usage.bytes + original.length + avatar.length > APP_LIMITS.appearanceStoredBytes
        )
          throw new AppError(409, 'Appearance storage is full. Existing looks are preserved.');
        this.store.db
          .prepare('INSERT INTO app_appearance_images VALUES(?,?,?,?,?,?,?,?,?)')
          .run(
            id,
            agentId,
            requestKey,
            hash,
            width,
            height,
            JSON.stringify(crop),
            original.length + avatar.length,
            now(),
          );
        return this.row(id);
      })();
      return this.describe(row);
    } catch (error) {
      await Promise.allSettled([fs.promises.unlink(originalPath), fs.promises.unlink(avatarPath)]);
      throw error;
    }
  }
  private filename(id: string, variant: 'original' | 'avatar') {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new AppError(404, 'Image is unavailable');
    if (fs.lstatSync(this.directory).isSymbolicLink())
      throw new AppError(409, 'Appearance storage is unavailable');
    return path.join(this.directory, `${id}-${variant}.png`);
  }
  async read(id: string, variant: 'original' | 'avatar') {
    this.row(id);
    const filename = this.filename(id, variant);
    let handle: fs.promises.FileHandle | undefined;
    try {
      handle = await fs.promises.open(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > APP_LIMITS.responseBytes) throw Error();
      return await handle.readFile();
    } catch {
      throw new AppError(404, 'Image is unavailable');
    } finally {
      await handle?.close();
    }
  }
}
