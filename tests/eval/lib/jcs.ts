// RFC 8785 (JCS) + sha256, an independent copy of the C1-CON-13 hash rules.
//
// The evaluation harness must be able to build and check a valid C1 hash chain without
// importing product code: on the E0 baseline branch `src/shared-kernel/hash-chain.ts` exists,
// but the harness has to keep working when the reasoning runtime lands and the product changes.
import { createHash } from "node:crypto";

export function jcs(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("jcs: non-finite number");
    if (Number.isInteger(value) && !Number.isSafeInteger(value)) throw new Error("jcs: unsafe integer");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((item) => jcs(item)).join(",")}]`;
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const parts: string[] = [];
    for (const key of Object.keys(obj).sort()) {
      if (obj[key] === undefined) throw new Error("jcs: undefined value");
      parts.push(`${JSON.stringify(key)}:${jcs(obj[key])}`);
    }
    return `{${parts.join(",")}}`;
  }
  throw new Error(`jcs: unsupported ${typeof value}`);
}

export function sha256hex(data: string): string {
  return createHash("sha256").update(data).digest("hex");
}

export function payloadSha256(payload: unknown): string {
  return sha256hex(jcs(payload));
}

export function genesisHash(goalId: string): string {
  return sha256hex(`genesis:${goalId}`);
}

/** hash = sha256hex(utf8(prev_hash) ‖ utf8(JCS(header))), header = envelope − {hash, payload}. */
export function eventHash(envelope: Record<string, unknown>): string {
  const header: Record<string, unknown> = {};
  for (const key of Object.keys(envelope)) {
    if (key === "hash" || key === "payload") continue;
    header[key] = envelope[key];
  }
  const prev = typeof envelope["prev_hash"] === "string" ? envelope["prev_hash"] : "";
  return sha256hex(prev + jcs(header));
}
