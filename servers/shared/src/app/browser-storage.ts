import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { z } from 'zod';
import type { AppStore } from './store.js';
import type { CompanionBrowser } from './browser.js';
import { AppError } from './errors.js';
import {
  browserStorageInfo,
  browserStorageReview,
  browserStorageReceipt,
  browserStorageReviewRequest,
  browserStorageClearRequest,
  type browserStorageUsage,
} from './browser-storage-contracts.js';
import { syncDirectory } from '../operations/app-snapshot-files.js';
import { config } from '../config/env.js';
import { browserRuntimePaths, browserWorkerEnvironment } from '../platform/browser-runtime.js';

const execute = promisify(execFile),
  hash = (value: unknown) =>
    crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const cacheNames = ['cache2', 'startupCache', 'shader-cache', 'thumbnails'];
type Usage = z.infer<typeof browserStorageUsage>;
function linked(value: string) {
  try {
    return fs.lstatSync(value).isSymbolicLink();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
function usage(directory: string): Usage {
  const value = { files: 0, bytes: 0, allocatedBytes: 0, present: fs.existsSync(directory) },
    pending = [directory];
  let count = 0;
  while (pending.length) {
    const file = pending.pop()!;
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    if (++count > 200_000)
      throw new AppError(413, 'Browser storage inventory is too large. Inspect it on the server.');
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory())
      for (const name of fs.readdirSync(file)) pending.push(path.join(file, name));
    else if (stat.isFile()) {
      value.files++;
      value.bytes += stat.size;
      value.allocatedBytes += stat.blocks * 512;
    }
  }
  return value;
}
function total(values: Usage[]): Usage {
  return values.reduce(
    (sum, value) => ({
      files: sum.files + value.files,
      bytes: sum.bytes + value.bytes,
      allocatedBytes: sum.allocatedBytes + value.allocatedBytes,
      present: sum.present || value.present,
    }),
    { files: 0, bytes: 0, allocatedBytes: 0, present: false },
  );
}

/** Browser-only owner controls; installed dependencies, keys and other workspaces are never deletion targets. */
export class BrowserStorage {
  private readonly root: string;
  private engineDirectory?: Promise<string | null>;
  constructor(
    private readonly store: AppStore,
    private readonly browser: CompanionBrowser,
    private readonly findEngine?: () => Promise<string | null>,
  ) {
    this.root = fs.realpathSync(store.root);
    store.db
      .exec(`CREATE TABLE IF NOT EXISTS app_browser_storage_reviews(id TEXT PRIMARY KEY,request_key TEXT UNIQUE NOT NULL,device_id TEXT NOT NULL REFERENCES app_devices(id),payload_hash TEXT NOT NULL,data_json TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'open');
      CREATE TABLE IF NOT EXISTS app_browser_storage_commands(id TEXT PRIMARY KEY,request_key TEXT UNIQUE NOT NULL,device_id TEXT NOT NULL REFERENCES app_devices(id),review_id TEXT UNIQUE NOT NULL REFERENCES app_browser_storage_reviews(id),payload_hash TEXT NOT NULL,data_json TEXT NOT NULL);`);
    const rows = store.db
      .prepare('SELECT id,data_json FROM app_browser_storage_commands')
      .all() as { id: string; data_json: string }[];
    for (const row of rows) {
      const receipt = browserStorageReceipt.parse(JSON.parse(row.data_json));
      if (receipt.status === 'clearing')
        this.save({
          ...receipt,
          status: 'interrupted',
          reason: 'server-restarted',
          updatedAt: new Date().toISOString(),
        });
    }
  }
  private paths(kind: 'cache' | 'profile') {
    const data = path.join(this.root, '.data'),
      profile = path.join(data, 'browser-profile');
    if (linked(data) || linked(profile))
      throw new AppError(409, 'Browser storage paths changed. Inspect them on the server.');
    return kind === 'profile'
      ? [profile, path.join(data, 'browser-cache')]
      : [path.join(data, 'browser-cache'), ...cacheNames.map((name) => path.join(profile, name))];
  }
  private async engine() {
    this.engineDirectory ??= this.findEngine
      ? this.findEngine()
      : (async () => {
          const python = browserRuntimePaths(this.root, config.browserHome).python;
          if (!fs.existsSync(python)) return null;
          try {
            const result = await execute(
              python,
              ['-I', '-c', 'from camoufox.pkgman import INSTALL_DIR; print(INSTALL_DIR)'],
              {
                timeout: 15_000,
                maxBuffer: 4096,
                env: browserWorkerEnvironment(browserRuntimePaths(this.root, config.browserHome)),
              },
            );
            const directory = result.stdout.trim();
            return path.isAbsolute(directory) ? directory : null;
          } catch {
            return null;
          }
        })();
    return this.engineDirectory;
  }
  async info() {
    const engine = await this.engine(),
      cache = this.paths('cache'),
      profile = this.paths('profile')[0];
    // Profile size excludes the separately reported disposable cache children.
    const profileAll = usage(profile),
      inProfileCache = total(cache.slice(1).map(usage));
    const status = this.browser.status();
    return browserStorageInfo.parse({
      installationId: this.store.installationId,
      runtime: usage(browserRuntimePaths(this.root, config.browserHome).runtime),
      engine: engine ? usage(engine) : null,
      engineShared: browserRuntimePaths(this.root, config.browserHome).engineShared,
      profile: {
        ...profileAll,
        files: Math.max(0, profileAll.files - inProfileCache.files),
        bytes: Math.max(0, profileAll.bytes - inProfileCache.bytes),
        allocatedBytes: Math.max(0, profileAll.allocatedBytes - inProfileCache.allocatedBytes),
      },
      cache: total(cache.map(usage)),
      running: status.running,
      sessionId: status.sessionId,
    });
  }
  review(deviceId: string, raw: unknown) {
    const input = browserStorageReviewRequest.parse(raw),
      digest = hash(input);
    const prior = this.store.db
      .prepare(
        'SELECT device_id,payload_hash,data_json FROM app_browser_storage_reviews WHERE request_key=?',
      )
      .get(input.requestKey) as any;
    if (prior) {
      if (prior.device_id !== deviceId || prior.payload_hash !== digest)
        throw new AppError(409, 'This storage review key has different content');
      return browserStorageReview.parse(JSON.parse(prior.data_json));
    }
    if (this.browser.changingStorage)
      throw new AppError(409, 'Browser cleanup is finishing. Check storage again afterward.');
    if (
      (
        this.store.db.prepare('SELECT count(*) AS n FROM app_browser_storage_reviews').get() as {
          n: number;
        }
      ).n >= 2048
    )
      throw new AppError(429, 'Browser storage review history is full');
    const at = Date.now(),
      review = browserStorageReview.parse({
        id: crypto.randomUUID(),
        installationId: this.store.installationId,
        kind: input.kind,
        sessionId: this.browser.status().sessionId,
        bytes: total(this.paths(input.kind).map(usage)).bytes,
        createdAt: new Date(at).toISOString(),
        expiresAt: new Date(at + 300_000).toISOString(),
        removesLogins: input.kind === 'profile',
      });
    this.store.db
      .prepare("INSERT INTO app_browser_storage_reviews VALUES(?,?,?,?,?,'open')")
      .run(review.id, input.requestKey, deviceId, digest, JSON.stringify(review));
    return review;
  }
  get(requestKey: string, deviceId: string) {
    const row = this.store.db
      .prepare('SELECT device_id,data_json FROM app_browser_storage_commands WHERE request_key=?')
      .get(requestKey) as any;
    if (!row || row.device_id !== deviceId)
      throw new AppError(404, 'Browser storage receipt was not found');
    return browserStorageReceipt.parse(JSON.parse(row.data_json));
  }
  private save(receipt: z.infer<typeof browserStorageReceipt>) {
    this.store.db.transaction(() => {
      this.store.db
        .prepare('UPDATE app_browser_storage_commands SET data_json=? WHERE id=?')
        .run(JSON.stringify(browserStorageReceipt.parse(receipt)), receipt.id);
      if (receipt.status !== 'clearing')
        this.store.event('browser.storage.updated', {
          id: receipt.id,
          kind: receipt.kind,
          status: receipt.status,
        });
    })();
  }
  async clear(deviceId: string, raw: unknown, authorize: () => void) {
    const input = browserStorageClearRequest.parse(raw),
      digest = hash(input);
    authorize();
    const prior = this.store.db
      .prepare(
        'SELECT device_id,payload_hash FROM app_browser_storage_commands WHERE request_key=?',
      )
      .get(input.requestKey) as any;
    if (prior) {
      if (prior.device_id !== deviceId || prior.payload_hash !== digest)
        throw new AppError(409, 'This storage request key has different content');
      return this.get(input.requestKey, deviceId);
    }
    const row = this.store.db
      .prepare('SELECT device_id,data_json,status FROM app_browser_storage_reviews WHERE id=?')
      .get(input.reviewId) as any;
    if (!row || row.device_id !== deviceId)
      throw new AppError(404, 'Browser storage review was not found');
    const review = browserStorageReview.parse(JSON.parse(row.data_json));
    if (
      row.status !== 'open' ||
      Date.parse(review.expiresAt) <= Date.now() ||
      review.sessionId !== this.browser.status().sessionId
    ) {
      this.store.db
        .prepare("UPDATE app_browser_storage_reviews SET status='closed' WHERE id=?")
        .run(review.id);
      throw new AppError(
        409,
        'Browser session or review changed. No cleanup was accepted; review storage again.',
        'browser_storage_review_stale',
      );
    }
    if (
      this.store.db
        .prepare('SELECT 1 FROM app_browser_storage_commands WHERE review_id=?')
        .get(review.id)
    )
      throw new AppError(409, 'This review already has a saved result');
    const at = new Date().toISOString();
    const receipt = browserStorageReceipt.parse({
      id: crypto.randomUUID(),
      installationId: this.store.installationId,
      requestKey: input.requestKey,
      reviewId: review.id,
      kind: review.kind,
      status: 'clearing',
      reason: null,
      files: 0,
      bytes: 0,
      createdAt: at,
      updatedAt: at,
    });
    this.store.db
      .prepare('INSERT INTO app_browser_storage_commands VALUES(?,?,?,?,?,?)')
      .run(receipt.id, input.requestKey, deviceId, review.id, digest, JSON.stringify(receipt));
    try {
      await this.browser.changeStorage(authorize, () => {
        for (const target of this.paths(review.kind)) {
          authorize();
          if (!fs.existsSync(target)) continue;
          const stat = fs.lstatSync(target);
          if (
            !stat.isDirectory() ||
            stat.isSymbolicLink() ||
            (typeof process.getuid === 'function' && stat.uid !== process.getuid())
          )
            throw Error('Browser directory custody changed');
          const before = usage(target);
          fs.rmSync(target, { recursive: true });
          syncDirectory(path.dirname(target));
          receipt.files += before.files;
          receipt.bytes += before.bytes;
          this.save(receipt);
        }
      });
      receipt.status = 'completed';
    } catch (error) {
      receipt.status = 'failed';
      receipt.reason =
        error instanceof AppError && error.status === 401
          ? 'device-revoked'
          : error instanceof AppError && error.code === 'browser_shutdown_unconfirmed'
            ? 'shutdown-unconfirmed'
            : 'storage-unavailable';
    }
    receipt.updatedAt = new Date().toISOString();
    this.save(receipt);
    authorize();
    return receipt;
  }
}
