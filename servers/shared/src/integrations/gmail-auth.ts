import crypto from 'node:crypto';
import os from 'node:os';
import { OAuth2Client, CodeChallengeMethod } from 'google-auth-library';
import { z } from 'zod';
import { googleCliAccount, googleCliClient, saveGmailCliAccount } from './google-cli.js';
import {
  providerCallbackExpectation,
  validateProviderCallback,
} from '../app/provider-auth-input.js';
import { gmailAddressSchema } from '../app/gmail-message.js';

export const GMAIL_SCOPES = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.send',
] as const;
const tokenSchema = z.object({
  access_token: z.string().min(1).max(16384),
  refresh_token: z.string().min(1).max(8192).optional(),
  scope: z.string().max(8192).optional(),
});
interface NativeGoogleOptions {
  home?: string;
  request?: typeof fetch;
  tokenUrl?: string;
  profileUrl?: string;
}
const endpoints = {
  token: 'https://oauth2.googleapis.com/token',
  profile: 'https://gmail.googleapis.com/gmail/v1/users/me/profile',
};
async function json(response: Response) {
  if (!response.ok) {
    await response.body?.cancel();
    throw Error('Google authorization did not complete');
  }
  if (!response.body) throw Error('Google authorization response was empty');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.length;
      if (size > 64 * 1024) {
        await reader.cancel();
        throw Error('Google authorization response exceeds its limit');
      }
      chunks.push(part.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally {
    reader.releaseLock();
  }
}
const requestOptions = (signal: AbortSignal) => ({
  signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
  redirect: 'error' as const,
});

/** Private, bounded control worker only. No browser is opened and no callback/token is logged. */
export class GmailAuthorization {
  private consumed = false;
  private constructor(
    readonly account: string,
    readonly authorizationUrl: string,
    private verifier: string,
    private client: { clientId: string; clientSecret: string },
    private options: NativeGoogleOptions,
  ) {}
  static async create(address: string, options: NativeGoogleOptions = {}) {
    const account = gmailAddressSchema.parse(address);
    const client = googleCliClient('gmail', options.home ?? os.homedir());
    const native = new OAuth2Client(client.clientId, client.clientSecret, 'http://localhost:1');
    const proof = await native.generateCodeVerifierAsync();
    const authorizationUrl = native.generateAuthUrl({
      access_type: 'offline',
      scope: [...GMAIL_SCOPES],
      prompt: 'consent',
      login_hint: account,
      state: crypto.randomBytes(32).toString('base64url'),
      code_challenge: proof.codeChallenge,
      code_challenge_method: CodeChallengeMethod.S256,
    });
    return new GmailAuthorization(account, authorizationUrl, proof.codeVerifier, client, options);
  }
  async exchange(callback: string, signal: AbortSignal) {
    if (this.consumed) throw Error('This Google sign-in step was already consumed');
    const expected = providerCallbackExpectation(this.authorizationUrl, true);
    const value = validateProviderCallback(callback, expected);
    const code = new URL(value).searchParams.getAll('code');
    if (code.length !== 1) throw Error('Use the complete current callback URL');
    this.consumed = true;
    const request = this.options.request ?? fetch;
    const token = tokenSchema.parse(
      await json(
        await request(this.options.tokenUrl ?? endpoints.token, {
          ...requestOptions(signal),
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            client_id: this.client.clientId,
            client_secret: this.client.clientSecret,
            grant_type: 'authorization_code',
            code: code[0],
            code_verifier: this.verifier,
            redirect_uri: 'http://localhost:1',
          }),
        }),
      ),
    );
    this.verifier = '';
    if (!token.refresh_token)
      throw Error('Google did not return a refresh credential; start a new sign-in');
    const granted = token.scope?.split(/\s+/).filter(Boolean) ?? [];
    if (
      !granted.includes('https://mail.google.com/') &&
      GMAIL_SCOPES.some((scope) => !granted.includes(scope))
    )
      throw Error('The required Gmail read/send scopes were not granted');
    const profile = await json(
      await request(this.options.profileUrl ?? endpoints.profile, {
        ...requestOptions(signal),
        method: 'GET',
        headers: { Authorization: 'Bearer ' + token.access_token },
      }),
    );
    if (gmailAddressSchema.parse(profile.emailAddress) !== this.account)
      throw Error('Google authorized a different account');
    signal.throwIfAborted();
    saveGmailCliAccount(
      this.account,
      this.client,
      token.refresh_token,
      this.options.home ?? os.homedir(),
    );
    return { account: this.account, scopes: granted };
  }
}

/** Obtain one transient token using the existing compatible CLI account slot; never import Drive tokens. */
export async function gmailAccessToken(
  address: string,
  signal: AbortSignal,
  options: NativeGoogleOptions = {},
) {
  const account = googleCliAccount('gmail', address, options.home ?? os.homedir());
  const request = options.request ?? fetch;
  const token = tokenSchema.parse(
    await json(
      await request(options.tokenUrl ?? endpoints.token, {
        ...requestOptions(signal),
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: account.oauth2.clientId,
          client_secret: account.oauth2.clientSecret,
          refresh_token: account.oauth2.refreshToken,
        }),
      }),
    ),
  );
  return token.access_token;
}
