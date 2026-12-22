import type Database from 'better-sqlite3';
import { EnvironmentKey } from './environment-key.js';

/** Pure diagnostics redaction: no dotenv/config load, credential creation, logging or model invocation. */
export function debugRedactor(
  db: Database.Database,
  root: string,
  installationId: string,
  environment: NodeJS.ProcessEnv = {},
) {
  const values = Object.entries(environment)
    .filter(
      ([name, value]) =>
        /token|secret|password|authorization|api.?key/iu.test(name) && value && value.length >= 8,
    )
    .map(([, value]) => value!);
  const exists = !!db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='app_environment_entries'")
    .get();
  const rows = exists
    ? (db
        .prepare(
          "SELECT id,agent_id,name,revision,sealed FROM app_environment_entries WHERE status='saved' AND sealed IS NOT NULL",
        )
        .all() as {
        id: string;
        agent_id: string;
        name: string;
        revision: number;
        sealed: Buffer;
      }[])
    : [];
  try {
    const key = new EnvironmentKey(root, () => true);
    for (const row of rows)
      values.push(
        key.open(
          row.sealed,
          `${installationId}:${row.agent_id}:${row.id}:${row.name}:${row.revision}`,
        ),
      );
  } catch {
    return {
      status: 'key-custody-unavailable' as const,
      withheld: true,
      redact: (_text: string) =>
        '[Content withheld: restore service-key custody to inspect private text]',
    };
  }
  const patterns = [
    ...new Set(
      values.flatMap((value) => [
        value,
        encodeURIComponent(value),
        Buffer.from(value).toString('base64'),
      ]),
    ),
  ]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  // A single pass never re-redacts its own markers when a short saved value also occurs inside them.
  const literal = (text: string) => {
    let result = '';
    let offset = 0;
    while (offset < text.length) {
      let at = -1;
      let matched = '';
      for (const value of patterns) {
        const next = text.indexOf(value, offset);
        if (next >= 0 && (at < 0 || next < at)) {
          at = next;
          matched = value;
        }
      }
      if (at < 0) return result + text.slice(offset);
      result += text.slice(offset, at) + '[protected key]';
      offset = at + matched.length;
    }
    return result;
  };
  return {
    status: 'known-patterns-and-current-keys' as const,
    withheld: false,
    redact: (text: string) =>
      literal(
        text
          .replace(/https?:\/\/[^\s<>"']+/giu, (url) =>
            /[?#&](?:code|state|access_token|id_token|refresh_token|code_verifier|client_secret|device_code|user_code|code_challenge)=/iu.test(
              url,
            )
              ? '[protected sign-in URL]'
              : url,
          )
          .replace(/(?:^|\n)[!/]mcp(?:@[^\s]+)?\s+auth[^\n]*/giu, '[protected sign-in input]')
          .replace(/Bearer\s+[^\s"']+/giu, 'Bearer [protected key]')
          .replace(/\bsk-[A-Za-z0-9_-]{12,}/gu, '[protected key]'),
      ),
  };
}
