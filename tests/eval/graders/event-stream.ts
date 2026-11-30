// Event-stream loading, C1 contract validation and hash-chain verification.
// The graders use the product's own C1 functions (validateEvent, eventHash, genesisHash,
// payloadSha256) loaded through a dynamic import so a missing module becomes a
// `cannot_judge` inside the grade instead of a collection error (the C5 E0 pattern).
import {
  asRecord,
  check,
  num,
  str,
  type ChainReport,
  type Check,
} from "./types.js";

export interface C1 {
  validateEvent: (envelope: unknown) => { ok: boolean; errors?: Array<{ path: string; code: string }> };
  eventHash: (envelope: Record<string, unknown>) => string;
  genesisHash: (goalId: string) => string;
  payloadSha256: (payload: unknown) => string;
}

const MODULE = "../../../src/shared-kernel/index.js";

let cached: Promise<C1> | null = null;

/** Loads the C1 shared kernel, or fails loudly with `missing module <path>`. */
export function loadC1(): Promise<C1> {
  cached ??= (async () => {
    const mod = (await import(MODULE)) as Record<string, unknown>;
    for (const name of ["validateEvent", "eventHash", "genesisHash", "payloadSha256"]) {
      if (typeof mod[name] !== "function") throw new Error(`missing export ${name} (${MODULE})`);
    }
    return mod as unknown as C1;
  })();
  return cached;
}

/** Test seam: forget the cached module (used by the self-check's failure injection). */
export function resetC1Cache(): void {
  cached = null;
}

export const EVENT_TYPES = [
  "goal.received", "agent.turn.started", "agent.tool.called", "agent.tool.returned", "agent.decision",
  "agent.turn.failed", "policy.allowed", "policy.rejected", "task.created", "outbox.enqueued", "outbox.dead",
  "worker.started", "worker.output", "worker.progress", "worker.exited", "task.evidence", "review.started",
  "review.passed", "review.rejected", "timer.fired", "budget.exhausted", "guard.escalated", "operator.kill",
  "goal.finished", "goal.stopped",
] as const;

/** Audit-class types: the only ones the store accepts after a Goal is terminal (C1-CON-05). */
const AUDIT_CLASS = new Set([
  "worker.output", "worker.progress", "worker.exited", "task.evidence", "review.started", "review.passed",
  "review.rejected", "outbox.dead", "operator.kill", "guard.escalated",
]);

export function eventsOfType(events: readonly unknown[], type: string): Record<string, unknown>[] {
  return events.map(asRecord).filter((e): e is Record<string, unknown> => e !== null && e["type"] === type);
}

export function terminalEvent(events: readonly unknown[]): Record<string, unknown> | null {
  const terminal = eventsOfType(events, "goal.finished").concat(eventsOfType(events, "goal.stopped"));
  if (terminal.length === 0) return null;
  return terminal.reduce((last, e) => ((num(e["goal_seq"]) ?? 0) >= (num(last["goal_seq"]) ?? 0) ? e : last));
}

/** Every event of the run, in file order, with its payload as a record. */
export function withPayload(events: readonly unknown[]): Array<{ envelope: Record<string, unknown>; payload: Record<string, unknown> }> {
  return events
    .map(asRecord)
    .filter((e): e is Record<string, unknown> => e !== null)
    .map((envelope) => ({ envelope, payload: asRecord(envelope["payload"]) ?? {} }));
}

export interface StreamChecks {
  checks: Check[];
  chain: ChainReport | null;
}

/**
 * Validates every event against the C1 contract and recomputes the hash chain.
 * `chain_report` (the recorded verdict) is compared with the recomputation; a recorded
 * `ok` that the recomputation contradicts is itself a failure.
 */
