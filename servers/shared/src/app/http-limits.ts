import { AppError } from './errors.js';

/** Gateway transport bounds, independent of model/tool and app payload limits. */
export const APP_HTTP_LIMITS = Object.freeze({
  connections: 128,
  headerBytes: 16 * 1024,
  headers: 64,
  requestsPerSocket: 100,
  requestTimeoutMs: 15_000,
  uploadTimeoutMs: 120_000,
  headersTimeoutMs: 10_000,
  keepAliveTimeoutMs: 5_000,
  timeoutCheckMs: 1_000,
  pairingAttemptsPerWindow: 10,
  pairingWindowMs: 60_000,
  pairingAddresses: 256,
  pendingPairings: 10,
  expiredPendingPairings: 256,
  retainedDevices: 4096,
});

/** Use the actual transport peer. Forwarded headers never grant a fresh allowance. */
export class PairingAttempts {
  private readonly buckets = new Map<string, { count: number; until: number }>();
  constructor(private readonly clock = Date.now) {}
  consume(address: string) {
    const at = this.clock();
    for (const [peer, bucket] of this.buckets) if (bucket.until <= at) this.buckets.delete(peer);
    let bucket = this.buckets.get(address);
    if (!bucket) {
      if (this.buckets.size >= APP_HTTP_LIMITS.pairingAddresses)
        throw new AppError(429, 'Pairing is busy. Try again in a minute.');
      bucket = { count: 0, until: at + APP_HTTP_LIMITS.pairingWindowMs };
      this.buckets.set(address, bucket);
    }
    if (++bucket.count > APP_HTTP_LIMITS.pairingAttemptsPerWindow)
      throw new AppError(429, 'Too many pairing attempts. Try again in a minute.');
  }
}
