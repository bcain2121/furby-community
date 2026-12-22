// Bound JSON object/array overhead before JSON.parse allocates the graph. Quoted strings have
// their own byte bound; braces, commas and colons inside them are ordinary data.
export function jsonWithinStructureLimits(
  data: Uint8Array,
  limits: { depth: number; structuralTokens: number },
) {
  let depth = 0,
    tokens = 0;
  for (let i = 0; i < data.length; i++) {
    const byte = data[i];
    if (byte === 34) {
      // Skip large text bodies in native code. A quote terminates the string only
      // after an even run of backslashes. The caller still validates the JSON.
      for (;;) {
        // Avoid a native call for every short key or dense escaped quote.
        const end = Math.min(i + 33, data.length);
        for (i++; i < end && data[i] !== 34; i++) {}
        if (i === end) {
          i = data.indexOf(34, end);
          if (i < 0) return true;
        }
        let prev = i - 1;
        while (data[prev] === 92) prev--;
        if ((i - prev) % 2 === 1) break;
      }
    } else {
      if (byte === 123 || byte === 91) {
        depth++;
        tokens++;
      } else if (byte === 125 || byte === 93) depth--;
      else if (byte === 44 || byte === 58) tokens++;
      if (depth > limits.depth || tokens > limits.structuralTokens) return false;
    }
  }
  return true;
}
