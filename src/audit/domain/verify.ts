// Pure domain verification of a Goal event hash chain (INV-AUD-1, C7-TRC-03, C2-CHAIN-02).
// Pure: depends only on shared-kernel hash primitives, with zero I/O or ambient state.
import { eventHash, genesisHash, payloadSha256, validateEvent } from "../../shared-kernel/index.js";
import type { DatabaseHead } from "../ports/event-reader.js";
import { sanitizeTerminalDisplayField } from "./terminal-sanitize.js";

export type ChainFailureReason =
  | "hash_mismatch"
  | "payload_mismatch"
  | "prev_mismatch"
  | "seq_gap"
  | "genesis_mismatch"
  | "head_mismatch"
  | "null_payload";

export interface ExpectAnchor {
  readonly hash?: string;
  readonly seq?: number;
}

export interface ServerVerdict {
  readonly ok: boolean;
  readonly reason: ChainFailureReason | null;
}

export interface VerifyChainOptions {
  readonly dbHead?: DatabaseHead;
  readonly anchor?: ExpectAnchor;
  readonly serverVerdict?: ServerVerdict;
}

export interface VerifyChainResult {
  readonly ok: boolean;
  readonly length: number;
  readonly end_seq: number | null;
  readonly end_hash: string | null;
  readonly db_head: DatabaseHead | null;
  readonly anchor: ExpectAnchor | null;
  readonly first_bad_seq: number | null;
  readonly missing_seq: number | null;
  readonly reason: ChainFailureReason | null;
  readonly head_mismatch_source: "database" | "anchor" | null;
  readonly verdict_mismatch: boolean;
  readonly server_verdict: ServerVerdict | null;
}

const EXPECT_HEAD_RE = /^([0-9a-f]{64})(?:@([1-9][0-9]*))?$/;

// R28-03 (A2 #3): the C1 envelope is CLOSED (contracts/events/envelope.v1.schema.json,
// `additionalProperties: false`). The C1 eventHash key-copy drops an own `__proto__` key through
// the prototype setter, so an extra envelope field can survive with untouched chain/anchor hashes.
// Every event must therefore carry ONLY the C1 envelope keys, and any present field must match its
// C1 grammar, BEFORE any chain/anchor hash is trusted. (The frozen C1 hash-calibration vectors are
// partial envelopes, so closedness rejects extra keys without demanding absent optional fields.)
const C1_ENVELOPE_KEYS: ReadonlySet<string> = new Set([
  "tenant_id",
  "goal_id",
  "goal_seq",
  "id",
  "ts",
  "task_id",
  "causation_id",
  "type",
  "v",
  "actor",
  "payload",
  "payload_sha256",
  "idem_key",
  "prev_hash",
  "hash",
]);

const C1_EVENT_TYPES: ReadonlySet<string> = new Set([
  "goal.received",
  "agent.turn.started",
  "agent.tool.called",
  "agent.tool.returned",
  "agent.decision",
  "agent.turn.failed",
  "policy.allowed",
  "policy.rejected",
  "task.created",
  "outbox.enqueued",
  "outbox.dead",
  "worker.started",
  "worker.output",
  "worker.progress",
  "worker.exited",
  "task.evidence",
  "review.started",
  "review.passed",
  "review.rejected",
  "timer.fired",
  "budget.exhausted",
  "guard.escalated",
  "operator.kill",
  "goal.finished",
  "goal.stopped",
]);

const C1_EVENT_ID_RE = /^e_[0-9A-HJKMNP-TV-Z]{26}$/;
const C1_TASK_ID_RE = /^t_[0-9A-HJKMNP-TV-Z]{26}$/;
const C1_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const C1_ACTOR_RE =
  /^(trigger|host|super-agent|reviewer|policy|worker:(claude-code|codex|mock)|operator:(viewer|operator|admin))$/;
const C1_HEX64_RE = /^[0-9a-f]{64}$/;

