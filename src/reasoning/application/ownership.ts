// Ownership checks for GoalView rows before any tool preview, context block, or replay.
// Identity is read from the port result itself. Missing or foreign fields fail closed.

import { ReasoningAbortError } from "../ports/ports.js";
import { utf8ByteLength } from "../domain/utf8.js";

export function expectedTenantId(tenant: string | undefined): string {
  return typeof tenant === "string" && tenant.length > 0 ? tenant : "default";
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function readId(record: Record<string, unknown>, key: string): unknown {
  return record[key];
}

export function taskOwnershipOk(
  record: object,
  expectedTenant: string,
  expectedGoalId: string,
  requestedTaskId?: string,
): boolean {
  const row = record as Record<string, unknown>;
  const tenant = readId(row, "tenant_id");
  const goal = readId(row, "goal_id");
  const taskId = row["task_id"] ?? row["id"];
  if (!nonEmpty(tenant) || tenant !== expectedTenant) return false;
  if (!nonEmpty(goal) || goal !== expectedGoalId) return false;
  if (requestedTaskId !== undefined) {
    return nonEmpty(taskId) && taskId === requestedTaskId;
  }
  return nonEmpty(taskId);
}

export type EventOwnership = "owned" | "reject" | "unparsed";

/**
 * R53-03: classify an ALREADY-parsed event body so the event JSON is parsed at most once
 * across ownership verification and tool formatting / context building.
 */
export function classifyParsedEventOwnership(
  parsed: unknown,
  expectedTenant: string,
  expectedGoalId: string,
  expectedEventId: string,
): EventOwnership {
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return "reject";
  const row = parsed as Record<string, unknown>;
  const tenant = readId(row, "tenant_id");
  const goal = readId(row, "goal_id");
  if (!nonEmpty(tenant) || !nonEmpty(goal)) return "reject";
  if (tenant !== expectedTenant || goal !== expectedGoalId) return "reject";
  // R56-02 (A1 #1 + A2 #2): the canonical C1 `id` is the primary identity, but EVERY present
  // identity field (canonical `id`, legacy `event_id`) must agree with the requested pointer.
  // A matching event_id can never mask a contradictory id (or vice versa); any conflict fails
  // closed so foreign event bytes never reach read_evidence output or ContextBuilder context.
  const present: unknown[] = [];
  if ("id" in row) present.push(row["id"]);
  if ("event_id" in row) present.push(row["event_id"]);
  if (present.length === 0) return "reject";
  for (const field of present) {
    if (!nonEmpty(field) || field !== expectedEventId) return "reject";
  }
  return "owned";
}

export function classifyEventOwnership(
  text: string,
  expectedTenant: string,
  expectedGoalId: string,
  expectedEventId: string,
): EventOwnership {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return "unparsed";
  }
  return classifyParsedEventOwnership(parsed, expectedTenant, expectedGoalId, expectedEventId);
}

/**
 * R53-03 (A1 #2): accumulate the UTF-8 byte length of event lines BEFORE any join or
 * JSON.parse, polling the abort signal per line so a kill or deadline can interrupt the
 * scan. `oversize` reports the first line that pushed the total past `maxBytes`; callers
 * fail closed without ever materializing or parsing the oversized body.
 */
export function scanEventLinesWithinBudget(
  lines: readonly string[],
  signal: AbortSignal,
  maxBytes: number,
): { totalBytes: number; oversize: boolean } {
  let bytes = Math.max(0, lines.length - 1);
  for (let i = 0; i < lines.length; i += 1) {
    if (signal.aborted) throw new ReasoningAbortError();
    // R54-04 (A1 Imp #2 + A2 Imp #1): UTF-8 bytes >= UTF-16 code units, so a line whose
    // raw length already exceeds the remaining budget is provably oversize — reject in O(1)
    // without walking (and allocating for) the whole multi-MiB line.
    if (lines[i]!.length > maxBytes - bytes) {
      return { totalBytes: bytes + lines[i]!.length, oversize: true };
    }
    bytes += utf8ByteLength(lines[i]!);
    if (bytes > maxBytes) return { totalBytes: bytes, oversize: true };
  }
  if (signal.aborted) throw new ReasoningAbortError();
  return { totalBytes: bytes, oversize: false };
}

/** Side-channel fields are checked only when the port result actually carries them. */
export function sideChannelMatches(
  record: object,
  expectedTenant: string,
  expectedGoalId: string,
  expectedEventId?: string,
): boolean {
  const row = record as Record<string, unknown>;
  if ("tenant_id" in row) {
    if (!nonEmpty(row["tenant_id"]) || row["tenant_id"] !== expectedTenant) return false;
  }
  if ("goal_id" in row) {
    if (!nonEmpty(row["goal_id"]) || row["goal_id"] !== expectedGoalId) return false;
  }
  if (expectedEventId !== undefined && ("event_id" in row || "id" in row)) {
    // R54-02 (A1 #2 + A2 #2): when BOTH event_id and id are present, each must match —
    // a matching event_id can never mask a contradictory id.
    const hasEventId = "event_id" in row && row["event_id"] !== undefined;
    const hasAltId = "id" in row && row["id"] !== undefined;
    if (!hasEventId && !hasAltId) return false;
    if (hasEventId && (!nonEmpty(row["event_id"]) || row["event_id"] !== expectedEventId)) {
      return false;
    }
    if (hasAltId && (!nonEmpty(row["id"]) || row["id"] !== expectedEventId)) return false;
  }
  return true;
}

export function artifactOwnershipOk(
  record: object,
  expectedTenant: string,
  expectedGoalId: string,
  pointerSha?: string,
): boolean {
  const row = record as Record<string, unknown>;
  const tenant = readId(row, "tenant_id");
  const goal = readId(row, "goal_id");
  if (!nonEmpty(tenant) || tenant !== expectedTenant) return false;
  if (!nonEmpty(goal) || goal !== expectedGoalId) return false;
  // R53-01 (A1 #1 / A2 #2): tenant/goal alone cannot prove the bytes belong to the requested
  // pointer. An artifact read MUST carry a non-empty content identity equal to the pointer sha;
  // missing OR mismatched artifact_id/sha256 fails closed even when tenant and goal match.
  // R54-02 (A1 #2 + A2 #2): EVERY present identity field must match — a matching artifact_id
  // can never mask a contradictory sha256 (or vice versa).
  if (pointerSha !== undefined) {
    const hasArtifactId = "artifact_id" in row && row["artifact_id"] !== undefined;
    const hasSha256 = "sha256" in row && row["sha256"] !== undefined;
    if (!hasArtifactId && !hasSha256) return false;
    if (hasArtifactId && (!nonEmpty(row["artifact_id"]) || row["artifact_id"] !== pointerSha)) {
      return false;
    }
    if (hasSha256 && (!nonEmpty(row["sha256"]) || row["sha256"] !== pointerSha)) return false;
  }
  return true;
}

export function eventPointerId(pointer: string): string {
  const base = pointer.split("#")[0] ?? pointer;
  return base.startsWith("event:") ? base.slice("event:".length) : "";
}

export function artifactPointerSha(pointer: string): string | undefined {
  const base = pointer.split("#")[0] ?? pointer;
  if (!base.startsWith("artifact:")) return undefined;
  const sha = base.slice("artifact:".length);
  return sha.length > 0 ? sha : undefined;
}
