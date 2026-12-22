import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export function extensionDirectory(root: string, relative: string) {
  const base = fs.realpathSync(root);
  let current = base;
  for (const component of relative.split(path.sep)) {
    if (!component || component === '.' || component === '..')
      throw Error('Invalid extension source path');
    current = path.join(current, component);
    if (fs.existsSync(current)) {
      if (fs.lstatSync(current).isSymbolicLink() || !fs.statSync(current).isDirectory())
        throw Error('Extension directories must be real directories inside Furby');
    } else fs.mkdirSync(current, { mode: 0o700 });
  }
  return current;
}

function extensionSource(source: string) {
  const files: { relative: string; bytes: Buffer }[] = [];
  let total = 0;
  const visit = (folder: string) => {
    if (fs.lstatSync(folder).isSymbolicLink()) throw Error('Extension sources cannot use symlinks');
    for (const name of fs.readdirSync(folder).sort()) {
      if (['node_modules', '.git', '.data'].includes(name)) continue;
      if (name === '.env' || name.startsWith('.env.') || /\.(?:pem|key)$/u.test(name))
        throw Error(
          'Keep credentials in Furby’s protected service-key store, outside extension source',
        );
      const file = path.join(folder, name),
        stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) throw Error('Extension source cannot contain symlinks');
      if (stat.isDirectory()) visit(file);
      else if (stat.isFile()) {
        if (stat.size > 1024 * 1024 || files.length >= 256)
          throw Error('Extension source exceeds its file limit');
        const bytes = fs.readFileSync(file);
        total += bytes.length;
        if (total > 4 * 1024 * 1024) throw Error('Extension source exceeds 4 MiB');
        files.push({ relative: path.relative(source, file), bytes });
      } else throw Error('Extension source must contain regular files');
    }
  };
  visit(source);
  const digest = crypto.createHash('sha256');
  for (const f of files)
    digest
      .update(f.relative)
      .update('\0')
      .update(String(f.bytes.length))
      .update('\0')
      .update(f.bytes);
  return { hash: digest.digest('hex'), files };
}
export function verifyExtensionSnapshot(folder: string, hash: string) {
  if (extensionSource(folder).hash !== hash)
    throw Error('The saved extension revision changed on disk. Reload its source before using it.');
}
export function extensionSnapshot(source: string, destination: string) {
  const { hash, files } = extensionSource(source),
    target = path.join(destination, hash);
  if (!fs.existsSync(target)) {
    const temp = path.join(destination, '.pending-' + crypto.randomUUID());
    fs.mkdirSync(temp, { recursive: true, mode: 0o700 });
    try {
      for (const f of files) {
        const file = path.join(temp, f.relative);
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        fs.writeFileSync(file, f.bytes, { mode: 0o600 });
      }
      fs.renameSync(temp, target);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  }
  verifyExtensionSnapshot(target, hash);
  return { hash, target, files: files.map((f) => f.relative) };
}
