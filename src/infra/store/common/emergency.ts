// L3 emergency writes. The entry matrix allows the event names. These checks
// keep the level, detector, stop reason, order, and projection source.
import { EntryNotAllowed, ProjectionMismatch } from "../errors.js";
import type { EventDraft } from "./prepare.js";

const L3_DETECTORS = new Set(["delivery_count", "event_rate", "causation_depth"]);

function payloadOf(payload: unknown): Record<string, unknown> {
  if (typeof payload === "object" && payload !== null && !Array.isArray(payload)) {
    return payload as Record<string, unknown>;
  }
  return {};
}

export function assertEmergencyEvent(draft: EventDraft, goalId: string): void {
  const payload = payloadOf(draft.payload);
  if (draft.type === "guard.escalated") {
    const detector = payload["detector"];
    if (payload["level"] === "stop" && typeof detector === "string" && L3_DETECTORS.has(detector)) return;
    throw new EntryNotAllowed({ goal_id: goalId });
  }
  if (draft.type === "goal.stopped") {
    if (payload["reason"] === "internal_error") return;
    throw new EntryNotAllowed({ goal_id: goalId });
  }
  if (draft.type === "outbox.enqueued") {
    if (payload["kind"] === "stop_worker") return;
    throw new EntryNotAllowed({ goal_id: goalId });
  }
}

export function assertEmergencyOrder(types: readonly string[], goalId: string): void {
  const stoppedAt = types.indexOf("goal.stopped");
  if (stoppedAt < 0) return;
  if (types.lastIndexOf("guard.escalated") > stoppedAt) throw new EntryNotAllowed({ goal_id: goalId });
}

export function assertEmergencyProjectionSource(source: string | undefined, goalId: string): void {
  if (source !== "emergency") throw new EntryNotAllowed({ goal_id: goalId });
}

/**
 * R11-07: the STRICT allowlist of projection fields withEmergencyTx may
 * write: state, stop_reason and the source. needs_turn is a derived field
 * (C2-GUARD-01) and budget/result fields are the normal path's, so a legal
 * L3 stop batch carrying any other field is refused whole, on both backends.
 */
const EMERGENCY_PROJECTION_FIELDS: ReadonlySet<string> = new Set(["state", "stop_reason", "projection_source"]);

export function assertEmergencyProjectionPatch(
  patch: { readonly projection_source?: string },
  goalId: string,
): void {
  assertEmergencyProjectionSource(patch.projection_source, goalId);
  assertEmergencyProjectionKeys(patch, goalId);
}

/**
 * The allowlist half of assertEmergencyProjectionPatch, read off the caller's
 * own keys. A caller that normalizes a projection patch first drops every
 * field the allowlist has never seen, so an unknown field would be silently
 * stripped instead of refused (C2-GUARD-01). Both backends must refuse it.
 */
export function assertEmergencyProjectionKeys(patch: object, goalId: string): void {
  for (const key of Object.keys(patch)) {
    if (!EMERGENCY_PROJECTION_FIELDS.has(key)) throw new EntryNotAllowed({ goal_id: goalId });
  }
}

export interface EmergencyEventFact {
  readonly type: string;
  readonly payload: Record<string, unknown>;
}

export interface EmergencyDeadFact {
  readonly consumer: string;
  readonly seq: number;
  readonly detector: string;
}

export interface EmergencyCursorFact {
  readonly consumer: string;
  readonly seq: number;
}

export interface EmergencyCommitFact {
  readonly goalId: string;
  readonly alreadyStopped: boolean;
  readonly staged: readonly EmergencyEventFact[];
  readonly projection: { readonly state?: string; readonly stop_reason?: string; readonly projection_source?: string };
  readonly deadLetters: readonly EmergencyDeadFact[];
  readonly cursors: readonly EmergencyCursorFact[];
  /** Cursor positions already committed before this transaction. Not a write. */
  readonly heldCursors: readonly EmergencyCursorFact[];
  readonly commandWrites: boolean;
  readonly stopTaskIds: readonly string[];
  readonly unexitedTaskIds: readonly string[];
}

function l3Stop(event: EmergencyEventFact): boolean {
  const detector = event.payload["detector"];
  return event.type === "guard.escalated"
    && event.payload["level"] === "stop"
    && typeof detector === "string"
    && L3_DETECTORS.has(detector);
}

/** Parse `consumer:seq:detector` keys written by both engines. */
export function deadLetterFacts(keys: readonly string[]): EmergencyDeadFact[] {
  const out: EmergencyDeadFact[] = [];
  for (const key of keys) {
    const match = /^(.+):(\d+):(.+)$/.exec(key);
    const consumer = match?.[1];
    const seqText = match?.[2];
    const detector = match?.[3];
    if (consumer === undefined || seqText === undefined || detector === undefined) continue;
    out.push({ consumer, seq: Number(seqText), detector });
  }
  return out;
}

function poisonAdvanced(fact: EmergencyCommitFact): boolean {
  const cursors = [...fact.cursors, ...fact.heldCursors];
  return fact.deadLetters.some((letter) => cursors.some((cursor) => cursor.consumer === letter.consumer && cursor.seq === letter.seq));
}

/**
 * Commit either a no-op, a dead-letter replay on an already stopped Goal, or
 * one complete emergency stop. A missing piece rolls the transaction back.
 * A projection write is a write: on an already stopped Goal it comes with a
 * dead-letter replay or with the stop itself, never on its own.
 */
export function assertEmergencyCommit(fact: EmergencyCommitFact): void {
  const stopped = fact.staged.filter((event) => event.type === "goal.stopped");
  const becomingTerminal = stopped.length > 0 || fact.staged.some((event) => event.type === "goal.finished");
  if (fact.projection.projection_source === "emergency" && !fact.alreadyStopped && !becomingTerminal) {
    throw new EntryNotAllowed({ goal_id: fact.goalId });
  }
  const wroteProjection = fact.projection.state !== undefined
    || fact.projection.stop_reason !== undefined
    || fact.projection.projection_source !== undefined;
  const quiet = fact.staged.length === 0 && fact.deadLetters.length === 0 && fact.cursors.length === 0
    && !fact.commandWrites && !wroteProjection;
  if (quiet) return;
  if (fact.alreadyStopped && fact.staged.length === 0 && !fact.commandWrites && !wroteProjection) return;
  if (stopped.length !== 1) throw new ProjectionMismatch({ goal_id: fact.goalId });
  const reason = stopped[0]?.payload["reason"];
  if (reason !== "internal_error") throw new EntryNotAllowed({ goal_id: fact.goalId });
  const patch = fact.projection;
  if (patch.state !== "stopped" || patch.stop_reason !== reason || patch.projection_source !== "emergency") {
    throw new ProjectionMismatch({ goal_id: fact.goalId });
  }
  const stopAt = fact.staged.findIndex((event) => event.type === "goal.stopped");
  const guardBefore = fact.staged.slice(0, stopAt).some(l3Stop);
  if (!guardBefore || !poisonAdvanced(fact)) throw new ProjectionMismatch({ goal_id: fact.goalId });
  for (const taskId of fact.unexitedTaskIds) {
    if (!fact.stopTaskIds.includes(taskId)) throw new ProjectionMismatch({ goal_id: fact.goalId });
  }
}