function isClosedC1Envelope(ev: Record<string, unknown>): boolean {
  for (const key of Object.keys(ev)) {
    if (!C1_ENVELOPE_KEYS.has(key)) return false;
  }
  if ("tenant_id" in ev) {
    const v = ev["tenant_id"];
    if (typeof v !== "string" || v.length < 1 || v.length > 64) return false;
  }
  if ("id" in ev) {
    const v = ev["id"];
    if (typeof v !== "string" || !C1_EVENT_ID_RE.test(v)) return false;
  }
  if ("ts" in ev) {
    const v = ev["ts"];
    if (typeof v !== "string" || !C1_TS_RE.test(v)) return false;
  }
  if ("task_id" in ev) {
    const v = ev["task_id"];
    if (v !== null && (typeof v !== "string" || !C1_TASK_ID_RE.test(v))) return false;
  }
  if ("causation_id" in ev) {
    const v = ev["causation_id"];
    if (v !== null && (typeof v !== "string" || !C1_EVENT_ID_RE.test(v))) return false;
  }
  const type = ev["type"];
  if (typeof type !== "string" || !C1_EVENT_TYPES.has(type)) return false;
  if (ev["v"] !== 1) return false;
  if ("actor" in ev) {
    const v = ev["actor"];
    if (typeof v !== "string" || !C1_ACTOR_RE.test(v)) return false;
  }
  if ("idem_key" in ev) {
    const v = ev["idem_key"];
    if (typeof v !== "string" || v.length < 1 || v.length > 300) return false;
  }
  for (const hexKey of ["payload_sha256", "prev_hash", "hash"]) {
    const v = ev[hexKey];
    if (typeof v !== "string" || !C1_HEX64_RE.test(v)) return false;
  }
  return true;
}

const C1_ACTORS_FOR_TYPE: Readonly<Record<string, readonly string[]>> = {
  "goal.received": ["trigger", "operator:operator", "operator:admin"],
  "agent.turn.started": ["host"],
  "agent.tool.called": ["super-agent"],
  "agent.tool.returned": ["host"],
  "agent.decision": ["super-agent"],
  "agent.turn.failed": ["host"],
  "policy.allowed": ["policy"],
  "policy.rejected": ["policy"],
  "task.created": ["host"],
  "outbox.enqueued": ["host"],
  "outbox.dead": ["host"],
  "worker.started": ["host"],
  "worker.output": ["worker:claude-code", "worker:codex", "worker:mock"],
  "worker.progress": ["host"],
  "worker.exited": ["host"],
  "task.evidence": ["host"],
  "review.started": ["reviewer"],
  "review.passed": ["reviewer"],
  "review.rejected": ["reviewer"],
  "timer.fired": ["host"],
  "budget.exhausted": ["host"],
  "guard.escalated": ["host"],
  "operator.kill": ["operator:operator", "operator:admin"],
  "goal.finished": ["host"],
  "goal.stopped": ["host"],
};

/**
 * Kill confirmation gate. A known event must be a complete C1 envelope and pass validateEvent
 * before its hash is trusted. Absent tenant_id or id is not optional on this path.
 */
export function isKillConfirmationEvent(ev: Record<string, unknown>): boolean {
  return isCompleteC1Envelope(ev) && validateEvent(ev).ok;
}

/** Every required C1 envelope key is present, closed, and the actor is allowed for the type. */
export function isCompleteC1Envelope(ev: Record<string, unknown>): boolean {
  for (const key of C1_ENVELOPE_KEYS) {
    if (!(key in ev)) return false;
  }
  if (!isClosedC1Envelope(ev)) return false;
  const type = ev["type"];
  const actor = ev["actor"];
  if (typeof type !== "string" || typeof actor !== "string") return false;
  const allowed = C1_ACTORS_FOR_TYPE[type];
  return allowed !== undefined && allowed.includes(actor);
}

export type JsonTextScan = { ok: true } | { ok: false; reason: "duplicate_key" | "malformed" };

/**
 * Strict JSON scan before JSON.parse. Object keys are decoded, including `\uXXXX` escapes, so
 * `"\u0061"` and `"a"` are the same key and rejected. A malformed token is reported separately
 * from a duplicate key.
 */
