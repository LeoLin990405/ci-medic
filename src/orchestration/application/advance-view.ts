// The view a turn is arbitrated on (C4-TURN-01): C3 `projection(fold(events[1..cursor]))`, the
// limits the Goal's `goal.received` fixed (C3-SM-05), the turn the events record as still open,
// and the Goal row's kill flag. Pure: no clock, no store.
import { createHash } from "node:crypto";
import { GUARD_CAUSATION_DEPTH_MAX } from "./guards.js";
import type { StoredEvent } from "./scheduler.js";

export interface AdvanceView {
  goal_id: string;
  kill_requested: boolean;
  terminal: boolean;
  needs_turn: boolean;
  narrow_tools: boolean;
  phase: string;
  attempt: number;
  awaiting_seq: number;
  max_tokens: number;
  spent_tokens: number;
  max_agent_turns: number;
  spent_agent_turns: number;
  turn_token_reserve: number;
  turn_timeout_ms: number;
  open_turn_id: string | null;
  operator_kill_written: boolean;
  stop_reason: string;
  cursor: number;
  last_seq: number;
}

/** C3 `Deps = { hash(utf8) → 64hex }` (state-machine.md:20); it carries no configuration. */
export function sha256Hex(utf8: string): string {
  return createHash("sha256").update(utf8).digest("hex");
}

export function machineDeps(): { hash(utf8: string): string } {
  return { hash: sha256Hex };
}

const TERMINAL_STATES: ReadonlySet<string> = new Set(["finished", "stopped"]);

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

function numberOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function field(record: Record<string, unknown> | undefined, key: string): number | undefined {
  return numberOf(record?.[key]);
}

function text(record: Record<string, unknown> | undefined, key: string): string | undefined {
  return typeof record?.[key] === "string" ? (record[key] as string) : undefined;
}

function payloadOf(event: StoredEvent): Record<string, unknown> {
  return recordOf(event.payload) ?? {};
}

function turnIdOf(event: StoredEvent): string | undefined {
  return text(event as unknown as Record<string, unknown>, "turn_id") ?? text(payloadOf(event), "turn_id");
}

/** The turn still open per the persisted events: the last `agent.turn.started` not yet closed for its `turn_id`. */
export function openTurnOf(events: readonly StoredEvent[]): string | null {
  let open: string | null = null;
  for (const event of events) {
    const turnId = turnIdOf(event);
    if (event.type === "agent.turn.started" && turnId !== undefined) {
      open = turnId;
      continue;
    }
    if (turnId !== undefined && turnId === open && (event.type === "agent.decision" || event.type === "agent.turn.failed")) {
      open = null;
    }
  }
  return open;
}

/** `goal.received` is the only source of limits, flags and guard thresholds (C3-SM-05). */
export function receivedOf(events: readonly StoredEvent[]): Record<string, unknown> | undefined {
  const received = events.find((event) => event.type === "goal.received");
  return received === undefined ? undefined : payloadOf(received);
}

type ReceivedLimits = {
  maxTokens?: number | undefined;
  maxAgentTurns?: number | undefined;
  turnTokenReserve?: number | undefined;
  turnTimeoutMs?: number | undefined;
};

function limitsOf(events: readonly StoredEvent[]): ReceivedLimits {
  const received = receivedOf(events);
  const budget = recordOf(received?.["budget"]);
  const limits = recordOf(received?.["limits_snapshot"]);
  return {
    ...(field(budget, "max_tokens") !== undefined ? { maxTokens: field(budget, "max_tokens") } : {}),
    ...(field(budget, "max_agent_turns") !== undefined ? { maxAgentTurns: field(budget, "max_agent_turns") } : {}),
    ...(field(limits, "turn_token_reserve") !== undefined ? { turnTokenReserve: field(limits, "turn_token_reserve") } : {}),
    ...(field(limits, "turn_timeout_ms") !== undefined ? { turnTimeoutMs: field(limits, "turn_timeout_ms") } : {}),
  };
}

/** The whole `limits_snapshot` of `goal.received`: the second argument of C3 `detectRunaway(state, limits, now_ts)`. */
export function limitsSnapshotOf(events: readonly StoredEvent[]): Record<string, unknown> {
  return recordOf(receivedOf(events)?.["limits_snapshot"]) ?? {};
}

/** The runaway ladder (C4-GRD-03), lowest first. */
export const GUARD_LEVELS: readonly string[] = ["warn", "narrow_tools", "abort", "terminate", "revoke_lease", "stop"];

export function guardLevelIndex(level: unknown): number {
  return typeof level === "string" ? GUARD_LEVELS.indexOf(level) : -1;
}

/**
 * Highest `guard.escalated` level on the pre-a6eca25d baseline (C3-RUN-02), excluding L0
 * `resource_*` rows (H-43 / C3-RUN-02a [l0-cross-batch], amendments-register §2.16 X-3): two L0
 * resource events split by a batch cap or a host restart must not escalate the recorded level or
 * trigger `revoke_lease`. A `resource_*` detector recorded above L0 is not an L0 event and still
 * counts (R26-05).
 */
