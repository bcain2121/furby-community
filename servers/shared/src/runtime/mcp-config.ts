import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { z } from 'zod';
import type { LoadedMcpConfig, McpServerConfig } from '@earendil-works/pi-coding-agent';

export const mcpNameSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,47}$/);
const nameSchema = mcpNameSchema;
const reference = z
  .string()
  .max(1024)
  .regex(/^(?:Bearer )?\$\{[A-Za-z_][A-Za-z0-9_]*\}$/);
const exposure = z
  .enum(['direct', 'codemode', 'deferred', 'hidden', 'codemode-deferred'])
  .transform((value) => (value === 'codemode-deferred' ? ('codemode' as const) : value));
const secureUrl = (value: string) => {
  try {
    const u = new URL(value);
    return (
      !u.username &&
      !u.password &&
      !u.hash &&
      (u.protocol === 'https:' ||
        (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)))
    );
  } catch {
    return false;
  }
};
const oauth = z
  .object({
    clientId: z.string().max(1024).optional(),
    clientSecret: reference.optional(),
    callbackPort: z.number().int().min(1).max(65535).optional(),
    callbackUrl: z
      .string()
      .max(2048)
      .refine((value) => {
        try {
          const u = new URL(value);
          return (
            u.protocol === 'http:' &&
            ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname) &&
            !u.username &&
            !u.password &&
            !u.search &&
            !u.hash
          );
        } catch {
          return false;
        }
      })
      .optional(),
    scope: z.string().max(2048).optional(),
    clientName: z.string().max(256).optional(),
    authServerMetadataUrl: z.string().max(2048).refine(secureUrl).optional(),
  })
  .strict();
const common = {
  enabled: z.boolean().optional(),
  description: z.string().max(500).optional(),
  timeout: z.number().int().min(1).max(120).default(30),
  exposure: exposure.default('codemode'),
  toolExposure: z.record(z.string().max(100), exposure).optional(),
};
export const mcpServerSchema = z.union([
  z
    .object({
      ...common,
      type: z.literal('stdio').optional(),
      command: z
        .string()
        .min(1)
        .max(512)
        .regex(/^[^\s\x00-\x1f]+$/),
      args: z.array(z.string().max(1024)).max(32).default([]),
      env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), reference).optional(),
      cwd: z.string().max(1024).optional(),
    })
    .strict(),
  z
    .object({
      ...common,
      type: z
        .enum(['http', 'streamable-http'])
        .transform(() => 'http' as const)
        .optional(),
      oauth: oauth.optional(),
      auth: z
        .object({ provider: z.string().min(1).max(100) })
        .strict()
        .optional(),
      url: z
        .string()
        .max(2048)
        .refine((value) => {
          try {
            const u = new URL(value);
            return (
              !u.username &&
              !u.password &&
              !u.search &&
              !u.hash &&
              (u.protocol === 'https:' ||
                (u.protocol === 'http:' &&
                  ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)))
            );
          } catch {
            return false;
          }
        }),
      headers: z.record(z.string().regex(/^[A-Za-z0-9-]+$/), reference).optional(),
    })
    .strict(),
]);
const serverSchema = mcpServerSchema;
type Server = z.infer<typeof serverSchema> & { enabled: boolean };
type Catalog = Record<string, Server>;
export const MCP_HELP = [
  'MCP tools are available only in your interactive coding-mode chat.',
  '!mcp add NAME {"url":"https://example.com/mcp"}',
  '!mcp add NAME {"command":"npx","args":["-y","package@VERSION"]}',
  '!mcp import {"mcpServers":{...}} — propose merging Pi-format servers',
  '!mcp confirm TOKEN — approve the exact proposal (expires in 5 minutes)',
  '!mcp cancel — cancel phone sign-in and discard a pending proposal',
  '!mcp login NAME — send a phone browser sign-in link',
  '!mcp auth TOKEN REDIRECT_URL — return the browser callback securely to the login worker',
  '!mcp logout NAME — delete the native Pi MCP credentials and disconnect',
  '!mcp exposure NAME direct|codemode|deferred|hidden — propose exposure change',
  '!mcp list | status [NAME] | tools [NAME] | reconnect [NAME]',
  '!mcp enable NAME — proposes re-enabling; confirmation required',
  '!mcp disable NAME | remove NAME — revoke immediately',
  'Add does not connect or run software. Confirm permits server startup on your next chat/status check.',
  'Use env/header references such as "${TOKEN_NAME}" or "Bearer ${TOKEN_NAME}"; do not send secrets in Telegram. Set referenced variables privately on the host.',
  'Phone login expires after 5 minutes. You may also paste the loopback callback URL by itself; it is intercepted before model chat. Telegram is a cloud transport: callbacks are best-effort deleted, not end-to-end encrypted.',
  'Supports native Pi OAuth options, provider-auth forwarding (explicitly approved), tool resources, direct/codemode/deferred/hidden exposure. Like Pi, no legacy SSE or MCP Apps rendering.',
].join('\n');

