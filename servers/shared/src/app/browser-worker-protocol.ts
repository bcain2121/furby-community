import net from 'node:net';
import { z } from 'zod';

/**
 * Validates and returns a canonical RFC 6454 / WHATWG ASCII HTTPS origin (`https://host[:port]`)
 * with no path, query, fragment, or userinfo.
 */
export function parseTrustedAsciiHttpsOrigin(raw: string): string {
  if (typeof raw !== 'string' || raw.length < 8 || raw.length > 255) {
    throw new Error('Supply a canonical ASCII HTTPS origin');
  }
  if (!/^https:\/\/[!-~]+$/.test(raw)) {
    throw new Error('Supply a canonical ASCII HTTPS origin');
  }
  const authority = raw.slice('https://'.length);
  if (
    authority.includes('/') ||
    authority.includes('?') ||
    authority.includes('#') ||
    authority.includes('@')
  ) {
    throw new Error('Supply a canonical ASCII HTTPS origin');
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('Supply a canonical ASCII HTTPS origin');
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    !parsed.hostname ||
    parsed.pathname !== '/' ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
    parsed.origin !== raw
  ) {
    throw new Error('Supply a canonical ASCII HTTPS origin');
  }
  return parsed.origin;
}

export function deriveTrustedAsciiHttpsOriginFromUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Browser URL is not a valid HTTPS URL');
  }
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '' || !parsed.hostname) {
    throw new Error('Browser URL must use HTTPS without credentials');
  }
  return parseTrustedAsciiHttpsOrigin(parsed.origin);
}

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale 100.64.0.0/10
  if (a >= 224) return true; // multicast / reserved
  return false;
}

export function isBlockedInternalBrowserHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/\.$/, '');
  if (!h) return true;
  if (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h.endsWith('.local') ||
    h.endsWith('.internal') ||
    h.endsWith('.ts.net') ||
    h === 'metadata.google.internal'
  ) {
    return true;
  }
  const bare = h.startsWith('[') && h.endsWith(']') ? h.slice(1, -1) : h;
  const ipVer = net.isIP(bare);
  if (ipVer === 4) {
    return isBlockedIpv4(bare);
  }
  if (ipVer === 6) {
    const norm = bare.toLowerCase();
    if (norm === '::' || norm === '::1') return true;
    if (norm.startsWith('fe8') || norm.startsWith('fe9') || norm.startsWith('fea') || norm.startsWith('feb')) {
      return true;
    }
    if (norm.startsWith('fc') || norm.startsWith('fd') || norm.startsWith('ff')) return true;
    if (norm.startsWith('::ffff:')) {
      const v4 = norm.slice('::ffff:'.length);
      if (net.isIP(v4) === 4) return isBlockedIpv4(v4);
      return true;
    }
  }
  return false;
}

export function assertAllowedBrowserOrigin(
  rawUrlOrOrigin: string,
  allowedLocalFixtureOrigins?: ReadonlySet<string>,
): string {
  const origin = rawUrlOrOrigin.includes('/', 'https://'.length)
    ? deriveTrustedAsciiHttpsOriginFromUrl(rawUrlOrOrigin)
    : parseTrustedAsciiHttpsOrigin(rawUrlOrOrigin);
  if (allowedLocalFixtureOrigins?.has(origin.toLowerCase())) {
    return origin;
  }
  const parsed = new URL(origin);
  if (isBlockedInternalBrowserHost(parsed.hostname)) {
    throw new Error('Browser cannot access host, loopback, or internal network addresses');
  }
  return origin;
}

const page = z.object({
  url: z.string().max(4096),
  title: z.string().max(300),
  width: z.literal(1200),
  height: z.literal(800),
  pageId: z.uuid().optional(),
  frameId: z.uuid().optional(),
  frameValid: z.boolean().optional(),
  origin: z.string().max(255).optional(),
  text: z.string().max(10_000).optional(),
  jpeg: z
    .string()
    .max(4 * 1024 * 1024)
    .optional(),
  controls: z
    .array(z.object({ label: z.string().max(160), x: z.number(), y: z.number() }))
    .max(60)
    .optional(),
});
export type BrowserPage = z.infer<typeof page>;

// Worker error strings are deliberately stripped. Only fixed public errors reach callers/logs.
export const browserWorkerMessage = z.union([
  z.object({ ready: z.boolean(), agentPolicy: z.literal('prepare-v1').optional() }),
  z.object({ closed: z.literal(true) }),
  z.object({ id: z.uuid(), ok: z.literal(true), result: page }),
  z.object({
    id: z.uuid(),
    ok: z.literal(false),
    code: z.enum(['frame_changed', 'owner_control_required', 'lease_stale', 'viewport_refused']).optional(),
  }),
]);
