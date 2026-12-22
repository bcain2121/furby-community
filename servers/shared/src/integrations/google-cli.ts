import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { z } from 'zod';

const require = createRequire(import.meta.url);
const email = z
  .string()
  .email()
  .max(254)
  .transform((value) => value.toLowerCase());
const credentials = z.object({
  clientId: z.string().min(1).max(2048),
  clientSecret: z.string().min(1).max(2048),
});
const account = z.object({
  email,
  oauth2: credentials.extend({
    refreshToken: z.string().min(1).max(8192),
    accessToken: z.string().max(8192).optional(),
  }),
});
export type GoogleService = 'gmail' | 'drive';
export class GoogleCliError extends Error {
  constructor(
    readonly code:
      'unavailable' | 'unprotected-store' | 'invalid-store' | 'account-missing' | 'client-conflict',
  ) {
    super(`Google CLI setup needs attention (${code}).`);
  }
}
const directory = (service: GoogleService, home: string) =>
  path.join(home, service === 'gmail' ? '.gmcli' : '.gdcli');

/** No credential values or raw parser/OS errors leave this boundary. Never follow a token-file symlink. */
function privateJson(file: string) {
  let descriptor: number | undefined;
  try {
    const parent = fs.lstatSync(path.dirname(file));
    if (
      !parent.isDirectory() ||
      parent.isSymbolicLink() ||
      (parent.mode & 0o022) !== 0 ||
      (process.getuid && parent.uid !== process.getuid())
    )
      throw new GoogleCliError('unprotected-store');
    const before = fs.lstatSync(file);
    if (
      !before.isFile() ||
      before.isSymbolicLink() ||
      before.size > 256 * 1024 ||
      (before.mode & 0o077) !== 0 ||
      (process.getuid && before.uid !== process.getuid())
    )
      throw new GoogleCliError('unprotected-store');
    descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const after = fs.fstatSync(descriptor);
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size)
      throw new GoogleCliError('invalid-store');
    const bytes = Buffer.alloc(256 * 1024 + 1);
    const count = fs.readSync(descriptor, bytes, 0, bytes.length, 0);
    if (count > 256 * 1024 || count !== after.size) throw new GoogleCliError('invalid-store');
    return JSON.parse(bytes.subarray(0, count).toString('utf8'));
  } catch (error) {
    if (error instanceof GoogleCliError) throw error;
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new GoogleCliError('invalid-store');
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}
function packageInfo(service: GoogleService) {
  try {
    const name = service === 'gmail' ? 'gmcli' : 'gdcli';
    const file = require.resolve(`@mariozechner/${name}/package.json`);
    const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
    return {
      installed: fs.existsSync(path.join(path.dirname(file), 'dist', 'cli.js')),
      version: String(pkg.version),
    };
  } catch {
    return { installed: false, version: null };
  }
}

export function googleCliCatalog(home = os.homedir()) {
  return (['gmail', 'drive'] as const).map((service) => {
    const pkg = packageInfo(service);
    try {
      const client = privateJson(path.join(directory(service, home), 'credentials.json'));
      if (client !== null && !credentials.safeParse(client).success)
        throw new GoogleCliError('invalid-store');
      const raw = privateJson(path.join(directory(service, home), 'accounts.json'));
      const parsed = z
        .array(account)
        .max(32)
        .safeParse(raw ?? []);
      if (!parsed.success) throw new GoogleCliError('invalid-store');
      if (new Set(parsed.data.map((row) => row.email)).size !== parsed.data.length)
        throw new GoogleCliError('invalid-store');
      return {
        service,
        ...pkg,
        clientConfigured: client !== null,
        accounts: parsed.data.map((row) => ({ email: row.email, configured: true })),
        problem: null,
      };
    } catch (error) {
      return {
        service,
        ...pkg,
        clientConfigured: false,
        accounts: [],
        problem: error instanceof GoogleCliError ? error.code : 'invalid-store',
      };
    }
  });
}

