// C1-LOG-01 filter shared by the logger and the telemetry port.
// Whitelist, depth, key regex, redaction, path rewrite, and Error shape.
// pino's path-based redact cannot see dynamic keys, so this runs before serialization.
import { redact } from "../shared-kernel/index.js";

const KEY = /^[a-z][a-z0-9_]{0,40}$/;
const MAX_DEPTH = 3;

export function filterString(text: string, known: readonly string[]): string {
  return rewritePaths(redact(text, known).text);
}

export function filterNode(value: unknown, depth: number, known: readonly string[]): unknown {
  if (depth > MAX_DEPTH) return "[dropped]";
  if (typeof value === "string") return filterString(value, known);
  if (value === null || typeof value === "boolean" || typeof value === "number") return value;
  if (isError(value)) return serializeError(value, known);
  if (Array.isArray(value)) return value.map((item) => filterNode(item, depth + 1, known));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      if (!KEY.test(key)) continue;
      assign(out, filterString(key, known), filterNode(child, depth + 1, known));
    }
    return out;
  }
  return "[dropped]";
}

function isError(value: unknown): value is Error {
  return value instanceof Error;
}

function serializeError(err: Error, known: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {
    name: filterString(err.name, known),
    message: filterString(err.message, known),
  };
  const code = (err as Error & { code?: unknown }).code;
  if (typeof code === "string") out.code = filterString(code, known);
  else if (typeof code === "number") out.code = code;
  return out;
}

function assign(out: Record<string, unknown>, key: string, value: unknown): void {
  let name = key;
  let n = 2;
  while (Object.prototype.hasOwnProperty.call(out, name)) {
    name = `${key}__${n}`;
    n += 1;
  }
  out[name] = value;
}

function rewritePaths(text: string): string {
  return text.replace(
    /(^|(?<=\s))(\/(?:[\w.@+-]+\/)*[\w.@+-]+)/g,
    (_match, lead: string, abs: string) => `${lead}${classify(abs)}`,
  );
}

function classify(abs: string): string {
  const home = /^\/(?:Users|home)\/[^/]+/.exec(abs);
  if (home && (abs.length === home[0].length || abs.charAt(home[0].length) === "/")) {
    return `<home>${abs.slice(home[0].length)}`;
  }
  const tmp = /^\/(?:private\/tmp|tmp|var\/tmp)(?=\/|$)|^\/var\/folders\/[^/]+\/[^/]+(?=\/|$)/.exec(abs);
  if (tmp) return `<tmp>${abs.slice(tmp[0].length)}`;
  return "<path>";
}
