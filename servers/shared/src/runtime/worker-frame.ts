import { types } from 'node:util';

export class WorkerFrameLimitError extends Error {
  constructor() {
    super('Execution worker frame exceeds its limit');
  }
}

/**
 * Encode bounded JSON before allocating a complete payload string/Buffer. Match JSON's omission,
 * scalar, Unicode and toJSON behavior; getters/toJSON still belong in the supervised child for
 * owner code. This bounds encoding output, not preexisting input graphs or an entire process heap.
 */
export function encodeWorkerFrame(
  value: unknown,
  limits: { bytes: number; depth: number; structuralTokens: number },
): Buffer {
  const parts: string[] = [],
    ancestors = new Set<object>();
  let bytes = 0,
    tokens = 0;
  const syntax = (part: string, structural = false) => {
    bytes += part.length;
    if (bytes > limits.bytes || (structural && ++tokens > limits.structuralTokens))
      throw new WorkerFrameLimitError();
    parts.push(part);
  };
  const string = (value: string) => {
    let size = 2;
    if (bytes + size > limits.bytes) throw new WorkerFrameLimitError();
    for (let i = 0; i < value.length; i++) {
      const c = value.charCodeAt(i);
      if (c === 34 || c === 92 || c === 8 || c === 9 || c === 10 || c === 12 || c === 13) size += 2;
      else if (c < 32) size += 6;
      else if (c < 128) size++;
      else if (c < 2048) size += 2;
      else if (
        c >= 0xd800 &&
        c <= 0xdbff &&
        value.charCodeAt(i + 1) >= 0xdc00 &&
        value.charCodeAt(i + 1) <= 0xdfff
      ) {
        size += 4;
        i++;
      } else if (c >= 0xd800 && c <= 0xdfff) size += 6;
      else size += 3;
      if (bytes + size > limits.bytes) throw new WorkerFrameLimitError();
    }
    bytes += size;
    parts.push(JSON.stringify(value));
  };
  const resolve = (value: any, key: string): any => {
    if (
      value !== null &&
      ['object', 'function', 'bigint'].includes(typeof value) &&
      typeof value.toJSON === 'function'
    )
      value = value.toJSON(key);
    if (types.isNumberObject(value)) value = Number(value);
    else if (types.isStringObject(value)) value = String(value);
    else if (types.isBooleanObject(value)) value = Boolean.prototype.valueOf.call(value);
    else if (types.isBigIntObject(value)) value = BigInt.prototype.valueOf.call(value);
    return value;
  };
  const omitted = (value: unknown) => ['undefined', 'function', 'symbol'].includes(typeof value);
  const write = (value: any, depth: number) => {
    if (value === null) {
      syntax('null');
      return;
    }
    if (typeof value === 'string') {
      string(value);
      return;
    }
    if (typeof value === 'number') {
      syntax(Number.isFinite(value) ? String(value) : 'null');
      return;
    }
    if (typeof value === 'boolean') {
      syntax(String(value));
      return;
    }
    if (typeof value !== 'object') throw new TypeError('Worker frames require JSON data');
    if (depth > limits.depth) throw new WorkerFrameLimitError();
    if (ancestors.has(value)) throw new TypeError('Worker frames cannot contain cycles');
    ancestors.add(value);
    try {
      const array = Array.isArray(value);
      syntax(array ? '[' : '{', true);
      let first = true;
      const field = (key: string, raw: any) => {
        const item = resolve(raw, key);
        if (!array && omitted(item)) return;
        if (!first) syntax(',', true);
        first = false;
        if (!array) {
          string(key);
          syntax(':', true);
        }
        write(omitted(item) ? null : item, depth + 1);
      };
      if (array) {
        const length = value.length;
        for (let i = 0; i < length; i++) field(String(i), value[i]);
      } else for (const key of Object.keys(value)) field(key, value[key]);
      syntax(array ? ']' : '}');
    } finally {
      ancestors.delete(value);
    }
  };
  write(resolve(value, ''), 1);
  return Buffer.from(parts.join('') + '\n');
}