/** Private worker only. Do not serialize this return value into app responses, events or model context. */
export function googleCliAccount(service: GoogleService, address: string, home = os.homedir()) {
  const target = email.parse(address);
  const raw = privateJson(path.join(directory(service, home), 'accounts.json'));
  const parsed = z
    .array(account)
    .max(32)
    .safeParse(raw ?? []);
  if (!parsed.success || new Set(parsed.data.map((row) => row.email)).size !== parsed.data.length)
    throw new GoogleCliError('invalid-store');
  const result = parsed.data.find((row) => row.email === target);
  if (!result) throw new GoogleCliError('account-missing');
  return result;
}
/** Private control-worker boundary. Values must never be projected to app or model responses. */
export function googleCliClient(service: GoogleService, home = os.homedir()) {
  const result = credentials.safeParse(
    privateJson(path.join(directory(service, home), 'credentials.json')),
  );
  if (!result.success) throw new GoogleCliError('invalid-store');
  return result.data;
}
function accountWriteLock(dir: string) {
  const file = path.join(dir, '.furby-account-write.lock');
  const token = crypto.randomUUID();
  for (let attempt = 0; attempt < 2; attempt++)
    try {
      const fd = fs.openSync(file, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token }));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      return () => {
        try {
          if (privateJson(file)?.token === token) fs.unlinkSync(file);
        } catch {}
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const before = fs.lstatSync(file);
      const owner = privateJson(file);
      if (!Number.isSafeInteger(owner?.pid) || owner.pid <= 0 || typeof owner.token !== 'string')
        throw new GoogleCliError('invalid-store');
      try {
        process.kill(owner.pid, 0);
      } catch (check) {
        if ((check as NodeJS.ErrnoException).code === 'ESRCH') {
          const current = fs.lstatSync(file);
          if (current.dev !== before.dev || current.ino !== before.ino)
            throw new GoogleCliError('invalid-store');
          fs.unlinkSync(file);
          continue;
        }
        throw check;
      }
      throw new GoogleCliError('invalid-store');
    }
  throw new GoogleCliError('invalid-store');
}
export function saveGmailCliAccount(
  address: string,
  client: z.infer<typeof credentials>,
  refreshToken: string,
  home = os.homedir(),
) {
  const saved = googleCliClient('gmail', home);
  if (saved.clientId !== client.clientId || saved.clientSecret !== client.clientSecret)
    throw new GoogleCliError('client-conflict');
  const dir = directory('gmail', home);
  let release: (() => void) | undefined;
  let temporary: string | undefined;
  try {
    release = accountWriteLock(dir);
    const file = path.join(dir, 'accounts.json');
    const raw = privateJson(file);
    const rows = z
      .array(account)
      .max(32)
      .safeParse(raw ?? []);
    if (!rows.success || new Set(rows.data.map((row) => row.email)).size !== rows.data.length)
      throw new GoogleCliError('invalid-store');
    const next = account.parse({ email: address, oauth2: { ...client, refreshToken } });
    const others = (raw ?? []).filter((row: any) => String(row.email).toLowerCase() !== next.email);
    if (others.length >= 32) throw new GoogleCliError('invalid-store');
    const before = JSON.stringify(raw);
    temporary = path.join(dir, '.furby-accounts-' + crypto.randomUUID() + '.json');
    const out = fs.openSync(temporary, 'wx', 0o600);
    try {
      fs.writeFileSync(out, JSON.stringify([...others, next], null, 2));
      fs.fsyncSync(out);
    } finally {
      fs.closeSync(out);
    }
    const currentClient = googleCliClient('gmail', home);
    if (
      currentClient.clientId !== client.clientId ||
      currentClient.clientSecret !== client.clientSecret ||
      JSON.stringify(privateJson(file)) !== before
    )
      throw new GoogleCliError('client-conflict');
    fs.renameSync(temporary, file);
    temporary = undefined;
    const directoryFd = fs.openSync(dir, fs.constants.O_RDONLY);
    try {
      fs.fsyncSync(directoryFd);
    } finally {
      fs.closeSync(directoryFd);
    }
  } catch (error) {
    if (error instanceof GoogleCliError) throw error;
    throw new GoogleCliError('invalid-store');
  } finally {
    if (temporary)
      try {
        fs.unlinkSync(temporary);
      } catch {}
    release?.();
  }
}
/** Only the account slot used by an operation is bound, never unrelated account-file ordering. */
export function googleCliAccountRevision(address: string, home = os.homedir()) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(googleCliAccount('gmail', address, home)))
    .digest('hex');
}

/** Explicit one-time client reuse, not token import, account login, scope escalation or an API call. */
export function reuseDriveClientForGmail(home = os.homedir()) {
  const source = privateJson(path.join(directory('drive', home), 'credentials.json'));
  const parsed = credentials.safeParse(source);
  if (!parsed.success) throw new GoogleCliError('invalid-store');
  const destination = directory('gmail', home);
  if (
    fs.existsSync(destination) &&
    (!fs.lstatSync(destination).isDirectory() || fs.lstatSync(destination).isSymbolicLink())
  )
    throw new GoogleCliError('unprotected-store');
  fs.mkdirSync(destination, { recursive: true, mode: 0o700 });
  const file = path.join(destination, 'credentials.json');
  const prior = privateJson(file);
  if (prior !== null) {
    const old = credentials.safeParse(prior);
    if (
      !old.success ||
      old.data.clientId !== parsed.data.clientId ||
      old.data.clientSecret !== parsed.data.clientSecret
    )
      throw new GoogleCliError('client-conflict');
    return { configured: true, reused: true };
  }
  const fd = fs.openSync(file, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(parsed.data, null, 2));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return { configured: true, reused: false };
}
