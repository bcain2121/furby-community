import fs from 'node:fs';
import {
  cleanupOwnedProcessGroup,
  signalOwnedChild,
  supportsProcessGroups,
} from '../platform/child-process.js';
import path from 'node:path';
import crypto from 'node:crypto';
import { fork, type ChildProcess } from 'node:child_process';
import type { AppStore, AppRun } from './store.js';
import { AppError } from './errors.js';
import { config } from '../config/env.js';
import { workerModule, workerNodeArgs } from '../runtime/worker-module.js';
import { connectionHash } from './connection-manifest.js';
import {
  extensionSnapshot,
  extensionDirectory,
  verifyExtensionSnapshot,
} from './extension-files.js';
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { extensionActionSchema, type ExtensionAction } from './extension-contracts.js';
import { EXTENSION_TOOL_TIMEOUT_MS } from './extension-guard.js';

type Row = {
  id: string;
  slug: string;
  name: string;
  description: string;
  entry_path: string;
  status: 'draft' | 'enabled' | 'disabled';
  revision: number;
  active_hash: string | null;
  previous_hash: string | null;
  tools_json: string;
  last_error: string | null;
  updated_at: string;
};
type Tool = { name: string; label: string; description: string; parameters: any };
export type LoadedExtensionItem = {
  id: string;
  revision: number;
  hash: string;
  entry: string;
  tools?: Tool[];
};
const time = () => new Date().toISOString();

