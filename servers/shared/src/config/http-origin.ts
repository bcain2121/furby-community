/** An operator-selected origin, never inferred from Host or forwarded request headers. */
export function normalizePublicOrigin(value: string): string {
  const url = new URL(value.trim());
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/' ||
    !url.hostname ||
    url.port === '0'
  )
    throw Error('Use an HTTPS server origin without a path, credentials, query or fragment');
  if (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    throw Error('Use the selected public HTTPS hostname');
  return url.origin;
}
