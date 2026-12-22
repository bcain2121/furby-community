import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { z } from 'zod';
import { directory, privateWrite, readPrivate, sha256 } from './app-snapshot-files.js';

const absolute = z
  .string()
  .min(2)
  .max(4096)
  .refine(
    (value) =>
      path.posix.isAbsolute(value) &&
      value !== '/' &&
      !value.includes('\0') &&
      value
        .split('/')
        .slice(1)
        .every((part) => !!part && part !== '.' && part !== '..'),
  );
const deploymentSchema = z
  .object({
    format: z.literal('furby-host-deployment/v1'),
    id: z.uuid(),
    physicalRoot: absolute,
    platform: z.enum(['darwin', 'linux']),
    arch: z.enum(['arm64', 'x64']),
    secret: z.string().regex(/^[a-f0-9]{64}$/u),
    createdAt: z.iso.datetime(),
  })
  .strict();
const safeError = () =>
  Error('Deployment identity is unavailable or does not match this host and data root');
function physical(value: string) {
  const requested = path.resolve(value);
  return path.join(fs.realpathSync(path.dirname(requested)), path.basename(requested));
}
function location(root: string, file: string) {
  const identity = physical(file),
    parent = directory(path.dirname(identity)),
    s = fs.lstatSync(parent);
  if (
    s.mode & 0o077 ||
    (typeof process.getuid === 'function' && s.uid !== process.getuid()) ||
    identity === root
  )
    throw safeError();
  // The identity is deliberately outside canonical state, including when state
  // has not been created yet. It is not copied by migration or a data snapshot.
  const relative = path.relative(root, identity);
  if (
    !relative ||
    (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative))
  )
    throw safeError();
  if (fs.existsSync(root)) directory(root);
  for (let folder = parent; ; folder = path.dirname(folder)) {
    if (fs.existsSync(path.join(folder, '.git'))) {
      const env = Object.fromEntries(
        ['PATH', 'HOME', 'LANG']
          .filter((key) => process.env[key])
          .map((key) => [key, process.env[key]]),
      );
      try {
        execFileSync(
          'git',
          [
            '--no-optional-locks',
            '-C',
            folder,
            'check-ignore',
            '--quiet',
            '--no-index',
            '--',
            identity,
          ],
          { env, stdio: 'ignore', timeout: 5000 },
        );
      } catch {
        throw safeError();
      }
      break;
    }
    if (path.dirname(folder) === folder) break;
  }
  return identity;
}
function load(root: string, file: string) {
  const expected = physical(root),
    identity = location(expected, file),
    raw = readPrivate(identity, 65536),
    value = deploymentSchema.parse(JSON.parse(raw.toString('utf8')));
  if (
    value.physicalRoot !== expected ||
    value.platform !== process.platform ||
    value.arch !== process.arch
  )
    throw safeError();
  return { identity, raw, value };
}

/** Private host material. Safe to repeat; never overwrites an existing identity. */
export function nominateTransferDestination(input: {
  root: string;
  identityFile: string;
  clock?: () => number;
}) {
  try {
    const root = physical(input.root),
      file = location(root, input.identityFile);
    let present = false;
    try {
      fs.lstatSync(file);
      present = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (!present) {
      const value = deploymentSchema.parse({
        format: 'furby-host-deployment/v1',
        id: crypto.randomUUID(),
        physicalRoot: root,
        platform: process.platform,
        arch: process.arch,
        secret: crypto.randomBytes(32).toString('hex'),
        createdAt: new Date((input.clock ?? Date.now)()).toISOString(),
      });
      privateWrite(file, JSON.stringify(value) + '\n');
    }
    const saved = load(root, file);
    return {
      deploymentId: saved.value.id,
      identitySha256: sha256(saved.raw),
      platform: saved.value.platform,
      arch: saved.value.arch,
      physicalRoot: root,
    };
  } catch {
    throw safeError();
  }
}

export function verifyTransferDeployment(input: {
  root: string;
  identityFile: string;
  deploymentId: string;
  identitySha256: string;
}) {
  try {
    const saved = load(input.root, input.identityFile);
    if (saved.value.id !== input.deploymentId || sha256(saved.raw) !== input.identitySha256)
      throw safeError();
    return { identityFile: saved.identity };
  } catch {
    throw safeError();
  }
}

/** Authenticates runtime binding metadata without exposing host key bytes. */
export function transferDeploymentMac(
  input: { root: string; identityFile: string; deploymentId: string; identitySha256: string },
  data: string,
) {
  try {
    const saved = load(input.root, input.identityFile);
    if (saved.value.id !== input.deploymentId || sha256(saved.raw) !== input.identitySha256)
      throw safeError();
    const key = Buffer.from(saved.value.secret, 'hex');
    try {
      return crypto
        .createHmac('sha256', key)
        .update('furby-planned-transfer-origin/v1\n')
        .update(data)
        .digest('hex');
    } finally {
      key.fill(0);
    }
  } catch {
    throw safeError();
  }
}
