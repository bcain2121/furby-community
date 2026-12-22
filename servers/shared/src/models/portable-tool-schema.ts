type JsonObject = Record<string, unknown>;

const isObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const PRIMITIVE_TYPES = new Set(['string', 'number', 'integer', 'boolean']);

function decodePointerSegment(segment: string): string {
  return segment.replace(/~1/g, '/').replace(/~0/g, '~');
}

function resolveRef(
  ref: string,
  defs: Record<string, unknown>,
  root: JsonObject,
): { key: string; target: unknown } | undefined {
  if (!ref.startsWith('#/')) return undefined;
  const parts = ref.slice(2).split('/').map(decodePointerSegment);
  if (parts.length === 2 && (parts[0] === '$defs' || parts[0] === 'definitions')) {
    if (Object.prototype.hasOwnProperty.call(defs, parts[1])) {
      return { key: ref, target: defs[parts[1]] };
    }
  }
  let cur: unknown = root;
  for (const part of parts) {
    if (!isObject(cur) || !Object.prototype.hasOwnProperty.call(cur, part)) return undefined;
    cur = cur[part];
  }
  return { key: ref, target: cur };
}

function containsRef(node: unknown, targetRef: string): boolean {
  if (Array.isArray(node)) return node.some((item) => containsRef(item, targetRef));
  if (!isObject(node)) return false;
  if (node.$ref === targetRef) return true;
  return Object.values(node).some((v) => containsRef(v, targetRef));
}

function isCyclicAnyJson(target: unknown, ref: string): boolean {
  if (!isObject(target) || !Array.isArray(target.anyOf)) return false;
  const types = new Set(
    target.anyOf
      .filter((branch): branch is JsonObject => isObject(branch))
      .map((branch) => branch.type),
  );
  return (
    types.has('string') &&
    types.has('number') &&
    types.has('boolean') &&
    types.has('array') &&
    types.has('object') &&
    containsRef(target, ref)
  );
}

function extractSimpleLiteralEnum(node: unknown): { type: string; values: unknown[] } | undefined {
  if (!isObject(node)) return undefined;
  const allowedKeys = new Set(['type', 'enum', 'const', 'description', 'default']);
  if (!Object.keys(node).every((k) => allowedKeys.has(k))) return undefined;
  if (Array.isArray(node.enum) && node.enum.length > 0) {
    const inferred =
      typeof node.type === 'string'
        ? node.type
        : typeof node.enum[0] === 'string'
          ? 'string'
          : typeof node.enum[0] === 'number'
            ? 'number'
            : typeof node.enum[0] === 'boolean'
              ? 'boolean'
              : undefined;
    if (!inferred || !PRIMITIVE_TYPES.has(inferred)) return undefined;
    if (
      node.enum.every((v) =>
        inferred === 'integer'
          ? typeof v === 'number' && Number.isInteger(v)
          : typeof v === inferred,
      )
    ) {
      return { type: inferred, values: node.enum };
    }
  }
  return undefined;
}

function collapseLiteralUnion(branches: unknown[], outer: JsonObject): JsonObject | undefined {
  if (branches.length === 0) return undefined;
  const extracted = branches.map(extractSimpleLiteralEnum);
  if (extracted.some((item) => !item)) return undefined;
  const firstType = extracted[0]!.type;
  if (!extracted.every((item) => item!.type === firstType)) return undefined;
  const values: unknown[] = [];
  for (const item of extracted) {
    for (const v of item!.values) {
      if (!values.some((existing) => Object.is(existing, v))) values.push(v);
    }
  }
  const merged: JsonObject = {};
  if (typeof outer.description === 'string') merged.description = outer.description;
  if (outer.default !== undefined) merged.default = outer.default;
  merged.type = firstType;
  merged.enum = values;
  return merged;
}

function normalizeNode(
  node: unknown,
  defs: Record<string, unknown>,
  root: JsonObject,
  visiting: Set<string>,
): unknown {
  if (Array.isArray(node)) {
    return node.map((item) => normalizeNode(item, defs, root, visiting));
  }
  if (!isObject(node)) return node;

  if (typeof node.$ref === 'string') {
    const resolved = resolveRef(node.$ref, defs, root);
    if (resolved) {
      if (visiting.has(resolved.key) || isCyclicAnyJson(resolved.target, resolved.key)) {
        const fallback: JsonObject = {};
        if (typeof node.description === 'string') fallback.description = node.description;
        return fallback;
      }
      const nextVisiting = new Set(visiting);
      nextVisiting.add(resolved.key);
      const expanded = normalizeNode(resolved.target, defs, root, nextVisiting);
      if (isObject(expanded)) {
        const extras: JsonObject = {};
        for (const [k, v] of Object.entries(node)) {
          if (k === '$ref') continue;
          extras[k] = normalizeNode(v, defs, root, visiting);
        }
        return { ...expanded, ...extras };
      }
      return expanded;
    }
  }

  const out: JsonObject = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === '$schema' || key === '$defs' || key === 'definitions' || key === 'propertyNames')
      continue;
    if (key === 'properties' && isObject(value)) {
      const props: JsonObject = {};
      for (const [propName, propSchema] of Object.entries(value)) {
        props[propName] = normalizeNode(propSchema, defs, root, visiting);
      }
      out.properties = props;
      continue;
    }
    if (key === 'additionalProperties') {
      if (typeof value === 'boolean') {
        out.additionalProperties = value;
      } else {
        const normalizedAdditional = normalizeNode(value, defs, root, visiting);
        out.additionalProperties =
          isObject(normalizedAdditional) && Object.keys(normalizedAdditional).length === 0
            ? true
            : normalizedAdditional;
      }
      continue;
    }
    if (
      key === 'items' ||
      key === 'anyOf' ||
      key === 'oneOf' ||
      key === 'allOf' ||
      key === 'not'
    ) {
      out[key] = normalizeNode(value, defs, root, visiting);
      continue;
    }
    out[key] = value;
  }

  if (Object.prototype.hasOwnProperty.call(out, 'const') && out.enum === undefined) {
    const constant = out.const;
    delete out.const;
    if (constant === null) {
      out.type = 'null';
    } else if (
      typeof constant === 'string' ||
      typeof constant === 'number' ||
      typeof constant === 'boolean'
    ) {
      if (out.type === undefined) out.type = typeof constant;
      out.enum = [constant];
    }
  }

  for (const unionKey of ['anyOf', 'oneOf'] as const) {
    const branches = out[unionKey];
    if (Array.isArray(branches)) {
      const otherKeys = Object.keys(out).filter(
        (k) => k !== unionKey && k !== 'description' && k !== 'default',
      );
      if (otherKeys.length === 0) {
        const collapsed = collapseLiteralUnion(branches, out);
        if (collapsed) return collapsed;
      }
    }
  }

  return out;
}

