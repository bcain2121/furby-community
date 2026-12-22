import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AppError } from './errors.js';

/** App-local key custody. A missing key on an existing encrypted store is a recoverable outage, never a new key. */
export class EnvironmentKey {
  constructor(
    private readonly root: string,
    private readonly populated: () => boolean,
  ) {}
  private material() {
    const directory = path.join(this.root, '.data');
    const filename = path.join(directory, 'environment-key');
    for (const component of [this.root, directory]) {
      const stat = fs.lstatSync(component);
      if (stat.isSymbolicLink() || !stat.isDirectory())
        throw new AppError(503, 'Protected environment storage is unavailable');
    }
    if (!fs.existsSync(filename)) {
      if (this.populated())
        throw new AppError(
          503,
          'Restore the protected environment key from the matching backup before using saved service keys',
        );
      let descriptor: number | undefined;
      try {
        descriptor = fs.openSync(
          filename,
          fs.constants.O_CREAT |
            fs.constants.O_EXCL |
            fs.constants.O_WRONLY |
            fs.constants.O_NOFOLLOW,
          0o600,
        );
        fs.writeFileSync(descriptor, crypto.randomBytes(32));
        fs.fsyncSync(descriptor);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST')
          throw new AppError(503, 'Protected environment key could not be created');
      } finally {
        if (descriptor !== undefined) fs.closeSync(descriptor);
      }
    }
    let descriptor: number | undefined;
    try {
      descriptor = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      const stat = fs.fstatSync(descriptor);
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        stat.mode & 0o077 ||
        (typeof process.getuid === 'function' && stat.uid !== process.getuid()) ||
        stat.size !== 32
      )
        throw Error('Invalid custody');
      const key = fs.readFileSync(descriptor);
      if (key.length !== 32) throw Error('Invalid key');
      return key;
    } catch {
      throw new AppError(
        503,
        'Protected environment key is unavailable; check its custody or restore the matching backup',
      );
    } finally {
      if (descriptor !== undefined) fs.closeSync(descriptor);
    }
  }
  hash(value: string) {
    const key = this.material();
    try {
      return crypto.createHmac('sha256', key).update(value).digest('hex');
    } finally {
      key.fill(0);
    }
  }
  seal(value: string, aad: string) {
    const key = this.material();
    try {
      const nonce = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
      cipher.setAAD(Buffer.from(aad));
      const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]);
    } finally {
      key.fill(0);
    }
  }
  open(sealed: Buffer, aad: string) {
    const key = this.material();
    try {
      if (sealed.length < 29) throw Error('Invalid envelope');
      const cipher = crypto.createDecipheriv('aes-256-gcm', key, sealed.subarray(0, 12));
      cipher.setAAD(Buffer.from(aad));
      cipher.setAuthTag(sealed.subarray(12, 28));
      return Buffer.concat([cipher.update(sealed.subarray(28)), cipher.final()]).toString('utf8');
    } catch {
      throw new AppError(
        503,
        'Saved service key could not be opened; restore the matching protected key and database backup',
      );
    } finally {
      key.fill(0);
    }
  }
}
