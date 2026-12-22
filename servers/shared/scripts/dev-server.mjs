import fs from 'node:fs';
import path from 'node:path';
import { source, launchApp } from './app-launcher.mjs';

const root = path.join(source, '.data', 'development');
for (const directory of [path.join(source, '.data'), root]) {
  if (fs.existsSync(directory) && fs.lstatSync(directory).isSymbolicLink())
    throw new Error('Development state must not be symlinked.');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
}
const envFile = path.join(root, '.env');
if (!fs.existsSync(envFile))
  fs.writeFileSync(
    envFile,
    '# Private development state; no production configuration imported.\n',
    { mode: 0o600 },
  );
if (fs.lstatSync(envFile).isSymbolicLink())
  throw new Error('Development configuration must not be a symlink.');
launchApp({ root, port: process.env.FURBY_DEV_PORT || '3210', args: process.argv.slice(2) });
