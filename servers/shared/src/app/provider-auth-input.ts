import { AppError } from './errors.js';

export interface CallbackExpectation {
  origin: string;
  path: string;
  state: string;
}
const local = (url: URL) =>
  url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
export function providerAuthUrl(raw: string, allowLoopback = false) {
  if (Buffer.byteLength(raw) > 3000)
    throw new AppError(422, 'This provider sign-in URL is unsupported');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new AppError(422, 'This provider sign-in URL is unsupported');
  }
  if (
    (url.protocol !== 'https:' && !(allowLoopback && local(url))) ||
    url.username ||
    url.password ||
    url.hash
  )
    throw new AppError(422, 'This provider sign-in URL is unsupported');
  for (const key of ['code', 'access_token', 'refresh_token', 'code_verifier', 'client_secret'])
    if (url.searchParams.has(key))
      throw new AppError(422, 'This provider sign-in URL is unsupported');
  return url;
}
export function providerCallbackExpectation(
  raw: string,
  allowLoopback = false,
): CallbackExpectation | undefined {
  const url = providerAuthUrl(raw, allowLoopback);
  const state = url.searchParams.get('state');
  const redirect = url.searchParams.get('redirect_uri');
  if (!state && !redirect) return undefined;
  if (
    !state ||
    state.length > 512 ||
    !redirect ||
    url.searchParams.getAll('state').length !== 1 ||
    url.searchParams.getAll('redirect_uri').length !== 1 ||
    !url.searchParams.get('code_challenge') ||
    url.searchParams.get('code_challenge_method') !== 'S256'
  )
    throw new AppError(
      422,
      'This browser method does not expose the required state and PKCE checks. Use a supported device-code method.',
    );
  let target: URL;
  try {
    target = new URL(redirect);
  } catch {
    throw new AppError(422, 'This provider callback is unsupported');
  }
  if (
    (target.protocol !== 'https:' && !local(target)) ||
    target.username ||
    target.password ||
    target.hash ||
    target.search
  )
    throw new AppError(422, 'This provider callback is unsupported');
  return { origin: target.origin, path: target.pathname, state };
}
export function validateProviderCallback(raw: string, expected: CallbackExpectation | undefined) {
  if (!expected)
    throw new AppError(
      422,
      'Manual callback entry is unavailable for this method. Use a supported device-code method.',
    );
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new AppError(
      400,
      'Paste the complete callback URL from this sign-in, including its state.',
    );
  }
  if (
    url.origin !== expected.origin ||
    url.pathname !== expected.path ||
    url.username ||
    url.password ||
    url.hash ||
    url.searchParams.getAll('state').length !== 1 ||
    url.searchParams.get('state') !== expected.state ||
    url.searchParams.getAll('code').length !== 1 ||
    !url.searchParams.get('code') ||
    url.searchParams.has('error')
  )
    throw new AppError(
      400,
      'The callback does not match this sign-in. Use its complete, current callback URL.',
    );
  return url.toString();
}