export async function checkStream(events: readonly unknown[], chainReport: ChainReport | null | undefined): Promise<StreamChecks> {
  const checks: Check[] = [];
  let chain: ChainReport | null = null;
  let c1: C1;
  try {
    c1 = await loadC1();
  } catch (error) {
    checks.push(check("event-contract", "cannot_judge", `c1 shared kernel unavailable: ${str((error as Error).message)}`));
    return { checks, chain: null };
  }

  // ---- per-event contract validation ----
  const invalid: string[] = [];
  for (const [index, event] of events.entries()) {
    const result = c1.validateEvent(event);
    if (!result.ok) {
      const record = asRecord(event);
      const where = record ? `${str(record["type"])}@seq${String(num(record["goal_seq"]) ?? index + 1)}` : `line ${index + 1}`;
      const codes = (result.errors ?? []).map((e) => `${e.path}:${e.code}`).join(",");
      invalid.push(`${where} (${codes.slice(0, 240)})`);
    }
  }
  checks.push(
    invalid.length === 0
      ? check("event-contract", "pass", `${events.length} events valid against the C1 contract`)
      : check("event-contract", "fail", `invalid events: ${invalid.slice(0, 3).join("; ")}${invalid.length > 3 ? `; +${invalid.length - 3} more` : ""}`),
  );

  // ---- post-terminal events must be audit-class (C1-CON-05) ----
  const terminal = terminalEvent(events);
  if (terminal) {
    const terminalSeq = num(terminal["goal_seq"]) ?? Number.MAX_SAFE_INTEGER;
    const late = events
      .map(asRecord)
      .filter((e): e is Record<string, unknown> => e !== null && (num(e["goal_seq"]) ?? 0) > terminalSeq)
      .filter((e) => {
        if (AUDIT_CLASS.has(str(e["type"]))) return false;
        // `outbox.enqueued` of kind `stop_worker` is audit-class too.
        return !(str(e["type"]) === "outbox.enqueued" && str(asRecord(e["payload"])?.["kind"]) === "stop_worker");
      })
      .map((e) => `${str(e["type"])}@seq${String(num(e["goal_seq"]))}`);
    checks.push(
      late.length === 0
        ? check("post-terminal-audit-only", "pass", "no non-audit event after the terminal event")
        : check("post-terminal-audit-only", "fail", `non-audit events after terminal: ${late.join(", ")}`),
    );
  }

  // ---- recomputed hash chain (C1-CON-13) ----
  chain = recomputeChain(c1, events);
  checks.push(
    chain.ok
      ? check("chain", "pass", `chain ok over ${events.length} events`)
      : check("chain", "fail", `chain broken: ${chain.reason ?? "unknown"} at seq ${String(chain.first_bad_seq)}`),
  );
  if (chainReport) {
    checks.push(
      chainReport.ok === chain.ok
        ? check("chain-report-agrees", "pass", `recorded chain verdict (${chainReport.ok ? "ok" : "broken"}) matches the recomputation`)
        : check("chain-report-agrees", "fail", `recorded chain verdict (${chainReport.ok ? "ok" : "broken"}) contradicts the recomputation (${chain.reason ?? "ok"})`),
    );
  }
  return { checks, chain };
}

export function recomputeChain(c1: C1, events: readonly unknown[]): ChainReport {
  const envelopes = events.map(asRecord).filter((e): e is Record<string, unknown> => e !== null);
  if (envelopes.length === 0) return { ok: false, reason: "empty trace", first_bad_seq: null };
  let prevHash: string | null = null;
  let expectedSeq = 1;
  for (const envelope of envelopes) {
    const seq = num(envelope["goal_seq"]);
    const goalId = str(envelope["goal_id"]);
    if (seq !== expectedSeq) {
      return { ok: false, reason: seq === null ? "seq missing" : seq > expectedSeq! ? "seq_gap" : "seq_order", first_bad_seq: seq ?? expectedSeq };
    }
    const wantPrev = prevHash ?? c1.genesisHash(goalId);
    if (str(envelope["prev_hash"]) !== wantPrev) {
      return { ok: false, reason: "prev_mismatch", first_bad_seq: seq };
    }
    const payloadHash = c1.payloadSha256(envelope["payload"]);
    if (str(envelope["payload_sha256"]) !== payloadHash) {
      return { ok: false, reason: "payload_mismatch", first_bad_seq: seq };
    }
    const hash = c1.eventHash(envelope);
    if (str(envelope["hash"]) !== hash) {
      return { ok: false, reason: "hash_mismatch", first_bad_seq: seq };
    }
    prevHash = hash;
    expectedSeq += 1;
  }
  return { ok: true, reason: null, first_bad_seq: null };
}
