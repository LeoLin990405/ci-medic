// Pure RFC 8785 JSON Canonicalization Scheme (JCS) matching C1's numeric domain.

export function compareUtf16(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  for (let i = 0; i < limit; i += 1) {
    const diff = a.charCodeAt(i) - b.charCodeAt(i);
    if (diff !== 0) return diff;
  }
  return a.length - b.length;
}

export function jcs(value: unknown): string {
  if (value === null) return "null";
  const kind = typeof value;
  if (kind === "boolean") return value ? "true" : "false";
  if (kind === "string") return JSON.stringify(value);
  if (kind === "number") {
    const num = value as number;
    if (!Number.isFinite(num)) {
      throw new Error("jcs: non-finite number");
    }
    return Object.is(num, -0) ? "0" : JSON.stringify(num);
  }
  if (Array.isArray(value)) {
    const parts = value.map((item) => (item === undefined ? "null" : jcs(item)));
    return `[${parts.join(",")}]`;
  }
  if (kind === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((key) => obj[key] !== undefined)
      .sort(compareUtf16);
    const entries = keys.map((key) => `${JSON.stringify(key)}:${jcs(obj[key])}`);
    return `{${entries.join(",")}}`;
  }
  throw new Error(`jcs: unsupported type ${kind}`);
}
