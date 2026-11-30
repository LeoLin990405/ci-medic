// An independent RFC 8785 (JCS) + sha256 implementation that imports no product code
// (C1-CON-13a [independent]). Restricted to the C1 numeric domain: safe integers and
// finite non-integers; anything else throws.
import { createHash } from "node:crypto";

export function jcs(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("jcs: non-finite number");
    if (Number.isInteger(value) && !Number.isSafeInteger(value)) throw new Error("jcs: unsafe integer");
    return JSON.stringify(value); // ES Number-to-String, as RFC 8785 §3.2.2.3 requires; -0 → "0"
  }
  if (Array.isArray(value)) return `[${value.map((v) => jcs(v)).join(",")}]`;
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort(); // UTF-16 code unit order
    const parts: string[] = [];
    for (const k of keys) {
      if (obj[k] === undefined) throw new Error("jcs: undefined value");
      parts.push(`${JSON.stringify(k)}:${jcs(obj[k])}`);
    }
    return `{${parts.join(",")}}`;
  }
  throw new Error(`jcs: unsupported ${typeof value}`);
}

export function sha256hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

export function indepPayloadSha256(payload: unknown): string {
  return sha256hex(Buffer.from(jcs(payload), "utf8"));
}

export function indepGenesisHash(goalId: string): string {
  return sha256hex(Buffer.from(`genesis:${goalId}`, "utf8"));
}

/** hash = sha256hex(utf8(prev_hash) ‖ utf8(JCS(header))), header = envelope − {hash, payload}. */
export function indepEventHash(envelope: Record<string, unknown>): string {
  const header: Record<string, unknown> = { ...envelope };
  delete header.hash;
  delete header.payload;
  const prev = String(envelope.prev_hash);
  return sha256hex(Buffer.concat([Buffer.from(prev, "utf8"), Buffer.from(jcs(header), "utf8")]));
}
