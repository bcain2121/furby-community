import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import { readPrivate, separate } from './app-snapshot-files.js';

/** Explicit local operator profile, outside canonical copied data. No profile values enter logs. */
export function backendLaunchEnvironment(
  input: {
    root: string;
    port: string;
    watch: string;
    profileFile?: string;
    sharedTelegram?: boolean;
  },
  environment: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  try {
    if (
      !/^\d{1,5}$/u.test(input.port) ||
      Number(input.port) > 65535 ||
      !['true', 'false'].includes(input.watch)
    )
      throw Error();
    const base = Object.fromEntries(
      ['PATH', 'HOME', 'TMPDIR', 'TERM', 'LANG']
        .filter((key) => environment[key])
        .map((key) => [key, environment[key]!]),
    );
    let profile: Record<string, string> = {};
    if (input.profileFile) {
      const file = path.resolve(input.profileFile);
      separate(input.root, file);
      const parent = fs.lstatSync(path.dirname(file));
      if (
        parent.isSymbolicLink() ||
        !parent.isDirectory() ||
        parent.mode & 0o077 ||
        (typeof process.getuid === 'function' && parent.uid !== process.getuid())
      )
        throw Error();
      profile = dotenv.parse(readPrivate(file, 65536));
    }
    if (
      input.sharedTelegram &&
      (!input.profileFile ||
        !/^\d+:[A-Za-z0-9_-]{20,}$/u.test(profile.TELEGRAM_BOT_TOKEN ?? '') ||
        !/^\d{1,16}$/u.test(profile.TELEGRAM_USER_ID ?? '') ||
        !Number.isSafeInteger(Number(profile.TELEGRAM_USER_ID)) ||
        Number(profile.TELEGRAM_USER_ID) <= 0)
    )
      throw Error();
    return {
      ...base,
      ...profile,
      FURBY_ROOT_DIR: path.resolve(input.root),
      FURBY_INSTANCE: input.profileFile ? 'production' : 'development',
      // A copied state .env or ambient shell must never enable owner access.
      FURBY_OWNER_DESKTOP_BINDING: profile.FURBY_OWNER_DESKTOP_BINDING ?? '',
      FURBY_APP_ENABLED: 'true',
      FURBY_TELEGRAM_ENABLED: input.sharedTelegram ? 'true' : 'false',
      FURBY_SHARED_TELEGRAM_ENABLED: input.sharedTelegram ? 'true' : 'false',
      TELEGRAM_BOT_TOKEN: input.sharedTelegram ? profile.TELEGRAM_BOT_TOKEN : '',
      TELEGRAM_USER_ID: input.sharedTelegram ? profile.TELEGRAM_USER_ID : '',
      FURBY_APP_HOST: '127.0.0.1',
      FURBY_APP_PORT: input.port,
      FURBY_A2A_ENABLED: 'false',
      FURBY_FIELDY_ENABLED: 'false',
      FURBY_APP_GMAIL_WATCH_ENABLED: input.watch,
    };
  } catch {
    throw Error('The private server host profile is unavailable or invalid');
  }
}
