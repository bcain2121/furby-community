import crypto from 'node:crypto';
import { CONNECTION_LIMITS } from './connection-contracts.js';

export function stableConnectionJson(value: unknown): string {
  const sort = (v: any, depth = 0): any => {
    if (depth > 48) throw Error('Connection declaration nesting exceeds the supported limit');
    if (Array.isArray(v)) return v.map((item) => sort(item, depth + 1));
    if (v && typeof v === 'object')
      return Object.fromEntries(
        Object.keys(v)
          .sort()
          .map((key) => [key, sort(v[key], depth + 1)]),
      );
    return v;
  };
  return JSON.stringify(sort(value));
}
export const connectionHash = (value: unknown) =>
  crypto.createHash('sha256').update(stableConnectionJson(value)).digest('hex');
/** Descriptive prose is not executable authority. Keep schema, identity, annotations and namespace bound. */
export const connectionExecutableHash = (declaration: any) => {
  const { description: _, ...contract } = declaration;
  return connectionHash(contract);
};
/** Hash the actual native Pi declaration, including schema, hints and namespace instructions. */
export function connectionDeclaration(server: string, definition: any) {
  if (typeof definition.label !== 'string' || !definition.label.startsWith(server + '/'))
    return undefined;
  const key = definition.label.slice(server.length + 1);
  if (!key || key.length > 256 || key.includes('*')) throw Error('Unsupported MCP tool name');
  const declaration = {
    name: definition.name,
    label: definition.label,
    description: definition.description,
    parameters: definition.parameters,
    ...(definition.outputSchema ? { outputSchema: definition.outputSchema } : {}),
    ...(definition.annotations ? { annotations: definition.annotations } : {}),
    ...(definition.namespace ? { namespace: definition.namespace } : {}),
  };
  if (Buffer.byteLength(stableConnectionJson(declaration)) > CONNECTION_LIMITS.declarationBytes)
    throw Error('MCP declaration exceeds the review limit');
  return {
    key,
    name: definition.name,
    description: String(definition.description ?? ''),
    declaration,
    fingerprint: connectionHash(declaration),
  };
}
