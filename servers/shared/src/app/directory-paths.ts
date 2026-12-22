// Adapted from the owner's managed Pi security-gate shared/security-policy.ts.
// This is a tool policy guard, not an OS sandbox or a complete shell interpreter.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type DirectoryTarget = { path: string; scope: 'file' | 'directory' };
export function canonicalDirectoryPath(value: string, cwd: string) {
  // Resolve symlinks before '..' (path.resolve alone would discard a symlink hop).
  const expanded = value.replace(/^~(?=$|\/)/, os.homedir());
  const pieces = (
    path.isAbsolute(expanded) ? expanded : path.join(cwd, '.') + '/' + expanded
  ).split(path.sep);
  let result = path.parse(cwd).root;
  for (const part of pieces) {
    if (!part || part === '.') continue;
    if (part === '..') {
      result = path.dirname(result);
      continue;
    }
    result = path.join(result, part);
    try {
      result = fs.realpathSync.native(result);
    } catch (error) {
      // A missing leaf is valid for a write. Unreadable or dangling symlinks fail closed.
      if (fs.existsSync(result) || isLink(result))
        throw Error('Cannot resolve this filesystem path safely');
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        throw Error('Cannot resolve this filesystem path safely');
    }
  }
  return result;
}
function isLink(value: string) {
  try {
    return fs.lstatSync(value).isSymbolicLink();
  } catch {
    return false;
  }
}
export function withinDirectory(value: string, root: string) {
  const rel = path.relative(root, value);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}
function target(value: string, cwd: string): DirectoryTarget {
  const resolved = canonicalDirectoryPath(value, cwd);
  return {
    path: resolved,
    scope: fs.existsSync(resolved) && fs.statSync(resolved).isDirectory() ? 'directory' : 'file',
  };
}

