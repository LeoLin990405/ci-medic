// Deterministic JSON serialisation for every file the C5 itemset generator writes.
//
// Two rules, both required by docs/changes/c5-reasoning/eval.md §3.3 ("两名不同的评测者按本节
// 生成的文件应逐字节相同"):
//   1. object keys are emitted in ascending UTF-16 code-unit order, so key insertion order in
//      the generator can never leak into the bytes on disk;
//   2. the file always ends with exactly one "\n" and uses two-space indentation.
//
// Arrays keep their order: array order carries meaning (event sequences, changed-file lists).

export function canonicalize(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) return value.map((item) => canonicalize(item));
  if (typeof value === "object") {
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      if (source[key] === undefined) continue;
      out[key] = canonicalize(source[key]);
    }
    return out;
  }
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new Error(`canonical-json: non-finite number ${String(value)}`);
  }
  return value;
}

/** Canonical JSON text with a trailing newline. */
export function canonicalJson(value: unknown): string {
  return `${JSON.stringify(canonicalize(value), null, 2)}\n`;
}