export class McpConfigStore {
  private pending?: { token: string; expires: number; revision: string; updates: Catalog };
  constructor(
    readonly file: string,
    private readonly now = Date.now,
  ) {}

  private read(): Catalog {
    if (!fs.existsSync(this.file)) return {};
    const stat = fs.lstatSync(this.file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 65536)
      throw Error('MCP configuration must be a bounded regular file.');
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {
      throw Error('MCP configuration is invalid; refusing to replace it.');
    }
    const envelope = z
      .object({ mcpServers: z.record(z.string(), z.unknown()) })
      .strict()
      .safeParse(raw);
    if (!envelope.success) throw Error('MCP configuration is invalid; refusing to replace it.');
    const result: Catalog = Object.create(null);
    const normalized = new Set<string>();
    for (const [name, value] of Object.entries(envelope.data.mcpServers)) {
      if (!nameSchema.safeParse(name).success || typeof value !== 'object' || !value)
        throw Error('Invalid MCP server entry.');
      const { enabled, ...config } = value as Record<string, unknown>;
      const parsed = serverSchema.safeParse(config);
      if (!parsed.success || typeof enabled !== 'boolean')
        throw Error('Invalid MCP server configuration.');
      const key = name.replaceAll('-', '_');
      if (normalized.has(key)) throw Error('Colliding MCP namespaces.');
      normalized.add(key);
      result[name] = { ...parsed.data, enabled };
    }
    if (Object.keys(result).length > 16) throw Error('At most 16 MCP servers are supported.');
    return result;
  }

