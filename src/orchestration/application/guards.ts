// Scheduling-side guards. C2 and C3 are injected.

export interface SpawnView {
  kill_requested: boolean;
  terminal: boolean;
  stop_requested: boolean;
  spent_worker_runs: number;
  max_worker_runs: number;
}

export type SpawnDecision =
  | { admitted: true }
  | { admitted: false; reason: "kill_requested" | "budget_exhausted" | "terminal" | "stop_requested" };

export function reviewSpawn(view: SpawnView): SpawnDecision {
  if (view.kill_requested) return { admitted: false, reason: "kill_requested" };
  if (view.terminal) return { admitted: false, reason: "terminal" };
  if (view.stop_requested) return { admitted: false, reason: "stop_requested" };
  if (view.spent_worker_runs >= view.max_worker_runs) return { admitted: false, reason: "budget_exhausted" };
  return { admitted: true };
}

/** A refused Worker start never spawns. The exit event is the caller's to append. */
export function finishRefusedStart(decision: SpawnDecision):
  | { spawn: false; event: { type: "worker.exited"; reason: "cancelled" } }
  | { spawn: true } {
  if (decision.admitted) return { spawn: true };
  return { spawn: false, event: { type: "worker.exited", reason: "cancelled" } };
}

export const GUARD_CAUSATION_DEPTH_MAX = 32;
export const GUARD_EVENTS_PER_MINUTE_MAX = 300;
export const GUARD_DELIVERY_MAX = 5;

/** `count` is the 1-based delivery number from `noteDelivery`. The `max`-th still processes. */
export function deliveryDisposition(count: number, max: number): "process" | "dead_letter" {
  return count > max ? "dead_letter" : "process";
}

export interface SystemLoopObservation {
  causationDepth: number;
  recentEventCount: number;
  deliveryCount: number;
  causationDepthMax?: number;
  eventsPerMinuteMax?: number;
  deliveryMax?: number;
}

export interface SystemLoopHit {
  detector: "causation_depth" | "event_rate" | "delivery_count";
  observed: number;
  threshold: number;
}

interface FilledObservation {
  causationDepth: number;
  recentEventCount: number;
  deliveryCount: number;
  causationDepthMax: number;
  eventsPerMinuteMax: number;
  deliveryMax: number;
}

/** Extension point: a new L3 detector is another pure function in this table. */
export const systemLoopDetectors: Array<(obs: FilledObservation) => SystemLoopHit | undefined> = [
  (obs) =>
    obs.causationDepth > obs.causationDepthMax
      ? { detector: "causation_depth", observed: obs.causationDepth, threshold: obs.causationDepthMax }
      : undefined,
  (obs) =>
    obs.recentEventCount > obs.eventsPerMinuteMax
      ? { detector: "event_rate", observed: obs.recentEventCount, threshold: obs.eventsPerMinuteMax }
      : undefined,
  (obs) =>
    deliveryDisposition(obs.deliveryCount, obs.deliveryMax) === "dead_letter"
      ? { detector: "delivery_count", observed: obs.deliveryCount, threshold: obs.deliveryMax }
      : undefined,
];

