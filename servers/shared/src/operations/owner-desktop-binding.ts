import { parseCanonicalOrigin } from '../app/desktop-gateway-policy.js';

// Checked by the worker only after manifest verification, exclusive root lock,
// state inspection and selection checks, before loading the app module. This
// identifies the exact release the operator chose; it is not a client secret.
export function boundOwnerDesktop(input: {
  platform: string;
  port: number;
  selected: boolean;
  installationId: string;
  manifestSha256: string;
  generation: number;
}, env: NodeJS.ProcessEnv) {
  if (input.platform !== 'linux' || !input.selected || input.generation !== 10 ||
      !Number.isSafeInteger(input.port) || input.port <= 0 || input.port > 65535 ||
      env.FURBY_INSTANCE !== 'production' || env.FURBY_APP_HOST !== '127.0.0.1' ||
      env.FURBY_APP_PORT !== String(input.port) ||
      !/^[a-f0-9]{64}$/u.test(input.manifestSha256) ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(input.installationId)) return;
  const origin = parseCanonicalOrigin(env.FURBY_APP_PUBLIC_ORIGIN);
  if (!origin || env.FURBY_OWNER_DESKTOP_BINDING !==
      `v1:${input.installationId}:${input.manifestSha256}:${origin.origin}`) return;
  return Object.freeze({ installationId: input.installationId, manifestSha256: input.manifestSha256,
    origin: origin.origin, port: input.port });
}