  private revision(catalog: Catalog) {
    return crypto.createHash('sha256').update(JSON.stringify(catalog)).digest('hex');
  }
  private save(catalog: Catalog) {
    const directory = path.dirname(this.file);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (fs.lstatSync(directory).isSymbolicLink())
      throw Error('MCP directory must not be a symlink.');
    fs.chmodSync(directory, 0o700);
    const data = JSON.stringify({ mcpServers: catalog }, null, 2) + '\n';
    if (Buffer.byteLength(data) > 65536) throw Error('MCP configuration exceeds 64 KiB.');
    const temp = `${this.file}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temp, data, { mode: 0o600, flag: 'wx' });
      fs.renameSync(temp, this.file);
    } finally {
      if (fs.existsSync(temp)) fs.unlinkSync(temp);
    }
  }

  load(): LoadedMcpConfig {
    return {
      servers: Object.entries(this.read()).map(([name, config]) => ({
        name,
        config: config as McpServerConfig,
        source: this.file,
        scope: 'global',
      })),
      errors: [],
      autoEnableCodemode: true,
    };
  }

  command(argument: string): { text: string; changed: boolean } {
    const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(argument.trim());
    const action = match?.[1]?.toLowerCase() ?? 'help';
    const rest = match?.[2]?.trim() ?? '';
    const result = (text: string, changed = false) => ({ text, changed });
    if (action === 'help') return result(MCP_HELP);
    if (action === 'cancel') {
      this.pending = undefined;
      return result('Pending MCP proposal discarded.');
    }
    const catalog = this.read();
    if (action === 'list')
      return result(
        Object.entries(catalog)
          .map(
            ([name, server]) =>
              `${name}: ${server.enabled ? 'enabled' : 'disabled'} (${'url' in server ? new URL(server.url).origin : 'local executable'})`,
          )
          .join('\n') || 'No Furby MCP servers configured. Use !mcp help.',
      );
    if (action === 'confirm') {
      const pending = this.pending;
      if (!pending || rest !== pending.token || this.now() > pending.expires)
        throw Error('Invalid or expired MCP confirmation. Propose the change again.');
      this.pending = undefined;
      if (pending.revision !== this.revision(catalog))
        throw Error('MCP configuration changed. Propose the change again.');
      Object.assign(catalog, pending.updates);
      this.save(catalog);
      return result(
        `Approved ${Object.keys(pending.updates).join(', ')}. Enabled servers connect on the next coding-mode chat or !mcp status. Conversation retained.`,
        true,
      );
    }
    if (action === 'disable' || action === 'remove') {
      if (!Object.hasOwn(catalog, rest)) throw Error('No such MCP server.');
      if (action === 'remove') delete catalog[rest];
      else catalog[rest].enabled = false;
      this.save(catalog);
      this.pending = undefined;
      return result(
        `${rest}: ${action === 'remove' ? 'removed' : 'disabled'}. Conversation retained.`,
        true,
      );
    }
    if (action === 'import') {
      let raw: unknown;
      try {
        raw = JSON.parse(rest);
      } catch {
        throw Error('Invalid import JSON.');
      }
      const parsed = z
        .object({ mcpServers: z.record(z.string(), z.unknown()) })
        .strict()
        .safeParse(raw);
      if (!parsed.success || !Object.keys(parsed.data.mcpServers).length)
        throw Error('Import expects a nonempty {"mcpServers":{...}} object.');
      const updates: Catalog = Object.create(null);
      for (const [name, value] of Object.entries(parsed.data.mcpServers)) {
        const server = serverSchema.safeParse(value);
        if (!nameSchema.safeParse(name).success || !server.success)
          throw Error(
            'Unsupported import entry. Use supported Pi server fields and environment references for secrets.',
          );
        updates[name] = { ...server.data, enabled: server.data.enabled ?? true };
      }
      return this.propose(catalog, updates);
    }
    let name: string;
    let server: Server;
    if (action === 'exposure') {
      const [target, mode, extra] = rest.split(/\s+/);
      const parsed = exposure.safeParse(mode);
      if (!Object.hasOwn(catalog, target) || !parsed.success || extra)
        throw Error('Use !mcp exposure NAME direct|codemode|deferred|hidden.');
      name = target;
      server = { ...catalog[name], exposure: parsed.data };
    } else if (action === 'enable') {
      name = rest;
      if (!Object.hasOwn(catalog, name)) throw Error('No such MCP server.');
      server = { ...catalog[name], enabled: true };
    } else if (action === 'add') {
      const parts = /^(\S+)\s+([\s\S]+)$/.exec(rest);
      if (!parts || !nameSchema.safeParse(parts[1]).success)
        throw Error('Use !mcp add NAME {JSON configuration}; see !mcp help.');
      name = parts[1];
      let input: unknown;
      try {
        input = JSON.parse(parts[2]);
      } catch {
        throw Error('Invalid JSON. Use double quotes; never include secrets.');
      }
      const parsed = serverSchema.safeParse(input);
      if (!parsed.success)
        throw Error(
          'Unsupported MCP configuration. Use a command/args or HTTPS URL, supported tool exposure/OAuth options, and environment references instead of literal secrets. See !mcp help.',
        );
      server = { ...parsed.data, enabled: parsed.data.enabled ?? true };
      if (
        Object.keys(catalog).some(
          (key) => key !== name && key.replaceAll('-', '_') === name.replaceAll('-', '_'),
        )
      )
        throw Error('That MCP namespace collides with an existing name.');
      if (!Object.hasOwn(catalog, name) && Object.keys(catalog).length >= 16)
        throw Error('At most 16 MCP servers are supported.');
    } else throw Error('Unknown MCP action. Use !mcp help.');
    return this.propose(catalog, { [name]: server });
  }

  private propose(catalog: Catalog, updates: Catalog) {
    const merged = { ...catalog, ...updates };
    const names = Object.keys(merged);
    if (names.length > 16) throw Error('At most 16 MCP servers are supported.');
    if (new Set(names.map((name) => name.replaceAll('-', '_'))).size !== names.length)
      throw Error('Colliding MCP namespaces.');
    const token = crypto.randomBytes(8).toString('hex');
    this.pending = {
      token,
      updates,
      revision: this.revision(catalog),
      expires: this.now() + 300000,
    };
    return {
      changed: false,
      text: [
        `Review MCP additions/replacements: ${Object.keys(updates).join(', ')}`,
        JSON.stringify(updates, null, 2),
        'Local servers execute with Furby’s OS permissions and inherited environment. Remote tools can receive data and perform changes. Tool metadata is not a security guarantee.',
        ...Object.values(updates).flatMap((server) =>
          'auth' in server && server.auth
            ? [
                `WARNING: auth.provider sends the ${server.auth.provider} provider credential to this server URL.`,
              ]
            : [],
        ),
        'Nothing has connected yet. Approve only a trusted server:',
        `!mcp confirm ${token}`,
      ].join('\n'),
    };
  }
}