// Keep quoted tokens together. Also inspect literals within scripts; this catches
// ordinary Python/Node file paths while retaining the original gate's limitations.
function tokens(command: string) {
  return command.match(/'(?:[^']*)'|"(?:\\.|[^"\\])*"|&&|\|\||[;|&()]|[^\s;&|()]+/g) ?? [];
}
function literalValues(command: string) {
  return [...command.matchAll(/'([^']*)'/g), ...command.matchAll(/"((?:\\.|[^"\\])*)"/g)].map(
    (match) => match[1],
  );
}
function stripArithmetic(line: string) {
  let out = '';
  let i = 0;
  let quote: "'" | '"' | '' = '';
  while (i < line.length) {
    const ch = line[i];
    if (quote === "'") {
      out += ch;
      if (ch === "'") quote = '';
      i++;
      continue;
    }
    if (quote === '"') {
      out += ch;
      if (ch === '\\' && i + 1 < line.length) {
        out += line[i + 1];
        i += 2;
        continue;
      }
      if (ch === '"') quote = '';
      i++;
      continue;
    }
    if (ch === '\\' && i + 1 < line.length) {
      out += ch + line[i + 1];
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    if (line.startsWith('$((', i)) {
      let depth = 2;
      let j = i + 3;
      while (j < line.length && depth > 0) {
        if (line[j] === '(') depth++;
        else if (line[j] === ')') depth--;
        j++;
      }
      if (depth === 0 && line[j - 1] === ')' && line[j - 2] === ')') {
        const inner = line.slice(i + 3, j - 2);
        if (
          !inner.includes('$(') &&
          !inner.includes('`') &&
          !inner.includes("'") &&
          !inner.includes('"')
        ) {
          out += '0';
          i = j;
          continue;
        }
      }
    }
    out += ch;
    i++;
  }
  return out;
}
function splitHeredocs(command: string) {
  const shellLines: string[] = [];
  const bodies: string[] = [];
  const pending: Array<{ delimiter: string; stripTabs: boolean }> = [];
  for (const rawLine of command.split(/\r?\n/)) {
    if (pending.length > 0) {
      const active = pending[0];
      const candidate = active.stripTabs ? rawLine.replace(/^\t+/, '') : rawLine;
      if (candidate === active.delimiter) pending.shift();
      else bodies.push(rawLine);
      continue;
    }
    const line = stripArithmetic(rawLine);
    let shellLine = '';
    let i = 0;
    let quote: "'" | '"' | '' = '';
    while (i < line.length) {
      const ch = line[i];
      if (quote === "'") {
        shellLine += ch;
        if (ch === "'") quote = '';
        i++;
        continue;
      }
      if (quote === '"') {
        shellLine += ch;
        if (ch === '\\' && i + 1 < line.length) {
          shellLine += line[i + 1];
          i += 2;
          continue;
        }
        if (ch === '"') quote = '';
        i++;
        continue;
      }
      if (ch === '\\' && i + 1 < line.length) {
        shellLine += ch + line[i + 1];
        i += 2;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        shellLine += ch;
        i++;
        continue;
      }
      if (ch === '#' && (i === 0 || /[\s;&|()]/.test(line[i - 1]))) break;
      if (ch === '<' && line[i + 1] === '<' && line[i + 2] !== '<') {
        let j = i + 2;
        let stripTabs = false;
        if (line[j] === '-') {
          stripTabs = true;
          j++;
        }
        while (j < line.length && (line[j] === ' ' || line[j] === '\t')) j++;
        let delimiter = '';
        let end = j;
        if (line[j] === "'") {
          const close = line.indexOf("'", j + 1);
          if (close > j + 1) {
            delimiter = line.slice(j + 1, close);
            end = close + 1;
          }
        } else if (line[j] === '"') {
          let k = j + 1;
          let buf = '';
          while (k < line.length && line[k] !== '"') {
            if (line[k] === '\\' && k + 1 < line.length) {
              buf += line[k + 1];
              k += 2;
            } else {
              buf += line[k];
              k++;
            }
          }
          if (k < line.length && line[k] === '"' && buf.length > 0) {
            delimiter = buf;
            end = k + 1;
          }
        } else {
          let k = j;
          let buf = '';
          while (k < line.length && !/[\s;&|()<>]/.test(line[k])) {
            if (line[k] === '\\' && k + 1 < line.length) {
              buf += line[k + 1];
              k += 2;
            } else {
              buf += line[k];
              k++;
            }
          }
          if (buf.length > 0) {
            delimiter = buf;
            end = k;
          }
        }
        if (delimiter) {
          pending.push({ delimiter, stripTabs });
          shellLine += ' ';
          i = end;
          continue;
        }
      }
      shellLine += ch;
      i++;
    }
    shellLines.push(shellLine);
  }
  return { shell: shellLines.join('\n'), bodies };
}
export function shellDirectoryTargets(command: string, cwd: string) {
  const values = new Set<string>([cwd]);
  let current = cwd;
  const found: DirectoryTarget[] = [];
  const { shell, bodies } = splitHeredocs(command);
  const words = tokens(shell);
  let previous = '';
  for (const word of words) {
    if ([';', '&&', '||', '|', '&', '(', ')'].includes(word)) {
      previous = '';
      continue;
    }
    let value = word.replace(/^\d*(?:>>?|<<<?)/, '').replace(/[;,]+$/, '');
    value = value.replace(/^(['"])([\s\S]*)\1$/, '$2');
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(value)) value = value.slice(value.indexOf('=') + 1);
    if (value.startsWith('-') && value.includes('=')) value = value.slice(value.indexOf('=') + 1);
    const base = current;
    if (previous === 'cd' && value && !value.startsWith('-')) {
      current = canonicalDirectoryPath(value, current);
      values.add(current);
    }
    // Bare existing paths include symlink names. Slash-containing relative paths
    // are considered too; URLs and regexes are not filesystem targets.
    if (
      value &&
      !value.includes('://') &&
      !value.includes('\n') &&
      (value.startsWith('/') ||
        value.startsWith('~/') ||
        value === '.' ||
        value === '..' ||
        value.includes('/') ||
        fs.existsSync(path.join(base, value)) ||
        isLink(path.join(base, value)))
    )
      found.push(target(value, base));
    previous = value;
  }
  for (const section of [shell, ...bodies])
    for (const value of literalValues(section))
      if (
        !value.includes('://') &&
        !value.includes('\n') &&
        (value.startsWith('/') ||
          value.startsWith('~/') ||
          value.startsWith('../') ||
          value.startsWith('./'))
      )
        found.push(target(value, current));
  for (const value of values) found.push(target(value, cwd));
  return [...new Map(found.map((item) => [item.path, item])).values()];
}
export function directoryTargets(
  tool: string,
  input: Record<string, unknown>,
  cwd: string,
): DirectoryTarget[] {
  if (tool === 'bash') return shellDirectoryTargets(String(input.command ?? ''), cwd);
  if (['read', 'write', 'edit', 'ls', 'find', 'grep'].includes(tool))
    return [target(typeof input.path === 'string' ? input.path : cwd, cwd)];
  // Third-party filesystem tools still pass the gate when their declared input
  // carries an ordinary path field. Opaque scripts/remote services are not an OS sandbox.
  const found: DirectoryTarget[] = [];
  const walk = (value: unknown, key: string, depth: number) => {
    if (depth > 8) return;
    if (typeof value === 'string' && /^(path|filePath|file_path|directory|cwd|root)$/i.test(key))
      found.push(target(value, cwd));
    else if (Array.isArray(value)) value.forEach((item) => walk(item, key, depth + 1));
    else if (value && typeof value === 'object')
      Object.entries(value).forEach(([name, item]) => walk(item, name, depth + 1));
  };
  walk(input, '', 0);
  return [...new Map(found.map((item) => [item.path, item])).values()];
}