export function systemLoopBreach(obs: SystemLoopObservation): SystemLoopHit | undefined {
  const filled: FilledObservation = {
    causationDepth: obs.causationDepth,
    recentEventCount: obs.recentEventCount,
    deliveryCount: obs.deliveryCount,
    causationDepthMax: obs.causationDepthMax ?? GUARD_CAUSATION_DEPTH_MAX,
    eventsPerMinuteMax: obs.eventsPerMinuteMax ?? GUARD_EVENTS_PER_MINUTE_MAX,
    deliveryMax: obs.deliveryMax ?? GUARD_DELIVERY_MAX,
  };
  for (const detect of systemLoopDetectors) {
    const hit = detect(filled);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

export interface SystemLoopStop {
  goalId: string;
  detector: string;
  observed: number;
  threshold: number;
  poisonedSeq: number;
  openWorkerTaskIds: readonly string[];
  producedEvents: readonly { type: string; reason?: string; summary?: string; side_effects?: unknown }[];
  projection?: unknown;
  cursor?: number;
  store: {
    withEmergencyTx(
      goalId: string,
      run: (tx: {
        deadLetter(row: { goal_id: string; seq: number; detector: string }): void;
        append(event: { type: string; level?: string; detector?: string; observed?: number; threshold?: number; reason?: string; summary?: string; side_effects?: unknown }): void;
        enqueue(command: string): void;
        writeProjection(projection: unknown, source: string): void;
        writeCursor?(cursor: number): void;
      }) => void,
    ): void;
  };
}

export function stopForSystemLoop(input: SystemLoopStop): void {
  input.store.withEmergencyTx(input.goalId, (tx) => {
    tx.deadLetter({ goal_id: input.goalId, seq: input.poisonedSeq, detector: input.detector });
    tx.append({
      type: "guard.escalated",
      level: "stop",
      detector: input.detector,
      observed: input.observed,
      threshold: input.threshold,
    });
    for (const event of input.producedEvents) tx.append({ ...event });
    for (const taskId of input.openWorkerTaskIds) tx.enqueue(`stop_worker:${taskId}`);
    tx.writeProjection(input.projection ?? {}, "emergency");
    tx.writeCursor?.(input.cursor ?? input.poisonedSeq);
  });
}

export const LADDER_LEVELS = ["warn", "narrow_tools", "abort", "terminate", "revoke_lease", "stop"] as const;

export function planLadder(recorded: string | null, returned: string): string[] {
  const to = LADDER_LEVELS.findIndex((level) => level === returned);
  if (to < 0) return [];
  const from = recorded === null ? -1 : LADDER_LEVELS.findIndex((level) => level === recorded);
  if (from < 0 && recorded !== null) return [];
  if (from >= to) return [];
  return [...LADDER_LEVELS.slice(from + 1, to + 1)];
}

const NARROW_TOOLS = ["finish", "stop"];

export interface LadderAdvanceInput {
  recorded: string | null;
  returned: string;
  openTurn: boolean;
  unfinishedWorkerIds: readonly string[];
  allowedTools: readonly string[];
  holdsNewEpoch: boolean;
  narrowApplied: boolean;
}

export interface LadderAdvance {
  events: Array<{ type: "guard.escalated"; level: string }>;
  recordedNow: string | null;
  blockNewTurns: boolean;
  toolMode?: "narrowed";
  allowedTools?: string[];
  abortReason?: "runaway";
  enqueued: Array<{ command: string; reason: "stop"; grace_ms: 5000 }>;
  revokeLease: boolean;
}

function levelIndex(level: string | null): number {
  if (level === null) return -1;
  return LADDER_LEVELS.findIndex((item) => item === level);
}

function levelComplete(level: string | null, input: LadderAdvanceInput): boolean {
  if (level === null || level === "warn" || level === "stop") return true;
  if (level === "narrow_tools") return input.narrowApplied;
  if (level === "abort") return !input.openTurn;
  if (level === "terminate") return input.unfinishedWorkerIds.length === 0;
  if (level === "revoke_lease") return input.holdsNewEpoch;
  return false;
}

export function advanceLadder(input: LadderAdvanceInput): LadderAdvance {
  const blocked = levelIndex(input.recorded) >= levelIndex("abort");
  const idle: LadderAdvance = {
    events: [],
    recordedNow: input.recorded,
    blockNewTurns: blocked,
    enqueued: [],
    revokeLease: false,
  };
  if (!levelComplete(input.recorded, input)) return idle;
  const next = planLadder(input.recorded, input.returned)[0];
  if (next === undefined) return idle;
  const advance: LadderAdvance = {
    events: [{ type: "guard.escalated", level: next }],
    recordedNow: next,
    blockNewTurns: levelIndex(next) >= levelIndex("abort"),
    enqueued: [],
    revokeLease: next === "revoke_lease",
  };
  if (next === "narrow_tools") {
    advance.toolMode = "narrowed";
    advance.allowedTools = input.allowedTools.filter((tool) => NARROW_TOOLS.includes(tool));
  }
  if (next === "abort") advance.abortReason = "runaway";
  if (next === "terminate") {
    advance.enqueued = input.unfinishedWorkerIds.map((taskId) => ({
      command: `stop_worker:${taskId}`,
      reason: "stop",
      grace_ms: 5000,
    }));
  }
  return advance;
}

export function countsTowardEventRate(eventType: string): boolean {
  return eventType !== "worker.output";
}

const GUARD_TICK_MS = 1_000;

export function createGuardSchedule(deps: { detect(reason: "commit" | "tool" | "second"): void }): {
  afterCommit(): void;
  afterToolCalled(): void;
  tick(nowMs: number): void;
} {
  let lastSecond: number | undefined;
  return {
    afterCommit() {
      deps.detect("commit");
    },
    afterToolCalled() {
      deps.detect("tool");
    },
    tick(nowMs) {
      if (lastSecond !== undefined && nowMs - lastSecond < GUARD_TICK_MS) return;
      deps.detect("second");
      lastSecond = nowMs;
    },
  };
}