/** Owner-managed, versioned Pi modules. Active runs keep immutable paths; new turns see new revisions. */
export class AppExtensions {
  private workers = new Map<ChildProcess, () => void>();
  private testing = new Map<string, number>();
  constructor(
    readonly store: AppStore,
    private readonly workerTimeoutMs: number = 30_000,
    private readonly toolTimeoutMs: number = EXTENSION_TOOL_TIMEOUT_MS,
    private readonly killGraceMs: number = 2_000,
  ) {
    store.db
      .exec(`CREATE TABLE IF NOT EXISTS app_extensions(id TEXT PRIMARY KEY,slug TEXT NOT NULL UNIQUE,name TEXT NOT NULL,description TEXT NOT NULL,entry_path TEXT NOT NULL,status TEXT NOT NULL,revision INTEGER NOT NULL,active_hash TEXT,previous_hash TEXT,tools_json TEXT NOT NULL,last_error TEXT,updated_at TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS app_extension_grants(extension_id TEXT NOT NULL,agent_id TEXT NOT NULL,tools_json TEXT NOT NULL,status TEXT NOT NULL,PRIMARY KEY(extension_id,agent_id));
   CREATE TABLE IF NOT EXISTS app_extension_operations(request_key TEXT PRIMARY KEY,actor_key TEXT NOT NULL,payload_hash TEXT NOT NULL,status TEXT NOT NULL,result_json TEXT,created_at TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS app_extension_loads(run_id TEXT NOT NULL,extension_id TEXT NOT NULL,content_hash TEXT NOT NULL,revision INTEGER NOT NULL,PRIMARY KEY(run_id,extension_id));`);
    store.db
      .prepare("UPDATE app_extension_operations SET status='interrupted' WHERE status='running'")
      .run();
  }
  private row(id: string) {
    const row = this.store.db.prepare('SELECT * FROM app_extensions WHERE id=?').get(id) as
      Row | undefined;
    if (!row) throw new AppError(404, 'Extension was not found');
    return row;
  }
  private view(row: Row) {
    return {
      id: row.id,
      slug: row.slug,
      name: row.name,
      description: row.description,
      entryPath: path.join(this.store.root, row.entry_path),
      status: row.status,
      revision: row.revision,
      activeHash: row.active_hash,
      previousHash: row.previous_hash,
      tools: JSON.parse(row.tools_json) as Tool[],
      lastError: row.last_error,
      updatedAt: row.updated_at,
    };
  }
  catalog(agentId?: string) {
    const owner = !agentId || this.store.agent(agentId).role === 'companion';
    return {
      extensions: (
        this.store.db.prepare('SELECT * FROM app_extensions ORDER BY name').all() as Row[]
      )
        .filter((r) => owner || this.allowed(r.id, agentId!).length)
        .map((r) => {
          const v = this.view(r);
          return owner
            ? v
            : {
                ...v,
                entryPath: '',
                previousHash: null,
                lastError: null,
                tools: v.tools.filter((t) => this.allowed(r.id, agentId!).includes(t.name)),
              };
        }),
    };
  }
  inspect(id: string) {
    return this.view(this.row(id));
  }
  private changed(id: string) {
    this.store.event('extension.updated', { id });
  }
  private folder(row: Row, hash = row.active_hash) {
    if (!hash) throw new AppError(409, 'Reload this extension before using its tools');
    const folder = path.join(this.store.root, '.data', 'extensions', row.id, hash);
    extensionDirectory(this.store.root, path.relative(this.store.root, folder));
    verifyExtensionSnapshot(folder, hash);
    return folder;
  }
  private allowed(id: string, agentId: string) {
    const row = this.store.db
      .prepare(
        "SELECT tools_json FROM app_extension_grants WHERE extension_id=? AND agent_id=? AND status='active'",
      )
      .get(id, agentId) as { tools_json: string } | undefined;
    return row ? (JSON.parse(row.tools_json) as string[]) : [];
  }
  private collect(row: Row) {
    const base = path.join(this.store.root, '.data', 'extensions', row.id);
    if (!fs.existsSync(base)) return;
    const keep = new Set([row.active_hash, row.previous_hash]);
    for (const load of this.store.db
      .prepare(
        "SELECT l.content_hash FROM app_extension_loads l JOIN app_runs r ON r.id=l.run_id WHERE l.extension_id=? AND r.status IN ('running','queued')",
      )
      .all(row.id) as { content_hash: string }[])
      keep.add(load.content_hash);
    for (const entry of this.testing.keys())
      if (entry.startsWith(base + path.sep)) keep.add(path.basename(path.dirname(entry)));
    for (const name of fs.readdirSync(base))
      if (/^[a-f0-9]{64}$/u.test(name) && !keep.has(name))
        fs.rmSync(path.join(base, name), { recursive: true, force: true });
  }
  pathsForRun(run: AppRun) {
    // Hooks are trusted owner code. Minions use the scoped broker, never inherited hooks/OS authority.
    if (
      run.origin !== 'owner' ||
      this.store.thread(run.threadId).kind !== 'main' ||
      this.store.agent(run.agentId).role !== 'companion'
    )
      return [];
    const items = (
      this.store.db
        .prepare(
          "SELECT * FROM app_extensions WHERE status='enabled' AND active_hash IS NOT NULL ORDER BY id",
        )
        .all() as Row[]
    ).flatMap((row) => {
      try {
        return [
          {
            id: row.id,
            revision: row.revision,
            hash: row.active_hash!,
            entry: path.join(this.folder(row), 'index.ts'),
            tools: JSON.parse(row.tools_json) as Tool[],
          },
        ];
      } catch (error) {
        this.store.db
          .prepare(
            "UPDATE app_extensions SET status='disabled',revision=revision+1,last_error=?,updated_at=? WHERE id=?",
          )
          .run(
            error instanceof Error ? error.message : 'Saved revision is unavailable',
            time(),
            row.id,
          );
        this.changed(row.id);
        return [];
      }
    });
    this.loaded(run, items);
    return items;
  }