export function scanJsonText(input: string): JsonTextScan {
  let i = 0;
  let reason: "duplicate_key" | "malformed" | null = null;
  const fail = (next: "duplicate_key" | "malformed"): false => {
    reason = next;
    return false;
  };
  const skipWs = (): void => {
    while (i < input.length) {
      const c = input[i];
      if (c !== " " && c !== "\n" && c !== "\r" && c !== "\t") break;
      i += 1;
    }
  };
  const parseString = (): string | null => {
    if (input[i] !== '"') return null;
    i += 1;
    let out = "";
    while (i < input.length) {
      const c = input[i]!;
      if (c === '"') {
        i += 1;
        return out;
      }
      if (c < " ") return null;
      if (c === "\\") {
        i += 1;
        if (i >= input.length) return null;
        const e = input[i]!;
        i += 1;
        if (e === '"' || e === "\\" || e === "/") {
          out += e;
          continue;
        }
        if (e === "b") {
          out += "\b";
          continue;
        }
        if (e === "f") {
          out += "\f";
          continue;
        }
        if (e === "n") {
          out += "\n";
          continue;
        }
        if (e === "r") {
          out += "\r";
          continue;
        }
        if (e === "t") {
          out += "\t";
          continue;
        }
        if (e === "u") {
          if (i + 4 > input.length) return null;
          const hex = input.slice(i, i + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
          i += 4;
          const cu = Number.parseInt(hex, 16);
          if (cu >= 0xd800 && cu <= 0xdbff) {
            if (input[i] !== "\\" || input[i + 1] !== "u") return null;
            const hex2 = input.slice(i + 2, i + 6);
            if (!/^[0-9a-fA-F]{4}$/.test(hex2)) return null;
            const cu2 = Number.parseInt(hex2, 16);
            if (cu2 < 0xdc00 || cu2 > 0xdfff) return null;
            i += 6;
            out += String.fromCharCode(cu, cu2);
            continue;
          }
          if (cu >= 0xdc00 && cu <= 0xdfff) return null;
          out += String.fromCharCode(cu);
          continue;
        }
        return null;
      }
      out += c;
      i += 1;
    }
    return null;
  };
  const parseNumber = (): boolean => {
    const start = i;
    if (input[i] === "-") i += 1;
    if (input[i] === "0") i += 1;
    else if (input[i]! >= "1" && input[i]! <= "9") {
      while (input[i]! >= "0" && input[i]! <= "9") i += 1;
    } else return false;
    if (input[i] === ".") {
      i += 1;
      if (!(input[i]! >= "0" && input[i]! <= "9")) return false;
      while (input[i]! >= "0" && input[i]! <= "9") i += 1;
    }
    if (input[i] === "e" || input[i] === "E") {
      i += 1;
      if (input[i] === "+" || input[i] === "-") i += 1;
      if (!(input[i]! >= "0" && input[i]! <= "9")) return false;
      while (input[i]! >= "0" && input[i]! <= "9") i += 1;
    }
    return i > start;
  };
  const parseValue = (): boolean => {
    skipWs();
    const c = input[i];
    if (c === "{") return parseObject();
    if (c === "[") return parseArray();
    if (c === '"') return parseString() !== null;
    if (c === "t") {
      if (input.startsWith("true", i)) {
        i += 4;
        return true;
      }
      return false;
    }
    if (c === "f") {
      if (input.startsWith("false", i)) {
        i += 5;
        return true;
      }
      return false;
    }
    if (c === "n") {
      if (input.startsWith("null", i)) {
        i += 4;
        return true;
      }
      return false;
    }
    if (c === "-" || (c !== undefined && c >= "0" && c <= "9")) return parseNumber();
    return false;
  };
  const parseObject = (): boolean => {
    if (input[i] !== "{") return fail("malformed");
    i += 1;
    skipWs();
    const keys = new Set<string>();
    if (input[i] === "}") {
      i += 1;
      return true;
    }
    while (i < input.length) {
      skipWs();
      const key = parseString();
      if (key === null) return fail("malformed");
      if (keys.has(key)) return fail("duplicate_key");
      keys.add(key);
      skipWs();
      if (input[i] !== ":") return fail("malformed");
      i += 1;
      if (!parseValue()) return false;
      skipWs();
      if (input[i] === ",") {
        i += 1;
        skipWs();
        if (input[i] === "}") return fail("malformed");
        continue;
      }
      if (input[i] === "}") {
        i += 1;
        return true;
      }
      return fail("malformed");
    }
    return fail("malformed");
  };
  const parseArray = (): boolean => {
    if (input[i] !== "[") return fail("malformed");
    i += 1;
    skipWs();
    if (input[i] === "]") {
      i += 1;
      return true;
    }
    while (i < input.length) {
      if (!parseValue()) return false;
      skipWs();
      if (input[i] === ",") {
        i += 1;
        skipWs();
        if (input[i] === "]") return fail("malformed");
        continue;
      }
      if (input[i] === "]") {
        i += 1;
        return true;
      }
      return fail("malformed");
    }
    return fail("malformed");
  };
  if (!parseValue() || reason !== null) {
    return { ok: false, reason: reason ?? "malformed" };
  }
  skipWs();
  if (i !== input.length) return { ok: false, reason: "malformed" };
  return { ok: true };
}

/** True when any object repeats a key after JSON string decoding. Malformed input is not a duplicate. */
export function jsonTextHasDuplicateObjectKeys(input: string): boolean {
  const scan = scanJsonText(input);
  return !scan.ok && scan.reason === "duplicate_key";
}

export function parseExpectHead(raw: string): { hash: string; seq?: number } {
  const match = EXPECT_HEAD_RE.exec(raw);
  if (!match) {
    throw new Error("invalid --expect-head");
  }
  const hash = match[1]!;
  if (match[2] === undefined) {
    return { hash };
  }
  const seq = Number(match[2]);
  if (!Number.isSafeInteger(seq) || seq < 1) {
    throw new Error("invalid --expect-head");
  }
  return { hash, seq };
}

function computeVerdictMismatch(
  localOk: boolean,
  localReason: ChainFailureReason | null,
  serverVerdict: ServerVerdict | null,
): boolean {
  if (!serverVerdict) return false;
  return serverVerdict.ok !== localOk || (serverVerdict.reason ?? null) !== localReason;
}

function buildFailure(
  base: {
    length: number;
    end_seq: number | null;
    end_hash: string | null;
    db_head: DatabaseHead | null;
    anchor: ExpectAnchor | null;
    server_verdict: ServerVerdict | null;
  },
  failure: {
    first_bad_seq: number | null;
    missing_seq: number | null;
    reason: ChainFailureReason;
    head_mismatch_source: "database" | "anchor" | null;
  },
): VerifyChainResult {
  return {
    ok: false,
    length: base.length,
    end_seq: base.end_seq,
    end_hash: base.end_hash,
    db_head: base.db_head,
    anchor: base.anchor,
    first_bad_seq: failure.first_bad_seq,
    missing_seq: failure.missing_seq,
    reason: failure.reason,
    head_mismatch_source: failure.head_mismatch_source,
    verdict_mismatch: computeVerdictMismatch(false, failure.reason, base.server_verdict),
    server_verdict: base.server_verdict,
  };
}

export function verifyEventsChain(
  goalId: string,
  events: ReadonlyArray<Record<string, unknown>>,
  options?: VerifyChainOptions,
): VerifyChainResult {
  const dbHead = options?.dbHead ?? null;
  const anchor = options?.anchor ?? null;
  const serverVerdict = options?.serverVerdict ?? null;

  const last = events.length > 0 ? events[events.length - 1] : undefined;
  const endSeq = last && typeof last["goal_seq"] === "number" ? last["goal_seq"] : null;
  const endHash = last && typeof last["hash"] === "string" ? last["hash"] : null;

  const base = {
    length: events.length,
    end_seq: endSeq,
    end_hash: endHash,
    db_head: dbHead,
    anchor,
    server_verdict: serverVerdict,
  };

  if (events.length === 0) {
    if (dbHead) {
      return buildFailure(base, {
        first_bad_seq: null,
        missing_seq: null,
        reason: "head_mismatch",
        head_mismatch_source: "database",
      });
    }
    if (anchor) {
      return buildFailure(base, {
        first_bad_seq: null,
        missing_seq: null,
        reason: "head_mismatch",
        head_mismatch_source: "anchor",
      });
    }
    return buildFailure(base, {
      first_bad_seq: 1,
      missing_seq: 1,
      reason: "seq_gap",
      head_mismatch_source: null,
    });
  }

  let expectedPrev = genesisHash(goalId);
  let expectedSeq = 1;

  for (const ev of events) {
    const seq = ev["goal_seq"];
    if (typeof seq !== "number" || !Number.isInteger(seq) || seq !== expectedSeq) {
      const observedSeq = typeof seq === "number" && Number.isInteger(seq) && seq >= 1 ? seq : expectedSeq;
      return buildFailure(base, {
        first_bad_seq: observedSeq,
        missing_seq: expectedSeq,
        reason: "seq_gap",
        head_mismatch_source: null,
      });
    }

    // R28-03 (A2 #3): closed-envelope validation precedes any hash trust — an event carrying a
    // non-C1 envelope field (e.g. an own `__proto__` key the hash key-copy cannot see) is corrupt.
    if (!isClosedC1Envelope(ev)) {
      return buildFailure(base, {
        first_bad_seq: seq,
        missing_seq: null,
        reason: "hash_mismatch",
        head_mismatch_source: null,
      });
    }

    const payload = ev["payload"];
    if (payload === null || payload === undefined || typeof payload !== "object" || Array.isArray(payload)) {
      return buildFailure(base, {
        first_bad_seq: seq,
        missing_seq: null,
        reason: "null_payload",
        head_mismatch_source: null,
      });
    }

    let computedPayloadSha: string;
    try {
      computedPayloadSha = payloadSha256(payload);
    } catch {
      return buildFailure(base, {
        first_bad_seq: seq,
        missing_seq: null,
        reason: "payload_mismatch",
        head_mismatch_source: null,
      });
    }
    if (ev["payload_sha256"] !== computedPayloadSha) {
      return buildFailure(base, {
        first_bad_seq: seq,
        missing_seq: null,
        reason: "payload_mismatch",
        head_mismatch_source: null,
      });
    }

    if (ev["prev_hash"] !== expectedPrev) {
      return buildFailure(base, {
        first_bad_seq: seq,
        missing_seq: null,
        reason: seq === 1 ? "genesis_mismatch" : "prev_mismatch",
        head_mismatch_source: null,
      });
    }

    if (typeof ev["goal_id"] !== "string" || ev["goal_id"] !== goalId) {
      return buildFailure(base, {
        first_bad_seq: seq,
        missing_seq: null,
        reason: seq === 1 ? "genesis_mismatch" : "hash_mismatch",
        head_mismatch_source: null,
      });
    }

    let computedHash: string;
    try {
      computedHash = eventHash(ev);
    } catch {
      return buildFailure(base, {
        first_bad_seq: seq,
        missing_seq: null,
        reason: "hash_mismatch",
        head_mismatch_source: null,
      });
    }
    if (ev["hash"] !== computedHash) {
      return buildFailure(base, {
        first_bad_seq: seq,
        missing_seq: null,
        reason: "hash_mismatch",
        head_mismatch_source: null,
      });
    }

    expectedPrev = computedHash;
    expectedSeq += 1;
  }

  if (dbHead && (dbHead.last_seq !== endSeq || dbHead.last_hash !== endHash)) {
    return buildFailure(base, {
      first_bad_seq: null,
      missing_seq: null,
      reason: "head_mismatch",
      head_mismatch_source: "database",
    });
  }

  if (anchor) {
    const hashMismatch = anchor.hash !== undefined && anchor.hash !== endHash;
    const seqMismatch = anchor.seq !== undefined && anchor.seq !== endSeq;
    if (hashMismatch || seqMismatch) {
      return buildFailure(base, {
        first_bad_seq: null,
        missing_seq: null,
        reason: "head_mismatch",
        head_mismatch_source: "anchor",
      });
    }
  }

  return {
    ok: true,
    length: events.length,
    end_seq: endSeq,
    end_hash: endHash,
    db_head: dbHead,
    anchor,
    first_bad_seq: null,
    missing_seq: null,
    reason: null,
    head_mismatch_source: null,
    verdict_mismatch: computeVerdictMismatch(true, null, serverVerdict),
    server_verdict: serverVerdict,
  };
}

export function formatVerifyVerdict(res: VerifyChainResult): string {
  if (res.ok) {
    return res.verdict_mismatch
      ? "chain ok; server/offline verdict mismatch"
      : "chain ok";
  }

  let base: string;
  if (res.reason === "seq_gap" && res.missing_seq !== null && res.first_bad_seq !== null) {
    base = `chain broken at seq ${res.first_bad_seq} (seq_gap, missing ${res.missing_seq})`;
  } else if (res.reason === "head_mismatch" && res.head_mismatch_source === "database" && res.db_head) {
    base = `chain broken: head_mismatch (database head seq ${res.db_head.last_seq}, events end seq ${res.end_seq ?? 0})`;
  } else if (res.reason === "head_mismatch" && res.head_mismatch_source === "anchor" && res.anchor) {
    const parts: string[] = [];
    if (res.anchor.seq !== undefined) parts.push(`seq ${res.anchor.seq}`);
    if (res.anchor.hash !== undefined) parts.push(`hash ${sanitizeTerminalDisplayField(res.anchor.hash)}`);
    base = `chain broken: head_mismatch (anchor ${parts.join(" ")}, events end seq ${res.end_seq ?? 0} hash ${sanitizeTerminalDisplayField(res.end_hash ?? "none")})`;
  } else if (res.first_bad_seq !== null) {
    base = `chain broken at seq ${res.first_bad_seq} (${res.reason ?? "hash_mismatch"})`;
  } else {
    base = `chain broken: ${res.reason ?? "hash_mismatch"}`;
  }

  return res.verdict_mismatch ? `${base}; server/offline verdict mismatch` : base;
}
