import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createBashToolDefinition, createReadToolDefinition, createEditToolDefinition, createWriteToolDefinition, detectSupportedImageMimeTypeFromFile } from '@earendil-works/pi-coding-agent';
import { AppError } from './errors.js';
import { ServiceKeyRedactor } from './environment-shell.js';
import { environmentNameSchema } from './environment-contracts.js';
import { OWNER_OPERATION_LIMITS as LIMITS, type OwnerOperationPayload, type OwnerNativeContext, type OwnerNativeResult, type OwnerOperationDependencies } from './owner-tool-operation-contracts.js';

const digest = (bytes: Buffer) => crypto.createHash('sha256').update(bytes).digest('hex');
function exactPath(file: string, directory = false) {
  if (!path.isAbsolute(file) || path.normalize(file) !== file || file.includes('\0'))
    throw new AppError(400, 'Use the exact normalized absolute host path');
  const pieces = file.split('/').filter(Boolean);
  let current = '/';
  for (let index = 0; index < pieces.length; index++) {
    current = path.join(current, pieces[index]);
    let stat: fs.Stats;
    try { stat = fs.lstatSync(current); }
    catch (error: any) {
      if (error.code === 'ENOENT' && index === pieces.length - 1 && !directory) return;
      throw new AppError(409, 'The reviewed parent directory no longer exists');
    }
    if (stat.isSymbolicLink() || (index < pieces.length - 1 && !stat.isDirectory()) ||
      (index === pieces.length - 1 && directory && !stat.isDirectory()))
      throw new AppError(409, 'The exact host path changed or contains a symlink');
  }
}
export function snapshotOwnerFile(file: string) {
  exactPath(file);
  let fd: number;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); }
  catch (error: any) {
    if (error.code === 'ENOENT') return { exists: false, sha256: null, bytes: 0 };
    throw new AppError(409, 'The reviewed host file is unavailable');
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > LIMITS.contentBytes)
      throw new AppError(413, 'Review requires one bounded regular file without hard links');
    const data = fs.readFileSync(fd);
    if (data.length > LIMITS.contentBytes) throw new AppError(413, 'Host file grew beyond its reviewed limit');
    return { exists: true, sha256: digest(data), bytes: data.length };
  } finally { fs.closeSync(fd); }
}
/** Pinned Pi tools with owned bounded process groups and exact guarded filesystem operations. No agent session. */
export class OwnerNativeExecutor {
  private stopped = false;
  private active = new Set<AbortController>();
  constructor(private deps: Pick<OwnerOperationDependencies, 'mcp' | 'environment'>) {}
  validate(payload: OwnerOperationPayload) {
    if (payload.kind === 'mcp') {
      if (!this.deps.mcp) throw new AppError(422, 'Approved owner MCP adapter is not registered');
      this.deps.mcp.validate(payload);
    } else if (payload.kind === 'shell') exactPath(payload.cwd, true);
    else {
      if (JSON.stringify(snapshotOwnerFile(payload.path)) !== JSON.stringify(payload.expected))
        throw new AppError(409, 'Host target changed since its exact review');
      if (payload.kind !== 'host-write' && !payload.expected.exists)
        throw new AppError(404, 'Host target does not exist');
      if (payload.kind === 'host-write' && (Buffer.byteLength(payload.content) > LIMITS.contentBytes || Buffer.from(payload.content).toString('utf8') !== payload.content))
        throw new AppError(413, 'Host content exceeds 128 KiB');
      if (payload.kind === 'host-edit' && (Buffer.byteLength(JSON.stringify(payload.edits)) > LIMITS.contentBytes || payload.edits.some(edit => [edit.oldText,edit.newText].some(text => Buffer.from(text).toString('utf8')!==text))))
        throw new AppError(413, 'Exact host edits exceed 128 KiB');
    }
    const refs = 'environmentKeys' in payload ? payload.environmentKeys : [];
    if (refs.length && !this.deps.environment) throw new AppError(422, 'Selected owner keys are unsupported');
    if (refs.length) this.deps.environment!.validate(refs);
  }
  private read(payload: Extract<OwnerOperationPayload, { kind: 'host-read' | 'host-edit' | 'host-write' }>, context: OwnerNativeContext) {
    context.assertCurrent(); this.validate(payload);
    const fd = fs.openSync(payload.path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const data = fs.readFileSync(fd);
      if (data.length > LIMITS.contentBytes || digest(data) !== payload.expected.sha256)
        throw new AppError(409, 'Reviewed file changed before read');
      return data;
    } finally { fs.closeSync(fd); }
  }
  private write(payload: Extract<OwnerOperationPayload, { kind: 'host-edit' | 'host-write' }>, text: string, context: OwnerNativeContext, onMutated: () => void) {
    if (Buffer.byteLength(text) > LIMITS.contentBytes) throw new AppError(413, 'Host output exceeds 128 KiB');
    context.assertCurrent(); this.validate(payload);
    const parent = path.dirname(payload.path);
    const temp = path.join(parent, '.furby-owner-op-' + crypto.randomUUID());
    let owned = false;
    try {
      const mode = payload.expected.exists ? fs.statSync(payload.path).mode & 0o777 : 0o600;
      const fd = fs.openSync(temp, 'wx', mode); owned = true;
      try { fs.writeFileSync(fd, text, 'utf8'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      // No await between the final authority/target checks and the mutation.
      context.assertCurrent(); this.validate(payload);
      fs.renameSync(temp, payload.path); owned = false; onMutated();
      const directory = fs.openSync(parent, fs.constants.O_RDONLY);
      try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
    } finally { if (owned) fs.unlinkSync(temp); }
  }
  private async shell(payload: Extract<OwnerOperationPayload, {kind:'shell'}>, context: OwnerNativeContext) {
    const values = payload.environmentKeys.length ? this.deps.environment!.resolve(payload.environmentKeys, context.principal) : {};
    if (Object.keys(values).length > payload.environmentKeys.length) throw new AppError(403, 'Unexpected owner key selection');
    for (const [name, value] of Object.entries(values)) {
      environmentNameSchema.parse(name);
      if (typeof value !== 'string' || Buffer.byteLength(value) > 8192) throw new AppError(400, 'Invalid selected key');
    }
    let uncertain = false;
    const definition = createBashToolDefinition(payload.cwd, {
      exposeSessionEnvironment: false,
      operations: { exec: async (command, cwd, options) => {
        context.assertCurrent(); this.validate(payload);
        if (command !== payload.command || cwd !== payload.cwd) throw new AppError(409, 'Reviewed shell arguments changed');
        return new Promise<{exitCode:number|null}>((resolve, reject) => {
          const child = spawn('/bin/bash', ['--noprofile', '--norc', '-c', command], {
            cwd, env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', ...values }, detached: true, stdio: ['ignore','pipe','pipe'],
          });
          let outputBytes=0;
          const redactor = new ServiceKeyRedactor(Object.values(values), data => {
            const remaining=65536-outputBytes;
            if(remaining>0) { const accepted=data.subarray(0,remaining); outputBytes+=accepted.length; options.onData(accepted); }
            if(data.length>remaining) abort();
          });
          let escalation: NodeJS.Timeout | undefined;
          const alive = () => {
            if (!child.pid) return false;
            try { process.kill(-child.pid, 0); return true; } catch (error: any) { return error.code !== 'ESRCH'; }
          };
          const kill = (signal: NodeJS.Signals) => { if (child.pid) try { process.kill(-child.pid, signal); } catch {} };
          const abort = () => { uncertain = true; kill('SIGTERM'); escalation ??= setTimeout(() => kill('SIGKILL'), 250); };
          const timeout = setTimeout(abort, payload.timeoutSeconds * 1000);
          context.signal.addEventListener('abort', abort, { once: true });
          child.stdout.on('data', data => redactor.push(data));
          child.stderr.on('data', data => redactor.push(data));
          child.once('error', error => { clearTimeout(timeout); if (escalation) clearTimeout(escalation); context.signal.removeEventListener('abort', abort); redactor.end(); reject(error); });
          child.once('close', async (code) => {
            clearTimeout(timeout); if (escalation) clearTimeout(escalation);
            context.signal.removeEventListener('abort', abort); redactor.end();
            // A background descendant is still part of this one operation; never leave a daemon.
            if (alive()) { uncertain = true; kill('SIGKILL'); }
            for(let count=0; count<100 && alive(); count++) await new Promise(done=>setTimeout(done,10));
            if(alive()) uncertain=true;
            resolve({ exitCode: code });
          });
          if (context.signal.aborted) abort();
        });
      }},
    });
    try {
      const result = await definition.execute(context.principal.operationKey, { command: payload.command, timeout: payload.timeoutSeconds }, context.signal, undefined, undefined as any);
      return { status: uncertain ? 'uncertain' as const : result.isError ? 'failed' as const : 'applied' as const, result };
    } catch { return { status: 'uncertain' as const, result: { message: 'Shell outcome is uncertain; it was not repeated.' } }; }
  }
  async execute(payload: OwnerOperationPayload, context: OwnerNativeContext): Promise<OwnerNativeResult> {
    if (this.stopped) throw new AppError(503, 'Owner operation executor stopped');
    let mutated = false;
    const abort = new AbortController(); this.active.add(abort);
    const combined = AbortSignal.any([context.signal, abort.signal]);
    context = { ...context, signal: combined };
    const custody = setInterval(() => { try { context.assertCurrent(); } catch { abort.abort(); } }, 100);
    custody.unref();
    try {
      context.assertCurrent(); this.validate(payload);
      if (combined.aborted) throw new AppError(409, 'Owner operation cancelled');
      if (payload.kind === 'mcp') return await this.deps.mcp!.execute(payload, context);
      if (payload.kind === 'shell') return await this.shell(payload, context);
      const cwd = path.dirname(payload.path);
      const checkedPath = (file: string) => { if (file !== payload.path) throw new AppError(409, 'Native tool changed the approved target'); };
      let tool: any, args: any;
      if (payload.kind === 'host-read') {
        tool = createReadToolDefinition(cwd, { operations: {
          access: async file => { checkedPath(file); context.assertCurrent(); this.validate(payload); },
          readFile: async file => { checkedPath(file); return this.read(payload, context); },
          detectImageMimeType: async file => { checkedPath(file); context.assertCurrent(); this.validate(payload); return detectSupportedImageMimeTypeFromFile(file); },
        }});
        args = { path: payload.path, offset: payload.offset, limit: payload.limit };
      } else if (payload.kind === 'host-edit') {
        tool = createEditToolDefinition(cwd, { operations: {
          access: async file => { checkedPath(file); context.assertCurrent(); this.validate(payload); },
          readFile: async file => { checkedPath(file); return this.read(payload, context); },
          writeFile: async (file, text) => { checkedPath(file); this.write(payload, text, context, () => { mutated = true; }); },
        }});
        args = { path: payload.path, edits: payload.edits };
      } else {
        tool = createWriteToolDefinition(cwd, { operations: {
          mkdir: async dir => { if (dir !== cwd) throw new AppError(409, 'Unreviewed directory creation'); exactPath(dir, true); },
          writeFile: async (file, text) => { checkedPath(file); this.write(payload, text, context, () => { mutated = true; }); },
        }});
        args = { path: payload.path, content: payload.content };
      }
      const result = await tool.execute(context.principal.operationKey, args, combined, undefined, undefined);
      return { status: result.isError ? (mutated ? 'uncertain' : 'failed') : 'applied', result };
    } catch (error) {
      if (mutated) return { status: 'uncertain', result: { message: 'The file changed; later completion confirmation failed. Do not repeat automatically.' } };
      if (error instanceof AppError) throw error;
      // A tool exception may occur after a write. Never infer absence from an exception.
      return { status: 'uncertain', result: { message: 'Native outcome is uncertain; it was not repeated.' } };
    } finally { clearInterval(custody); this.active.delete(abort); }
  }
  stop() { this.stopped = true; for (const controller of this.active) controller.abort(); }
}