  async recoverLoad(
    items: LoadedExtensionItem[],
    errors: { path: string; error: string }[],
  ) {
    for (const item of items) {
      const failure = errors.find((e) => e.path === item.entry);
      if (!failure) continue;
      const row = this.row(item.id);
      if (row.active_hash !== item.hash) continue;
      let previous: { tools: Tool[] } | undefined;
      if (row.previous_hash)
        try {
          previous = await this.worker(path.join(this.folder(row, row.previous_hash), 'index.ts'));
        } catch {}
      const current = this.row(row.id);
      if (current.active_hash !== item.hash) continue;
      if (previous)
        this.store.db
          .prepare(
            "UPDATE app_extensions SET active_hash=?,previous_hash=?,tools_json=?,status='enabled',revision=revision+1,last_error=?,updated_at=? WHERE id=?",
          )
          .run(
            row.previous_hash,
            row.active_hash,
            JSON.stringify(previous.tools),
            failure.error.slice(0, 2000),
            time(),
            row.id,
          );
      else
        this.store.db
          .prepare(
            "UPDATE app_extensions SET status='disabled',revision=revision+1,last_error=?,updated_at=? WHERE id=?",
          )
          .run(failure.error.slice(0, 2000), time(), row.id);
      this.changed(row.id);
    }
  }
  loaded(run: AppRun, items: LoadedExtensionItem[]) {
    this.store.claims.assertWorker(run.id);
    for (const item of items)
      this.store.db
        .prepare('INSERT OR REPLACE INTO app_extension_loads VALUES(?,?,?,?)')
        .run(run.id, item.id, item.hash, item.revision);
  }
  async executeRunTool(
    run: AppRun,
    item: LoadedExtensionItem,
    toolName: string,
    args: unknown,
    workspace: string,
    signal?: AbortSignal,
    timeoutMs = this.toolTimeoutMs,
  ): Promise<any> {
    if (signal?.aborted) throw signal.reason ?? Error('Extension operation was cancelled');
    const assertContext = () => {
      this.store.claims.assertWorker(run.id);
      if (
        this.store.run(run.id).status !== 'running' ||
        this.store.agent(run.agentId).status !== 'active'
      )
        throw new AppError(403, 'This extension context ended');
    };
    assertContext();
    try {
      const dir = path.dirname(item.entry);
      extensionDirectory(this.store.root, path.relative(this.store.root, dir));
      verifyExtensionSnapshot(dir, item.hash);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Saved extension snapshot is unavailable';
      await this.recoverLoad([item], [{ path: item.entry, error: message }]);
      throw Error(
        'A custom extension snapshot failed verification; its last working revision was restored where available. ' +
          message,
      );
    }
    const out = await this.worker(item.entry, toolName, args, signal, {
      cwd: workspace,
      timeoutMs,
    });
    assertContext();
    return (out.result as any) ?? { content: [{ type: 'text', text: '' }] };
  }
  extensionFactoryForRun(
    run: AppRun,
    items: (LoadedExtensionItem & { tools: Tool[] })[],
    workspace: string,
    timeoutMs = this.toolTimeoutMs,
  ): ExtensionFactory {
    return (pi) => {
      for (const item of items) {
        for (const t of item.tools) {
          pi.registerTool({
            name: t.name,
            label: t.label,
            description: t.description,
            parameters: t.parameters,
            execute: async (_callId, params, signal) =>
              this.executeRunTool(run, item, t.name, params, workspace, signal, timeoutMs),
          });
        }
      }
    };
  }
  private worker(
    entry: string,
    tool?: string,
    args?: unknown,
    signal?: AbortSignal,
    options?: { cwd?: string; timeoutMs?: number },
  ): Promise<{ tools: Tool[]; result?: unknown }> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(Error('Extension operation was cancelled'));
        return;
      }
      const timeoutMs = options?.timeoutMs ?? this.workerTimeoutMs;
      const file = workerModule('../scripts/app-extension-worker.ts', import.meta.url);
      const launch = () => fork(file, [], {
        execArgv: workerNodeArgs(file, ['--max-old-space-size=256']),
        cwd: config.codeRootDir,
        env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR },
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        detached: supportsProcessGroups(),
      });
      const leave = this.store.desktopWork?.enter();
      let child: ChildProcess;
      try { child = launch(); } catch (error) { leave?.(); throw error; }
      // IPC errors can arrive before the worker has actually closed. Count
      // both the process and its separate process-group cleanup to completion.
      if (leave) child.once('close', leave);
      const cleanupDone = this.store.desktopWork?.enter();
      this.testing.set(entry, (this.testing.get(entry) ?? 0) + 1);
      let result: any,
        ended = false,
        stopped = false,
        timedOut = false,
        memoryExceeded = false;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const kill = () => {
        stopped = true;
        signalOwnedChild(child, 'SIGTERM', true);
        killTimer ??= setTimeout(() => {
          signalOwnedChild(child, 'SIGKILL', true);
        }, this.killGraceMs);
      };
      const rssTimer =
        process.platform === 'linux' && child.pid
          ? setInterval(() => {
              try {
                const status = fs.readFileSync(`/proc/${child.pid}/status`, 'utf8');
                const rssKb = Number(status.match(/^VmRSS:\s+(\d+)\s+kB/mu)?.[1] ?? 0);
                const swapKb = Number(status.match(/^VmSwap:\s+(\d+)\s+kB/mu)?.[1] ?? 0);
                if (rssKb + swapKb > 512 * 1024) {
                  memoryExceeded = true;
                  stopped = true;
                  signalOwnedChild(child, 'SIGKILL', true);
                }
              } catch {}
            }, 40)
          : undefined;
      rssTimer?.unref();
      this.workers.set(child, kill);
      const timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, timeoutMs);
      signal?.addEventListener('abort', kill, { once: true });
      child.on('message', (m) => {
        result = m;
      });
      const finish = async (code: number | null, exitSignal?: NodeJS.Signals | null) => {
        if (ended) return;
        ended = true;
        clearTimeout(timer);
        if (rssTimer) clearInterval(rssTimer);
        try {
          await cleanupOwnedProcessGroup(child);
        } catch {
          stopped = true;
          result = {
            ok: false,
            error:
              'Extension worker cleanup was not confirmed; inspect its outcome before retrying. The previous revision is unchanged.',
          };
        }
        if (killTimer) clearTimeout(killTimer);
        signal?.removeEventListener('abort', kill);
        this.workers.delete(child);
        cleanupDone?.();
        if ((this.testing.get(entry) ?? 0) > 1)
          this.testing.set(entry, this.testing.get(entry)! - 1);
        else this.testing.delete(entry); // The final reply and a clean, uncancelled exit are both required for confirmation.
        if (result?.ok && code === 0 && !stopped && !signal?.aborted) resolve(result);
        else
          reject(
            Error(
              result?.ok
                ? 'Extension worker stopped or did not finish cleanly. Inspect its outcome before retrying; the previous revision is unchanged.'
                : (result?.error ??
                    (memoryExceeded
                      ? 'Extension worker exceeded its 512 MiB memory limit; the isolated worker was terminated and the previous revision is unchanged'
                      : timedOut
                        ? `Extension worker timed out after ${Math.max(1, Math.round(timeoutMs / 1000))}s; the isolated worker was terminated and the previous revision is unchanged`
                      : `Extension worker stopped or exited unexpectedly${code !== null ? ` (code ${code})` : ''}${exitSignal ? ` (${exitSignal})` : ''}; the previous revision is unchanged`)),
            ),
          );
      };
      child.once('exit', (code, exitSignal) => {
        void finish(code, exitSignal);
      });
      child.once('error', () => {
        void finish(null);
      });
      const cwd =
        options?.cwd ??
        path.join(
          this.store.root,
          'workspaces',
          this.store.agents().find((a) => a.role === 'companion')!.id,
        );
      fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
      child.send({
        type: 'extension',
        entry,
        cwd,
        agentDir: path.join(this.store.root, '.data', 'extension-worker'),
        ...(tool ? { tool, arguments: args } : {}),
      });
    });
  }
  async perform(
    actor: string,
    requestKey: string,
    raw: ExtensionAction,
    assert: () => void = () => {},
    signal?: AbortSignal,
    fixed?: { hash: string; revision: number },
  ) {
    const op = extensionActionSchema.parse(raw);
    assert();
    if (op.action === 'list') return this.catalog();
    if (op.action === 'inspect') return this.inspect(op.id);
    const hash = connectionHash(op),
      old = this.store.db
        .prepare('SELECT * FROM app_extension_operations WHERE request_key=?')
        .get(requestKey) as any;
    if (old) {
      if (old.actor_key !== actor || old.payload_hash !== hash)
        throw new AppError(409, 'This extension request key has different content');
      if (old.status !== 'succeeded')
        throw new AppError(
          409,
          'The previous extension operation did not complete; inspect its current revision before explicitly retrying',
        );
      return JSON.parse(old.result_json);
    }
    this.store.db
      .prepare("INSERT INTO app_extension_operations VALUES(?,?,?,'running',NULL,?)")
      .run(requestKey, actor, hash, time());
    let effectCommitted = false;
    try {
      let value: unknown;
      if (op.action === 'create') {
        const existing = this.store.db
          .prepare('SELECT id FROM app_extensions WHERE slug=?')
          .get(op.slug) as { id: string } | undefined;
        if (existing) value = this.inspect(existing.id);
        else {
          const id = crypto.randomUUID(),
            entry = path.join('furby-mobile-vault', 'extensions', op.slug, 'index.ts'),
            file = path.join(this.store.root, entry);
          extensionDirectory(this.store.root, path.dirname(entry));
          if (fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink())
            throw Error('Extension entry points cannot be symlinks');
          if (!fs.existsSync(file))
            fs.writeFileSync(
              file,
              `// Pi-compatible Furby extension. Replace this scaffold with the requested tools.\nexport default function(pi) {\n  pi.registerTool({name: '${op.slug.replaceAll('-', '_')}_example', label: ${JSON.stringify(op.name)}, description: ${JSON.stringify(op.description || 'Custom extension')}, parameters: {type:'object',properties:{text:{type:'string'}},required:['text'],additionalProperties:false}, execute: async (_id, args) => ({content:[{type:'text',text:args.text}]})});\n}\n`,
              { mode: 0o600 },
            );
          this.store.db
            .prepare("INSERT INTO app_extensions VALUES(?,?,?,?,?,'draft',0,NULL,NULL,'[]',NULL,?)")
            .run(id, op.slug, op.name, op.description, entry, time());
          effectCommitted = true;
          value = this.inspect(id);
          this.changed(id);
        }
      } else {
        const row = this.row(op.id);
        if (op.action === 'reload') {
          const root = extensionDirectory(this.store.root, path.dirname(row.entry_path));
          if (!root.startsWith(fs.realpathSync(this.store.root) + path.sep))
            throw new AppError(400, 'Extension source is outside the installation');
          const snapshot = extensionSnapshot(
            root,
            extensionDirectory(this.store.root, path.join('.data', 'extensions', row.id)),
          );
          try {
            const loaded = await this.worker(
              path.join(snapshot.target, 'index.ts'),
              undefined,
              undefined,
              signal,
            );
            assert();
            const others = this.store.db
              .prepare("SELECT tools_json FROM app_extensions WHERE id!=? AND status='enabled'")
              .all(row.id) as { tools_json: string }[];
            if (
              loaded.tools.some((t) =>
                others.some((other) =>
                  JSON.parse(other.tools_json).some((o: Tool) => o.name === t.name),
                ),
              )
            )
              throw Error('Another active extension already registers one of these tool names');
            const current = this.row(row.id);
            if (current.revision !== row.revision)
              throw Error('The extension changed during validation; inspect its current revision');
            this.store.db
              .prepare(
                "UPDATE app_extensions SET status='enabled',revision=revision+1,previous_hash=CASE WHEN active_hash!=? THEN active_hash ELSE previous_hash END,active_hash=?,tools_json=?,last_error=NULL,updated_at=? WHERE id=?",
              )
              .run(snapshot.hash, snapshot.hash, JSON.stringify(loaded.tools), time(), row.id);
            effectCommitted = true;
            this.collect(this.row(row.id));
            value = {
              ...this.inspect(row.id),
              availability:
                'The real validated revision is active for the next chat turn. Use test to call it immediately; the server does not need a restart.',
            };
          } catch (error) {
            this.store.db
              .prepare('UPDATE app_extensions SET last_error=?,updated_at=? WHERE id=?')
              .run(
                (error instanceof Error ? error.message : 'Validation failed').slice(0, 2000),
                time(),
                row.id,
              );
            this.changed(row.id);
            this.collect(this.row(row.id));
            throw error;
          }
        } else if (op.action === 'test') {
          if (row.status !== 'enabled') throw Error('Enable/reload this extension before testing');
          const tested = await this.worker(
            path.join(this.folder(row, fixed?.hash ?? row.active_hash), 'index.ts'),
            op.tool,
            op.arguments,
            signal,
          );
          assert();
          value = {
            id: row.id,
            revision: fixed?.revision ?? row.revision,
            activeHash: fixed?.hash ?? row.active_hash,
            tool: op.tool,
            result: tested.result,
          };
        } else if (op.action === 'rollback') {
          if (!row.previous_hash) throw Error('No previous working revision is available');
          const previous = await this.worker(
            path.join(this.folder(row, row.previous_hash), 'index.ts'),
            undefined,
            undefined,
            signal,
          );
          assert();
          this.store.db
            .prepare(
              "UPDATE app_extensions SET active_hash=?,previous_hash=?,tools_json=?,status='enabled',revision=revision+1,last_error=NULL,updated_at=? WHERE id=?",
            )
            .run(
              row.previous_hash,
              row.active_hash,
              JSON.stringify(previous.tools),
              time(),
              row.id,
            );
          effectCommitted = true;
          value = this.inspect(row.id);
        } else if (op.action === 'disable') {
          assert();
          this.store.db
            .prepare(
              "UPDATE app_extensions SET status='disabled',revision=revision+1,updated_at=? WHERE id=?",
            )
            .run(time(), row.id);
          effectCommitted = true;
          value = this.inspect(row.id);
        } else if (op.action === 'share') {
          const recipient = this.store.agent(op.agentId);
          if (recipient.role !== 'minion' || recipient.status !== 'active')
            throw Error('Select an active Minion');
          const tools = JSON.parse(row.tools_json) as Tool[];
          if (op.tools.some((name) => !tools.some((t) => t.name === name)))
            throw Error('Select tools from this extension’s current revision');
          assert();
          this.store.db
            .prepare(
              'INSERT INTO app_extension_grants VALUES(?,?,?,?) ON CONFLICT(extension_id,agent_id) DO UPDATE SET tools_json=excluded.tools_json,status=excluded.status',
            )
            .run(row.id, recipient.id, JSON.stringify(op.tools), op.enabled ? 'active' : 'revoked');
          effectCommitted = true;
          value = { id: row.id, agentId: recipient.id, tools: op.tools, enabled: op.enabled };
        } else throw new AppError(400, 'Unsupported extension operation');
        this.changed(row.id);
      }
      assert();
      this.store.db
        .prepare(
          "UPDATE app_extension_operations SET status='succeeded',result_json=? WHERE request_key=?",
        )
        .run(JSON.stringify(value), requestKey);
      return value;
    } catch (error) {
      const terminalStatus = effectCommitted ? 'interrupted' : 'failed';
      this.store.db
        .prepare(
          'UPDATE app_extension_operations SET status=?,result_json=? WHERE request_key=?',
        )
        .run(
          terminalStatus,
          JSON.stringify({
            error: (error instanceof Error ? error.message : 'Extension operation failed').slice(
              0,
              2000,
            ),
          }),
          requestKey,
        );
      throw error;
    }
  }
  async fromRun(run: AppRun, op: ExtensionAction, key: string, signal?: AbortSignal) {
    const assert = () => {
      this.store.claims.assertWorker(run.id);
      if (
        this.store.run(run.id).status !== 'running' ||
        this.store.agent(run.agentId).status !== 'active'
      )
        throw new AppError(403, 'This extension context ended');
    };
    assert();
    const owner =
      this.store.agent(run.agentId).role === 'companion' &&
      run.origin === 'owner' &&
      this.store.thread(run.threadId).kind === 'main';
    if (!owner) {
      if (op.action === 'list') return this.catalog(run.agentId);
      if (!('id' in op))
        throw new AppError(
          403,
          'Creating and managing extensions belongs to the live Companion chat',
        );
      const companion = this.store.agent(run.agentId).role === 'companion';
      const allowed = companion
        ? (JSON.parse(this.row(op.id).tools_json) as Tool[]).map((t) => t.name)
        : this.allowed(op.id, run.agentId);
      if (op.action !== 'test' || !allowed.includes(op.tool))
        throw new AppError(403, 'This Minion has no current grant for that extension tool');
      const selected = this.row(op.id);
      if (selected.status !== 'enabled' || !selected.active_hash)
        throw new AppError(409, 'This extension is not enabled');
      const existing = this.store.db
        .prepare(
          'SELECT content_hash,revision FROM app_extension_loads WHERE run_id=? AND extension_id=?',
        )
        .get(run.id, op.id) as { content_hash: string; revision: number } | undefined;
      const fixed = {
        hash: existing?.content_hash ?? selected.active_hash,
        revision: existing?.revision ?? selected.revision,
      };
      if (!existing)
        this.loaded(run, [
          {
            id: op.id,
            hash: fixed.hash,
            revision: fixed.revision,
            entry: path.join(this.folder(selected, fixed.hash), 'index.ts'),
          },
        ]);
      const value = await this.perform(
        'run:' + run.id,
        key,
        op,
        () => {
          assert();
          if (
            (!companion && !this.allowed(op.id, run.agentId).includes(op.tool)) ||
            this.row(op.id).status !== 'enabled'
          )
            throw new AppError(403, 'Extension access was revoked');
        },
        signal,
        fixed,
      );
      return value;
    }
    return this.perform('run:' + run.id, key, op, assert, signal);
  }
  close() {
    for (const stop of this.workers.values()) stop();
    this.workers.clear();
  }
}
