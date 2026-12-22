import { z } from 'zod';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { loadSkills } from '@earendil-works/pi-coding-agent';
import { config } from '../config/env.js';
import { AppError } from './errors.js';

export type PluginItem = {
  id: string;
  name: string;
  description: string;
  kind: 'skill' | 'extension' | 'built-in';
  status: 'available' | 'not-loaded' | 'built-in';
  source: string;
  version: string | null;
};
const id = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
const builtins = [
  ['camoufox', 'Camoufox browser', 'A separate browser with phone preview and owner takeover.'],
  [
    'security-gate',
    'Workspace security gate',
    'Owner decisions for native filesystem access outside the install directory.',
  ],
  [
    'message-drafts',
    'Message draft cards',
    'Editable, reviewed Gmail message proposals with saved receipts.',
  ],
];
/** Metadata only: browsing must never import an extension or execute its package scripts. */
export class PluginCatalog {
  constructor(
    private root: string,
    private agentDir = config.piAgentDir,
  ) {}
  private read() {
    const skills = loadSkills({
      cwd: this.root,
      agentDir: this.agentDir,
      skillPaths: [],
      includeDefaults: true,
    }).skills;
    const files = new Map<string, string>();
    const items: PluginItem[] = skills.map((s) => {
      const key = id('skill:' + s.filePath);
      files.set(key, s.filePath);
      return {
        id: key,
        name: s.name,
        description: s.description.slice(0, 2000),
        kind: 'skill',
        status: 'available',
        source: 'Pi skill',
        version: null,
      };
    });
    let settings: any = {};
    try {
      const p = path.join(this.agentDir, 'settings.json');
      if (fs.statSync(p).size < 1024 * 1024) settings = JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch {}
    for (const entry of Array.isArray(settings.extensions) ? settings.extensions : []) {
      if (typeof entry !== 'string' || entry.startsWith('!') || entry.startsWith('-')) continue;
      const file = entry.startsWith('~/')
        ? path.join(os.homedir(), entry.slice(2))
        : path.resolve(this.agentDir, entry);
      if (!fs.existsSync(file)) continue;
      const name =
        path.basename(file) === 'index.ts'
          ? path.basename(path.dirname(file))
          : path.basename(file).replace(/\.[cm]?[jt]s$/u, '');
      items.push({
        id: id('extension:' + file),
        name,
        description: 'Installed in Pi. Furby does not automatically load global extensions.',
        kind: 'extension',
        status: 'not-loaded',
        source: 'Pi extension',
        version: null,
      });
    }
    for (const [key, name, description] of builtins)
      items.push({
        id: id('built-in:' + key),
        name,
        description,
        kind: 'built-in',
        status: 'built-in',
        source: 'Furby',
        version: '0.1.0',
      });
    return { items: items.sort((a, b) => a.name.localeCompare(b.name)), files };
  }
  list(query = '', kind?: string, offset = 0) {
    const { items } = this.read();
    const q = query.toLowerCase();
    const filtered = items.filter(
      (i) =>
        (!kind || i.kind === kind) &&
        (!q || i.name.toLowerCase().includes(q) || i.description.toLowerCase().includes(q)),
    );
    return {
      items: filtered.slice(offset, offset + 40),
      total: filtered.length,
      nextOffset: offset + 40 < filtered.length ? offset + 40 : null,
    };
  }
  detail(key: string) {
    const { items, files } = this.read();
    const item = items.find((i) => i.id === key);
    if (!item) throw new AppError(404, 'Plugin no longer exists. Refresh the list');
    const file = files.get(key);
    let content: string | null = null;
    if (file) {
      if (fs.statSync(file).size > 128 * 1024)
        throw new AppError(413, 'Skill exceeds the preview limit');
      content = fs.readFileSync(file, 'utf8');
    }
    return { item, content };
  }
}

export const pluginSchema = z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/u),
  name: z.string(),
  description: z.string(),
  kind: z.enum(['skill', 'extension', 'built-in']),
  status: z.enum(['available', 'not-loaded', 'built-in']),
  source: z.string(),
  version: z.string().nullable(),
});
export const pluginPageSchema = z.object({
  items: z.array(pluginSchema).max(40),
  total: z.number().int().nonnegative(),
  nextOffset: z.number().int().nonnegative().nullable(),
});
export const pluginDetailSchema = z.object({ item: pluginSchema, content: z.string().nullable() });