export function recordedGuardLevelOf(events: readonly StoredEvent[]): number {
  let highest = -1;
  for (const event of events) {
    if (event.type !== "guard.escalated") continue;
    const payload = payloadOf(event);
    const detector = payload["detector"];
    if (payload["level"] === "warn" && typeof detector === "string" && detector.startsWith("resource_")) continue;
    highest = Math.max(highest, guardLevelIndex(payload["level"]));
  }
  return highest;
}

/**
 * The causation-depth threshold of a Goal for the turn's own writes. `goal.received.payload.
 * limits_snapshot` is its only source (C3-SM-05); an omitted field keeps the guard default. It is
 * never read off the Goal projection row, which does not carry the snapshot: a row without the
 * field would silently widen a smaller snapshot limit to the default (R19-05, C4-GRD-02).
 */
export function causationDepthLimitOf(events: readonly StoredEvent[]): number {
  return guardLimitsOf(events).guard_causation_depth_max ?? GUARD_CAUSATION_DEPTH_MAX;
}

/** L3 thresholds from `goal.received.limits_snapshot`; omitted fields keep the guard defaults. */
export function guardLimitsOf(events: readonly StoredEvent[]): {
  guard_delivery_max?: number | undefined;
  guard_causation_depth_max?: number | undefined;
  guard_events_per_minute_max?: number | undefined;
} {
  const limits = recordOf(receivedOf(events)?.["limits_snapshot"]);
  const deliveryMax = field(limits, "guard_delivery_max");
  const causationDepthMax = field(limits, "guard_causation_depth_max");
  const eventsPerMinuteMax = field(limits, "guard_events_per_minute_max");
  return {
    ...(deliveryMax !== undefined ? { guard_delivery_max: deliveryMax } : {}),
    ...(causationDepthMax !== undefined ? { guard_causation_depth_max: causationDepthMax } : {}),
    ...(eventsPerMinuteMax !== undefined ? { guard_events_per_minute_max: eventsPerMinuteMax } : {}),
  };
}

/**
 * Build the view from the projection of the fold at the cursor. A projection that is already a
 * view-shaped record (a view double) keeps its own fields; otherwise every field comes from the
 * C3 projection shape `{ state, size, outcome, stop_reason, spent, awaiting, needs_turn, guard_narrowed, tasks }`.
 */
export function advanceView(input: {
  goalId: string;
  projection: unknown;
  events: readonly StoredEvent[];
  killRequested: boolean;
  cursor: number;
  lastSeq: number;
  /** The Goal row as the transaction read it; authoritative for terminal state when no batch state exists. */
  row?: unknown;
}): AdvanceView {
  const projection = recordOf(input.projection) ?? {};
  const row = recordOf(input.row) ?? {};
  const awaiting = recordOf(projection["awaiting"]);
  const spent = recordOf(projection["spent"]);
  const limits = limitsOf(input.events);
  const state = text(projection, "state") ?? text(row, "state") ?? "";
  return {
    goal_id: input.goalId,
    kill_requested: input.killRequested || row["kill_requested"] === true || projection["kill_requested"] === true,
    terminal: TERMINAL_STATES.has(state) || projection["terminal"] === true || row["terminal"] === true,
    needs_turn: typeof projection["needs_turn"] === "boolean" ? projection["needs_turn"] : row["needs_turn"] === true,
    narrow_tools: projection["guard_narrowed"] === true || projection["narrow_tools"] === true,
    phase: text(awaiting, "phase") ?? text(projection, "phase") ?? (state.length > 0 ? state : "dispatch"),
    attempt: field(awaiting, "attempt") ?? field(projection, "attempt") ?? 1,
    awaiting_seq: field(awaiting, "awaiting_seq") ?? field(projection, "awaiting_seq") ?? 0,
    max_tokens: limits.maxTokens ?? field(projection, "max_tokens") ?? 0,
    spent_tokens: field(spent, "tokens") ?? field(projection, "spent_tokens") ?? 0,
    max_agent_turns: limits.maxAgentTurns ?? field(projection, "max_agent_turns") ?? 0,
    spent_agent_turns: field(spent, "agent_turns") ?? field(projection, "spent_agent_turns") ?? 0,
    turn_token_reserve: limits.turnTokenReserve ?? field(projection, "turn_token_reserve") ?? 0,
    turn_timeout_ms: limits.turnTimeoutMs ?? field(projection, "turn_timeout_ms") ?? 0,
    open_turn_id: openTurnOf(input.events),
    operator_kill_written: input.events.some((event) => event.type === "operator.kill"),
    stop_reason: text(projection, "stop_reason") ?? text(row, "stop_reason") ?? "",
    cursor: input.cursor,
    last_seq: input.lastSeq,
  };
}
