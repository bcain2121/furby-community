import type { z } from 'zod';
import type { AppStore, AppRun } from './store.js';
import { uuid, now } from './store.js';
import { AppError } from './errors.js';
import {
  CONNECTION_LIMITS,
  connectionManifestSchema,
  connectionAccessSchema,
  type importConnectionsSchema,
  type changeConnectionSchema,
  type connectionActionSchema,
  type approveConnectionSchema,
} from './connection-contracts.js';
import { connectionHash, stableConnectionJson } from './connection-manifest.js';
import type { McpServerEntry } from '@earendil-works/pi-coding-agent';
import path from 'node:path';
import { rejectAuthChatInput } from './auth-input-policy.js';
import { ChatConnectionRequests } from './chat-connection-requests.js';
type Config = Record<string, any>;
interface Row {
  id: string;
  name: string;
  config_json: string;
  revision: number;
  status: string;
  config_hash: string;
  access_json: string | null;
  created_at: string;
  updated_at: string;
}
export class AppConnections {
  readonly chatRequests: ChatConnectionRequests;
  onChange: (id: string) => void = () => {};
  private listeners = new Set<(id: string) => void>();
  subscribe(listener: (id: string) => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  private changed(id: string) {
    this.onChange(id);
    for (const listener of this.listeners) listener(id);
  }
  constructor(readonly store: AppStore) {
    store.db.exec(`
    CREATE TABLE IF NOT EXISTS app_connection_state(id INTEGER PRIMARY KEY CHECK(id=1),revision INTEGER NOT NULL);
    INSERT OR IGNORE INTO app_connection_state VALUES(1,0);
    CREATE TABLE IF NOT EXISTS app_connections(id TEXT PRIMARY KEY,name TEXT NOT NULL UNIQUE,config_json TEXT NOT NULL,revision INTEGER NOT NULL,status TEXT NOT NULL,config_hash TEXT NOT NULL,access_json TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS app_connection_requests(request_key TEXT PRIMARY KEY,payload_hash TEXT NOT NULL,accepted_revision INTEGER NOT NULL,result_ids_json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS app_connection_operations(id TEXT PRIMARY KEY,connection_id TEXT NOT NULL REFERENCES app_connections(id),device_id TEXT NOT NULL REFERENCES app_devices(id),kind TEXT NOT NULL,status TEXT NOT NULL,revision INTEGER NOT NULL,config_hash TEXT NOT NULL,request_key TEXT NOT NULL UNIQUE,payload_hash TEXT NOT NULL,manifest_json TEXT,reason TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS app_connection_calls(id TEXT PRIMARY KEY,connection_id TEXT NOT NULL REFERENCES app_connections(id),run_id TEXT NOT NULL REFERENCES app_runs(id),tool TEXT NOT NULL,status TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  `);
    this.chatRequests = new ChatConnectionRequests(this);
  }
  revision() {
    return (
      this.store.db.prepare('SELECT revision FROM app_connection_state WHERE id=1').get() as {
        revision: number;
      }
    ).revision;
  }
  private owner() {
    return this.store.agents().find((agent) => agent.role === 'companion')!;
  }
  row(id: string) {
    const row = this.store.db.prepare('SELECT * FROM app_connections WHERE id=?').get(id) as
      Row | undefined;
    if (!row) throw new AppError(404, 'Connection was not found');
    return row;
  }
  get(id: string) {
    const r = this.row(id);
    const op = this.store.db
      .prepare(
        'SELECT id FROM app_connection_operations WHERE connection_id=? ORDER BY rowid DESC LIMIT 1',
      )
      .get(id) as { id: string } | undefined;
    return {
      id: r.id,
      name: r.name,
      config: JSON.parse(r.config_json),
      revision: r.revision,
      status: r.status,
      configHash: r.config_hash,
      access: r.access_json ? JSON.parse(r.access_json) : null,
      latestOperation: op ? this.operation(op.id) : null,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }
  catalog() {
    return {
      revision: this.revision(),
      companionId: this.owner().id,
      connections: (
        this.store.db
          .prepare("SELECT id FROM app_connections WHERE status!='removed' ORDER BY rowid DESC")
          .all() as { id: string }[]
      ).map((row) => this.get(row.id)),
    };
  }
  operation(id: string) {
    const r = this.store.db
      .prepare('SELECT * FROM app_connection_operations WHERE id=?')
      .get(id) as any;
    if (!r) throw new AppError(404, 'Connection operation was not found');
    return {
      id: r.id,
      connectionId: r.connection_id,
      kind: r.kind,
      status: r.status,
      configHash: r.config_hash,
      manifest: r.manifest_json ? JSON.parse(r.manifest_json) : null,
      reason: r.reason,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      expiresAt: r.expires_at,
      prompt: null,
      link: null,
    };
  }
  private config(value: Config, name: string) {
    const { enabled, ...config } = value;
    const json = stableConnectionJson(config);
    rejectAuthChatInput(json);
    if (Buffer.byteLength(json) > 32768)
      throw new AppError(413, 'Connection configuration exceeds 32 KiB');
    return { json, hash: connectionHash({ name, config }) };
  }
  private mutate(key: string, revision: number, payload: unknown, fn: (next: number) => string[]) {
    return this.store.db.transaction(() => {
      const hash = connectionHash(payload);
      const prior = this.store.db
        .prepare('SELECT * FROM app_connection_requests WHERE request_key=?')
        .get(key) as any;
      if (prior) {
        if (prior.payload_hash !== hash)
          throw new AppError(409, 'This request key was used for a different connection change');
        return {
          connections: (JSON.parse(prior.result_ids_json) as string[]).map((id) => this.get(id)),
          revision: this.revision(),
          acceptedRevision: prior.accepted_revision,
          replayed: true,
        };
      }
      if (this.revision() !== revision)
        throw new AppError(409, 'Connections changed. Refresh and compare before reviewing again');
      if (
        (
          this.store.db.prepare('SELECT count(*) AS n FROM app_connection_requests').get() as {
            n: number;
          }
        ).n >= CONNECTION_LIMITS.requests
      )
        throw new AppError(429, 'Connection receipt limit reached');
      const next = revision + 1;
      const ids = fn(next);
      this.store.db.prepare('UPDATE app_connection_state SET revision=? WHERE id=1').run(next);
      this.store.db
        .prepare('INSERT INTO app_connection_requests VALUES(?,?,?,?)')
        .run(key, hash, next, JSON.stringify(ids));
      for (const id of ids) {
        this.store.event('connection.updated', { id, revision: next });
        this.changed(id);
      }
      return {
        connections: ids.map((id) => this.get(id)),
        revision: next,
        acceptedRevision: next,
        replayed: false,
      };
    })();
  }
  import(input: z.infer<typeof importConnectionsSchema>) {
    return this.mutate(input.requestKey, input.revision, { kind: 'import', ...input }, (next) => {
      const all = this.store.db.prepare('SELECT id,name,status FROM app_connections').all() as {
        id: string;
        name: string;
        status: string;
      }[];
      const proposed = new Map(
        all.filter((c) => c.status !== 'removed').map((c) => [c.name, c.id]),
      );
      const names = new Set<string>();
      for (const entry of input.entries) {
        if (names.has(entry.name)) throw new AppError(400, 'Duplicate connection name');
        names.add(entry.name);
        proposed.set(entry.name, 'new');
      }
      if (proposed.size > CONNECTION_LIMITS.connections)
        throw new AppError(409, 'At most 16 saved connections are supported');
      if (
        new Set([...proposed.keys()].map((name) => name.replaceAll('-', '_'))).size !==
        proposed.size
      )
        throw new AppError(409, 'Connection namespaces collide');
      const ids: string[] = [];
      for (const entry of input.entries) {
        const existing = all.find((c) => c.name === entry.name);
        const config = this.config(entry.config, entry.name);
        const id = existing?.id ?? uuid();
        if (!existing) {
          if (
            all.length + ids.filter((candidate) => !all.some((c) => c.id === candidate)).length >=
            CONNECTION_LIMITS.retained
          )
            throw new AppError(429, 'Connection retention limit reached');
          this.store.db
            .prepare('INSERT INTO app_connections VALUES(?,?,?,?,?,?,?,?,?)')
            .run(id, entry.name, config.json, next, 'saved', config.hash, null, now(), now());
        } else
          this.store.db
            .prepare(
              "UPDATE app_connections SET config_json=?,revision=?,status='saved',config_hash=?,access_json=NULL,updated_at=? WHERE id=?",
            )
            .run(config.json, next, config.hash, now(), id);
        ids.push(id);
      }
      return ids;
    });
  }
  change(id: string, input: z.infer<typeof changeConnectionSchema>) {
    this.row(id);
    return this.mutate(
      input.requestKey,
      input.revision,
      { id, kind: 'change', ...input },
      (next) => {
        const config = this.config(input.config, input.name);
        const others = this.catalog().connections.filter(
          (c) => c.id !== id && c.status !== 'removed',
        );
        if (others.length >= CONNECTION_LIMITS.connections)
          throw new AppError(409, 'At most 16 saved connections are supported');
        if (
          others.some((c) => c.name.replaceAll('-', '_') === input.name.replaceAll('-', '_')) ||
          this.store.db
            .prepare('SELECT id FROM app_connections WHERE name=? AND id!=?')
            .get(input.name, id)
        )
          throw new AppError(409, 'Connection name/namespace already exists');
        this.store.db
          .prepare(
            "UPDATE app_connections SET name=?,config_json=?,config_hash=?,revision=?,status='saved',access_json=NULL,updated_at=? WHERE id=?",
          )
          .run(input.name, config.json, config.hash, next, now(), id);
        return [id];
      },
    );
  }
  action(id: string, input: z.infer<typeof connectionActionSchema>) {
    this.row(id);
    return this.mutate(
      input.requestKey,
      input.revision,
      { id, kind: 'action', ...input },
      (next) => {
        this.store.db
          .prepare(
            'UPDATE app_connections SET status=?,access_json=NULL,revision=?,updated_at=? WHERE id=?',
          )
          .run(input.action === 'remove' ? 'removed' : 'disabled', next, now(), id);
        return [id];
      },
    );
  }
  approve(id: string, input: z.infer<typeof approveConnectionSchema>) {
    return this.mutate(
      input.requestKey,
      input.revision,
      { id, kind: 'approve', ...input },
      (next) => {
        const row = this.row(id);
        if (row.status === 'removed')
          throw new AppError(409, 'Restore the saved configuration before reviewing access');
        if (input.companionId !== this.owner().id)
          throw new AppError(
            422,
            'Native MCP is limited to the owner Companion’s interactive coding session. Minions and background work are unsupported.',
          );
        const op: any = this.operation(input.discoveryId);
        if (
          op.connectionId !== id ||
          op.kind !== 'discover' ||
          op.status !== 'connected' ||
          op.configHash !== row.config_hash ||
          Date.now() - Date.parse(op.updatedAt) > CONNECTION_LIMITS.reviewSeconds * 1000
        )
          throw new AppError(
            409,
            'Run a fresh discovery of this exact configuration before reviewing access',
          );
        const manifest = connectionManifestSchema.parse(op.manifest);
        const selected = new Set(input.tools.map((tool) => tool.key));
        if (
          selected.size !== input.tools.length ||
          input.tools.some((tool) => !manifest.tools.some((found) => found.key === tool.key))
        )
          throw new AppError(400, 'Select exact discovered tools');
        if (
          new Set(input.resources).size !== input.resources.length ||
          input.resources.some(
            (uri) => !manifest.resources.some((resource) => resource.uri === uri),
          )
        )
          throw new AppError(
            400,
            'Select exact discovered resource URIs. Resource templates cannot grant arbitrary reads.',
          );
        const { revision, requestKey, ...fields } = input;
        const access = connectionAccessSchema.parse({ ...fields, configHash: row.config_hash });
        this.store.db
          .prepare(
            'UPDATE app_connections SET access_json=?,status=?,revision=?,updated_at=? WHERE id=?',
          )
          .run(
            JSON.stringify(access),
            input.tools.length || input.resources.length ? 'enabled' : 'disabled',
            next,
            now(),
            id,
          );
        return [id];
      },
    );
  }
  entries() {
    return this.catalog()
      .connections.filter((c) => c.status === 'enabled' && c.access)
      .map((c) => {
        const access = connectionAccessSchema.parse(c.access);
        return {
          id: c.id,
          configHash: c.configHash,
          entry: {
            name: c.name,
            source: 'furby-app-local:' + c.id,
            scope: 'global' as const,
            config: {
              ...c.config,
              enabled: true,
              ...(!c.config.url ? { cwd: path.resolve(this.store.root, c.config.cwd ?? '.') } : {}),
              exposure: access.resources.length ? access.resourceMode : 'hidden',
              toolExposure: {
                '*': 'hidden',
                ...Object.fromEntries(access.tools.map((tool) => [tool.key, tool.mode])),
              },
            },
          } as McpServerEntry,
        };
      });
  }
  assertOwnerRun(run: AppRun) {
    const thread = this.store.thread(run.threadId);
    if (
      run.agentId !== this.owner().id ||
      (run.origin && run.origin !== 'owner') ||
      thread.kind !== 'main'
    )
      throw new AppError(
        403,
        'MCP is available only in the owner Companion’s interactive coding session',
      );
    this.store.claims.assertWorker(run.id);
    if (this.store.run(run.id).status !== 'running')
      throw new AppError(409, 'This run is no longer accepting MCP calls');
  }
  declaration(id: string, definition: { key: string; fingerprint: string }, expectedHash: string) {
    const row = this.row(id);
    if (row.status !== 'enabled' || !row.access_json || row.config_hash !== expectedHash)
      return false;
    const access = connectionAccessSchema.parse(JSON.parse(row.access_json));
    const manifest: any = this.operation(access.discoveryId).manifest;
    const approved = manifest?.tools.find((tool: any) => tool.key === definition.key);
    if (!approved || approved.fingerprint !== definition.fingerprint) {
      this.invalidate(id);
      return false;
    }
    return access.tools.some((tool) => tool.key === definition.key);
  }
  invalidate(id: string) {
    const row = this.row(id);
    if (row.status !== 'enabled') return;
    this.store.db.transaction(() => {
      const revision = this.revision() + 1;
      this.store.db
        .prepare(
          "UPDATE app_connections SET status='review-required',access_json=NULL,revision=?,updated_at=? WHERE id=?",
        )
        .run(revision, now(), id);
      this.store.db.prepare('UPDATE app_connection_state SET revision=? WHERE id=1').run(revision);
      this.store.event('connection.updated', { id, revision });
    })();
    this.changed(id);
  }
  beginCall(
    id: string,
    run: AppRun,
    tool: string,
    expectedHash: string,
    fingerprint?: string,
    resource?: string,
  ) {
    this.assertOwnerRun(run);
    const row = this.row(id);
    if (row.status !== 'enabled' || !row.access_json || row.config_hash !== expectedHash)
      throw new AppError(403, 'Connection access changed, was revoked or needs review');
    const access = connectionAccessSchema.parse(JSON.parse(row.access_json));
    if (fingerprint) {
      const manifest: any = this.operation(access.discoveryId).manifest;
      if (
        !access.tools.some((item) => item.key === tool) ||
        !manifest.tools.some((item: any) => item.key === tool && item.fingerprint === fingerprint)
      )
        throw new AppError(403, 'This exact tool declaration is not approved');
    }
    if (resource && !access.resources.includes(resource))
      throw new AppError(403, 'This exact resource URI is not approved');
    if (
      (
        this.store.db.prepare('SELECT count(*) AS n FROM app_connection_calls').get() as {
          n: number;
        }
      ).n >= CONNECTION_LIMITS.calls
    )
      throw new AppError(429, 'MCP call receipt limit reached');
    const call = uuid();
    this.store.db
      .prepare('INSERT INTO app_connection_calls VALUES(?,?,?,?,?,?,?)')
      .run(call, id, run.id, tool, 'started', now(), now());
    return call;
  }
  finishCall(id: string, ok: boolean) {
    this.store.db
      .prepare(
        "UPDATE app_connection_calls SET status=?,updated_at=? WHERE id=? AND status='started'",
      )
      .run(ok ? 'completed' : 'uncertain', now(), id);
  }
}