function mergePropertySchemas(schemas: JsonObject[]): JsonObject {
  const unique: JsonObject[] = [];
  const seen = new Set<string>();
  for (const s of schemas) {
    const serialized = JSON.stringify(s);
    if (!seen.has(serialized)) {
      seen.add(serialized);
      unique.push(s);
    }
  }
  if (unique.length === 1) return unique[0];
  const collapsed = collapseLiteralUnion(unique, {});
  if (collapsed) return collapsed;
  return { anyOf: unique };
}

function flattenRootObjectUnion(schema: JsonObject): JsonObject {
  const unionKey = Array.isArray(schema.oneOf)
    ? 'oneOf'
    : Array.isArray(schema.anyOf)
      ? 'anyOf'
      : undefined;
  if (!unionKey) return schema;
  const variants = schema[unionKey] as unknown[];
  if (
    variants.length === 0 ||
    !variants.every((v): v is JsonObject => isObject(v) && v.type === 'object')
  ) {
    return schema;
  }

  const propBuckets = new Map<string, JsonObject[]>();
  const requiredSets: Set<string>[] = [];
  let allClosed = true;
  let anyOpen = false;

  for (const variant of variants) {
    const props = isObject(variant.properties) ? variant.properties : {};
    for (const [name, propSchema] of Object.entries(props)) {
      if (!isObject(propSchema)) continue;
      let list = propBuckets.get(name);
      if (!list) {
        list = [];
        propBuckets.set(name, list);
      }
      list.push(propSchema);
    }
    const req = Array.isArray(variant.required)
      ? variant.required.filter((item): item is string => typeof item === 'string')
      : [];
    requiredSets.push(new Set(req));
    if (variant.additionalProperties !== false) allClosed = false;
    if (variant.additionalProperties === true) anyOpen = true;
  }

  const properties: JsonObject = {};
  for (const [name, list] of propBuckets) {
    properties[name] = mergePropertySchemas(list);
  }

  const firstRequired = Array.isArray(variants[0].required)
    ? (variants[0].required as unknown[]).filter((item): item is string => typeof item === 'string')
    : [];
  const required = firstRequired.filter((name) => requiredSets.every((set) => set.has(name)));

  return {
    ...(typeof schema.description === 'string' ? { description: schema.description } : {}),
    type: 'object',
    properties,
    required,
    ...(allClosed
      ? { additionalProperties: false }
      : anyOpen
        ? { additionalProperties: true }
        : {}),
  };
}

/**
 * Convert Zod or JSON Schema tool parameter declarations into a portable root-object
 * JSON Schema compatible across all Pi providers (Google AI Ultra Interactions,
 * Google Generative AI, OpenAI Codex, Anthropic, MiniMax, OpenRouter, Ollama).
 * Strict runtime Zod validation inside each tool's execute() remains authoritative.
 */
export function portableToolParameters<T>(schema: T): T {
  if (!isObject(schema)) {
    return { type: 'object', properties: {}, required: [] } as unknown as T;
  }
  const defs: Record<string, unknown> = {
    ...(isObject(schema.definitions) ? schema.definitions : {}),
    ...(isObject(schema.$defs) ? schema.$defs : {}),
  };
  const normalized = normalizeNode(schema, defs, schema, new Set());
  if (!isObject(normalized)) {
    return { type: 'object', properties: {}, required: [] } as unknown as T;
  }
  const flattened = flattenRootObjectUnion(normalized);
  if (flattened.type === undefined && isObject(flattened.properties)) {
    flattened.type = 'object';
  }
  if (flattened.type === 'object' && flattened.properties === undefined) {
    flattened.properties = {};
  }
  return flattened as unknown as T;
}

export function normalizePortableTools<T extends { parameters?: unknown }>(
  tools: readonly T[],
): T[] {
  return tools.map((tool) =>
    tool.parameters !== undefined
      ? { ...tool, parameters: portableToolParameters(tool.parameters) }
      : tool,
  );
}
