import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { parse } from 'dotenv';
import { hostRuntime, requirePackageHost, nativeFileWorker } from '../platform/host.js';
import { browserRuntimePaths } from '../platform/browser-runtime.js';
import { linuxFreeSpaceReserve } from '../platform/disk-budget.js';

const readable = (file: string) => {
  try {
    fs.accessSync(file, fs.constants.R_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};
function executable(file: string) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}
function onPath(name: string, search: string) {
  return search
    .split(path.delimiter)
    .some((folder) => folder && executable(path.join(folder, name)));
}

/** Dependency inventory only: no store initialization, provider requests, model calls or jobs. */
export async function inspectServerDependencies(codeRoot: string, root?: string) {
  const version = (file: string) => {
    try {
      const value = JSON.parse(fs.readFileSync(file, 'utf8')).version;
      return typeof value === 'string' &&
        /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][a-z0-9.-]+)?$/iu.test(value)
        ? value
        : null;
    } catch {
      return null;
    }
  };
  const host = hostRuntime();
  let compatible = true;
  try {
    requirePackageHost();
  } catch {
    compatible = false;
  }
  let privateFileWorker = false,
    pythonVersion: string | null = null;
  if (compatible)
    try {
      const worker = nativeFileWorker(),
        raw = await new Promise<string>((resolve, reject) =>
          execFile(
            worker.executable,
            [
              '-I',
              '-S',
              '-c',
              'import json,os,sys;print(json.dumps({"version":".".join(map(str,sys.version_info[:3])),"descriptorRelative":all(f in os.supports_dir_fd for f in (os.open,os.stat,os.mkdir,os.readlink,os.link)),"noFollow":hasattr(os,"O_NOFOLLOW")}))',
            ],
            { env: worker.environment, timeout: 5000, maxBuffer: 4096, encoding: 'utf8' },
            (error, stdout) => (error ? reject(Error('Python probe failed')) : resolve(stdout)),
          ),
        );
      const value = JSON.parse(raw);
      privateFileWorker = value.descriptorRelative === true && value.noFollow === true;
      pythonVersion = /^\d+\.\d+\.\d+$/u.test(value.version) ? value.version : null;
    } catch {
      /* Fixed readiness state below; exceptions and paths are never printed. */
    }
  let nativeModules = false,
    sqliteVersion: string | null = null,
    sharpVersion: string | null = null;
  try {
    const [{ default: Database }, { default: sharp }, { SessionManager }] = await Promise.all([
      import('better-sqlite3'),
      import('sharp'),
      import('@earendil-works/pi-coding-agent'),
    ]);
    const db = new Database(':memory:');
    try {
      nativeModules =
        (db.prepare('SELECT 1 AS n').get() as { n: number }).n === 1 &&
        !!sharp.versions.vips &&
        typeof SessionManager.open === 'function';
      sqliteVersion = (
        db.prepare('SELECT sqlite_version() AS version').get() as { version: string }
      ).version;
      sharpVersion = sharp.versions.sharp;
    } finally {
      db.close();
    }
  } catch {}
  const present = root !== undefined && fs.existsSync(root) && fs.statSync(root).isDirectory();
  let settings: Record<string, string> = {};
  if (present && readable(path.join(root, '.env')))
    settings = parse(fs.readFileSync(path.join(root, '.env')));
  const selected = (name: string, fallback: string) => {
    const value = settings[name] || fallback;
    return path.isAbsolute(value) ? value : path.resolve(root ?? codeRoot, value);
  };
  const search = process.env.PATH ?? '';
  const helpers = {
    gmailCli:
      readable(path.join(codeRoot, 'node_modules/@mariozechner/gmcli/dist/cli.js')) ||
      onPath('gmcli', search),
    driveCli:
      readable(path.join(codeRoot, 'node_modules/@mariozechner/gdcli/dist/cli.js')) ||
      onPath('gdcli', search),
    ffmpeg: onPath('ffmpeg', search),
    whisperExecutable:
      present &&
      executable(selected('WHISPER_CPP_BIN', '.data/local/whisper.cpp/build/bin/whisper-cli')),
    whisperModel:
      present &&
      readable(selected('WHISPER_CPP_MODEL', '.data/local/whisper.cpp/models/ggml-tiny.en.bin')),
    browserPython:
      present && executable(browserRuntimePaths(root, settings.FURBY_BROWSER_HOME).python),
  };
  let disk: { availableBytes: string; reserveBytes: string; estimateRequired: boolean } | null =
    null;
  if (present) {
    const stat = fs.statfsSync(root, { bigint: true });
    disk = {
      availableBytes: (stat.bavail * stat.bsize).toString(),
      reserveBytes: linuxFreeSpaceReserve.toString(),
      estimateRequired: true,
    };
  }
  const missingHelpers = Object.entries(helpers)
    .filter(([, present]) => !present)
    .map(([name]) => name);
  return {
    kind: 'furby-server-dependency-inventory/v1',
    host,
    versions: {
      sqlite: sqliteVersion,
      sharp: sharpVersion,
      piSdk: version(
        path.join(codeRoot, 'node_modules/@earendil-works/pi-coding-agent/package.json'),
      ),
      gmailCli: version(path.join(codeRoot, 'node_modules/@mariozechner/gmcli/package.json')),
      driveCli: version(path.join(codeRoot, 'node_modules/@mariozechner/gdcli/package.json')),
    },
    guidance: {
      core: 'Use a verified native package and compatible Node/Python runtime. Preserve existing global Node/Pi installations.',
      missingHelpers,
      optionalTools:
        'Prepare matching helpers off-host, measure peak storage and retain the free-space reserve before installation.',
      authentication:
        'Check account sign-in and permissions separately in Furby; this inventory does not verify them.',
    },
    core: {
      ready: compatible && privateFileWorker && nativeModules,
      compatibleRuntime: compatible,
      privateFileWorker,
      pythonVersion,
      nativeModules,
    },
    stateRoot: { supplied: root !== undefined, present },
    helpers,
    disk,
    readiness: 'inventory-only',
    notVerified: [
      'account authentication',
      'provider execution',
      'browser launch',
      'transcription',
      'device delivery',
    ],
    effects: 'No server, model, provider, schedule or installation was started',
  };
}
