// JCS (RFC 8785, C1 numeric domain) and the C1-CON-13 hash chain.
// This is the product implementation. tests/helpers/jcs.ts is an independent copy.
import { createHash } from "node:crypto";

export function sha256hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Canonical JSON. Throws on NaN, infinities, unsafe integers, undefined, bigint, and functions. */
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

export function payloadSha256(payload: unknown): string {
  return sha256hex(jcs(payload));
}

export function genesisHash(goalId: string): string {
  return sha256hex(`genesis:${goalId}`);
}

/** hash = sha256hex(utf8(prev_hash) ‖ utf8(JCS(header))), header = envelope without hash and payload. */
export function eventHash(envelope: Record<string, unknown>): string {
  // Null-prototype + defineProperty: a header key named "__proto__" must stay an own data
  // property. Assigning it on a normal object invokes Object.prototype's setter and drops the key.
  const header = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(envelope)) {
    if (key === "hash" || key === "payload") continue;
    const desc = Object.getOwnPropertyDescriptor(envelope, key);
    if (desc === undefined || !Object.prototype.hasOwnProperty.call(desc, "value")) continue;
    Object.defineProperty(header, key, {
      value: desc.value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  const prev = typeof envelope["prev_hash"] === "string" ? envelope["prev_hash"] : "";
  return sha256hex(prev + jcs(header));
}

/** Fingerprint of a validated raw request body. Key order does not matter; redaction is not applied. */
export function requestHash(body: unknown): string {
  return sha256hex(jcs(body));
}

/** `kill-` plus the first 32 hex digits of sha256(utf8(tenant + ":" + key)). */
export function killId(tenant: string, key: string): string {
  return `kill-${sha256hex(`${tenant}:${key}`).slice(0, 32)}`;
}

export interface ChainHead {
  readonly last_seq: number;
  readonly last_hash: string;
}

export interface ChainReport {
  readonly ok: boolean;
  readonly length: number;
  readonly head: string | null;
  readonly head_seq: number | null;
  readonly first_bad_seq: number | null;
  readonly reason: string | null;
}

/** Pure in-memory check. No IO. Uses the same JCS and sha256 as the writers. */
export function verifyChain(
  goalId: string,
  events: readonly Record<string, unknown>[],
  expectedHead?: ChainHead,
): ChainReport {
  let prevHash = genesisHash(goalId);
  let expectedSeq = 1;
  for (const event of events) {
    const seq = typeof event["goal_seq"] === "number" ? event["goal_seq"] : expectedSeq;
    const fail = (reason: string): ChainReport => ({
      ok: false,
      length: events.length,
      head: null,
      head_seq: null,
      first_bad_seq: seq,
      reason,
    });
    if (seq !== expectedSeq) return fail("seq_gap");
    if (event["payload"] == null) return fail("null_payload");
    let digest: string;
    try {
      digest = payloadSha256(event["payload"]);
    } catch {
      return fail("payload_mismatch");
    }
    if (event["payload_sha256"] !== digest) return fail("payload_mismatch");
    let hash: string;
    try {
      hash = eventHash(event);
    } catch {
      return fail("hash_mismatch");
    }
    if (event["hash"] !== hash) return fail("hash_mismatch");
    const prev = event["prev_hash"];
    if (seq === 1) {
      if (prev !== genesisHash(goalId)) return fail("genesis_mismatch");
    } else if (prev !== prevHash) {
      return fail("prev_mismatch");
    }
    prevHash = hash;
    expectedSeq = seq + 1;
  }
  const last = events.length === 0 ? undefined : events[events.length - 1];
  const head = last !== undefined && typeof last["hash"] === "string" ? last["hash"] : null;
  const headSeq = last !== undefined && typeof last["goal_seq"] === "number" ? last["goal_seq"] : null;
  if (expectedHead !== undefined && (headSeq !== expectedHead.last_seq || head !== expectedHead.last_hash)) {
    return { ok: false, length: events.length, head, head_seq: headSeq, first_bad_seq: null, reason: "head_mismatch" };
  }
  return { ok: true, length: events.length, head, head_seq: headSeq, first_bad_seq: null, reason: null };
}
