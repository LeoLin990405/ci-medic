import type { GuardDetector, GuardLevel, RunawayDetection, WorkflowState } from "../../../src/orchestration/domain/types.js";
import type { HarnessSpec, Phase } from "./harness.js";

export type C4RunawayPlan = NonNullable<HarnessSpec["runaway"]>;

type C3Detector = (...args: unknown[]) => unknown;
type DomainWithRunaway = { detectRunaway?: C3Detector | undefined };

const LEVELS = new Set<GuardLevel>(["warn", "narrow_tools", "abort", "terminate", "revoke_lease", "stop"]);
const DETECTORS = new Set<GuardDetector>([
  "repeat_tool_signature",
  "phase_reentry",
  "no_progress",
  "silent",
  "causation_depth",
  "event_rate",
  "delivery_count",
]);
const PHASES = new Set<Phase>(["classify", "plan", "dispatch", "finalize", "recover"]);

function validatePlan(plan: C4RunawayPlan): void {
  if (typeof plan !== "object" || plan === null || Array.isArray(plan) || !Array.isArray(plan.levels) || plan.levels.length === 0) {
    throw new TypeError("invalid C4 runaway plan");
  }
  if (plan.levels.some((level) => level !== null && !LEVELS.has(level))) {
    throw new TypeError("invalid C4 runaway level");
  }
  if (plan.detector !== undefined && !DETECTORS.has(plan.detector as GuardDetector)) {
    throw new TypeError("invalid C4 runaway detector");
  }
  if (plan.start_phase !== undefined && !PHASES.has(plan.start_phase)) {
    throw new TypeError("invalid C4 runaway phase");
  }
  if (plan.activate_when !== undefined && plan.activate_when !== "turn_open" && plan.activate_when !== "worker_started") {
    throw new TypeError("invalid C4 runaway trigger");
  }
}

/**
 * Test-only override for C3's detector. It changes only the detector result: C4 still consumes
 * the result through the real persisted guard ladder, C3 state machine, and C2 transactions.
 */
export function withC4RunawayPlan<T extends DomainWithRunaway>(domain: T, plan?: C4RunawayPlan): T {
  if (plan === undefined) return domain;
  validatePlan(plan);
  if (typeof domain.detectRunaway !== "function") throw new TypeError("C3 detectRunaway is unavailable");

  const nextByGoal = new Map<string, number>();
  const detectRunaway: C3Detector = (stateValue, _limits, _now) => {
    const state = stateValue as WorkflowState;
    if (typeof state?.goal_id !== "string" || typeof state.phase !== "string") {
      throw new TypeError("invalid C3 runaway state");
    }
    if (plan.start_phase !== undefined && state.phase !== plan.start_phase) return null;
    if (plan.activate_when === "turn_open" && !state.turn?.open) return null;
    if (plan.activate_when === "worker_started" && !Object.values(state.tasks).some((task) => task.role === "worker" && task.started_seen)) return null;

    const index = nextByGoal.get(state.goal_id) ?? 0;
    nextByGoal.set(state.goal_id, index + 1);
    const level = plan.levels[Math.min(index, plan.levels.length - 1)] ?? null;
    if (level === null) return null;
    const taskId = state.current?.worker_task_id;
    const turnId = state.turn?.current_turn_id;
    return {
      detector: (plan.detector ?? "silent") as GuardDetector,
      level,
      observed: 1,
      threshold: 1,
      task_id: typeof taskId === "string" ? taskId : null,
      turn_id: typeof turnId === "string" ? turnId : null,
    } satisfies RunawayDetection;
  };

  return { ...domain, detectRunaway } as T;
}
