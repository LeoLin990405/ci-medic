// Shared binary-safe SHA-256 and C1 hash-chain verification helpers for Trap Pack modules.
import { createHash } from "node:crypto";
import { eventHash, genesisHash, payloadSha256, validateEvent } from "../../../../shared-kernel/index.js";

/** Compute SHA-256 hex digest over a string or binary Uint8Array. */
export function sha256Data(data: Uint8Array | string): string {
  const hash = createHash("sha256") as unknown as {
    update(input: string | Uint8Array): { digest(encoding: "hex"): string };
  };
  return hash.update(data).digest("hex");
}

export interface ChainCheckResult {
  ok: boolean;
  reason: string | null;
  goalId: string | null;
  head: string | null;
  state: "finished" | "stopped" | null;
  outcome: string | null;
  stopReason: string | null;
  summary: string;
}

// C2-TERM-01 / C1-CON-05 audit-class event types legally permitted after a Goal's terminal event.
const POST_TERMINAL_AUDIT_TYPES = new Set<string>([
  "worker.output",
  "worker.progress",
  "worker.exited",
  "task.evidence",
  "review.started",
  "review.passed",
  "review.rejected",
  "outbox.dead",
  "operator.kill",
  "guard.escalated",
]);

export function isAllowedPostTerminalEvent(ev: Record<string, unknown>): boolean {
  const type = typeof ev["type"] === "string" ? ev["type"] : "";
  if (POST_TERMINAL_AUDIT_TYPES.has(type)) return true;
  if (type === "outbox.enqueued") {
    const payload = ev["payload"] as { kind?: unknown } | undefined;
    return payload?.kind === "stop_worker";
  }
  return false;
}

/**
 * Verify an ordered event stream against C1's event contract (`validateEvent`),
 * single `goal_id` binding, strictly monotonic `goal_seq = 1..N`,
 * genesis/payload/envelope hash chain, C2-TERM-01a post-terminal audit tail events,
 * and first-terminal derivation.
 */
export function verifyEventHashChain(
  events: readonly Record<string, unknown>[],
  expectedHead?: string | null,
  expectedGoalId?: string | null,
): ChainCheckResult {
  const fail = (reason: string, goalId: string | null, head: string | null): ChainCheckResult => ({
    ok: false,
    reason,
    goalId,
    head,
    state: null,
    outcome: null,
    stopReason: null,
    summary: "",
  });

  if (!Array.isArray(events)) return fail("events is not an array", null, null);
  if (events.length === 0) return fail("empty trace", null, null);
  const firstEvent = events[0];
  if (!firstEvent || typeof firstEvent !== "object" || Array.isArray(firstEvent)) {
    return fail("corrupt event record (non-object)", null, null);
  }
  const firstGoalId = typeof firstEvent["goal_id"] === "string" ? firstEvent["goal_id"] : "";
  if (!firstGoalId) return fail("missing goal_id", null, null);
  if (expectedGoalId !== undefined && expectedGoalId !== null && firstGoalId !== expectedGoalId) {
    return fail("goal_id mismatch", firstGoalId, null);
  }

  let prev = genesisHash(firstGoalId);
  let lastHash: string | null = null;
  let state: "finished" | "stopped" | null = null;
  let outcome: string | null = null;
  let stopReason: string | null = null;
  let summary = "";

  for (let idx = 0; idx < events.length; idx += 1) {
    const ev = events[idx];
    if (!ev || typeof ev !== "object" || Array.isArray(ev)) {
      return fail("corrupt event record (non-object)", firstGoalId, lastHash);
    }
    if (ev["goal_id"] !== firstGoalId) {
      return fail("goal_id mismatch in trace", firstGoalId, lastHash);
    }
    if (ev["goal_seq"] !== idx + 1) {
      return fail("non-monotonic goal_seq", firstGoalId, lastHash);
    }
    if (state !== null && !isAllowedPostTerminalEvent(ev)) {
      const evType = typeof ev["type"] === "string" ? ev["type"] : "unknown";
      return fail(`non-audit event after terminal (${evType})`, firstGoalId, lastHash);
    }
    const contractCheck = validateEvent(ev);
    if (!contractCheck.ok) {
      const firstErr = contractCheck.errors[0];
      const detail = firstErr ? `${firstErr.path}:${firstErr.code}` : "invalid";
      return fail(`event contract invalid (${detail})`, firstGoalId, lastHash);
    }
    if (ev["payload_sha256"] !== payloadSha256(ev["payload"])) {
      return fail("payload_sha256 mismatch", firstGoalId, lastHash);
    }
    if (ev["prev_hash"] !== prev) {
      return fail("prev_hash mismatch", firstGoalId, lastHash);
    }
    const computed = eventHash(ev);
    if (ev["hash"] !== computed) {
      return fail("hash mismatch", firstGoalId, lastHash);
    }
    prev = computed;
    lastHash = computed;
    // Preserve the originally established terminal verdict even when compliant C2-TERM-01a audit tail events follow.
    if (state === null) {
      if (ev["type"] === "goal.finished") {
        state = "finished";
        const payload = ev["payload"] as Record<string, unknown> | undefined;
        outcome = typeof payload?.["outcome"] === "string" ? payload["outcome"] : null;
        stopReason = null;
        if (typeof payload?.["summary"] === "string") summary = payload["summary"];
      } else if (ev["type"] === "goal.stopped") {
        state = "stopped";
        const payload = ev["payload"] as Record<string, unknown> | undefined;
        outcome = null;
        stopReason = typeof payload?.["reason"] === "string" ? payload["reason"] : null;
        if (typeof payload?.["summary"] === "string") summary = payload["summary"];
      }
    }
  }

  if (expectedHead !== undefined && expectedHead !== null && lastHash !== expectedHead) {
    return fail("chain head mismatch", firstGoalId, lastHash);
  }
  return { ok: true, reason: null, goalId: firstGoalId, head: lastHash, state, outcome, stopReason, summary };
}
