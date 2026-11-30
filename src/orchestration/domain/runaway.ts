// D8 (C3-RUN-01..02): Four L2 runaway detectors, monotonic latched L2 ladder, and R41 L0 exclusion.
import { parseIsoUtcMs } from "./budget.js";
import { DECISION_PHASES, TERMINAL_PHASES } from "./types.js";
import type {
  DecisionPhase,
  GuardDetector,
  GuardLevel,
  LimitsSnapshot,
  RunawayDetection,
  WorkflowState,
} from "./types.js";

const GUARD_LADDER: readonly GuardLevel[] = Object.freeze([
  "warn",
  "narrow_tools",
  "abort",
  "terminate",
  "revoke_lease",
  "stop",
]);

interface DetectorObservation {
  readonly detector: GuardDetector;
  readonly observed: number;
  readonly threshold: number;
  readonly task_id: string | null;
  readonly turn_id: string | null;
}

type DetectorFn = (
  state: WorkflowState,
  limits: LimitsSnapshot,
  nowMs: number,
) => DetectorObservation | null;

function nextLadderLevel(highest: GuardLevel | null): GuardLevel | null {
  if (highest === null) return "warn";
  const idx = GUARD_LADDER.indexOf(highest);
  if (idx < 0 || idx + 1 >= GUARD_LADDER.length) return null;
  return GUARD_LADDER[idx + 1] ?? null;
}

function detectSilent(
  state: WorkflowState,
  limits: LimitsSnapshot,
  nowMs: number,
): DetectorObservation | null {
  const wid = state.current.worker_task_id;
  if (wid === null) return null;
  const task = state.tasks[wid];
  if (!task || task.role !== "worker" || task.state !== "running" || task.retired || task.exited_seen) {
    return null;
  }
  if (task.started_ts === null || !Number.isFinite(nowMs)) return null;

  let lastActivityMs = parseIsoUtcMs(task.started_ts);
  if (task.last_output_ts !== null) {
    const outMs = parseIsoUtcMs(task.last_output_ts);
    if (Number.isFinite(outMs) && outMs > lastActivityMs) lastActivityMs = outMs;
  }
  if (task.last_progress_ts !== null) {
    const progMs = parseIsoUtcMs(task.last_progress_ts);
    if (Number.isFinite(progMs) && progMs > lastActivityMs) lastActivityMs = progMs;
  }
  if (!Number.isFinite(lastActivityMs)) return null;

  const elapsedMs = nowMs - lastActivityMs;
  const thresholdS = limits.guard_silent_s;
  if (elapsedMs >= thresholdS * 1000) {
    return {
      detector: "silent",
      observed: Math.floor(elapsedMs / 1000),
      threshold: thresholdS,
      task_id: task.task_id,
      turn_id: null,
    };
  }
  return null;
}

function detectRepeatToolSignature(
  state: WorkflowState,
  limits: LimitsSnapshot,
): DetectorObservation | null {
  const threshold = limits.guard_repeat_tool_n;

  // 1. Worker-side: last N non-null tool_signature values are all identical
  const wid = state.current.worker_task_id;
  if (wid !== null) {
    const task = state.tasks[wid];
    if (task && !task.retired && !task.exited_seen && task.worker_signatures.length >= threshold) {
      const sigs = task.worker_signatures;
      const tailSig = sigs[sigs.length - 1];
      if (tailSig !== undefined) {
        let runLen = 0;
        for (let i = sigs.length - 1; i >= 0; i -= 1) {
          if (sigs[i] === tailSig) {
            runLen += 1;
          } else {
            break;
          }
        }
        if (runLen >= threshold) {
          return {
            detector: "repeat_tool_signature",
            observed: runLen,
            threshold,
            task_id: task.task_id,
            turn_id: null,
          };
        }
      }
    }
  }

  // 2. Super-agent-side: current decision phase visit across turns only (C8 U4-21, R4 A1-C2)
  if (DECISION_PHASES.includes(state.phase as DecisionPhase)) {
    const visitKey = String(state.counters.phase_visit_seq);
    const counts = state.guard.agent_signatures[visitKey];
    if (counts !== undefined) {
      const lastTurns = state.guard.agent_signature_last_turn[visitKey] ?? {};
      for (const [sig, count] of Object.entries(counts)) {
        if (count >= threshold) {
          return {
            detector: "repeat_tool_signature",
            observed: count,
            threshold,
            task_id: null,
            turn_id: lastTurns[sig] ?? state.turn.current_turn_id,
          };
        }
      }
    }
  }

  return null;
}

function detectNoProgress(
  state: WorkflowState,
  limits: LimitsSnapshot,
): DetectorObservation | null {
  const threshold = limits.guard_no_progress_turns;
  const observed = state.counters.turns_since_progress;
  if (observed >= threshold) {
    return {
      detector: "no_progress",
      observed,
      threshold,
      task_id: null,
      turn_id: null,
    };
  }
  return null;
}

function detectPhaseReentry(
  state: WorkflowState,
  limits: LimitsSnapshot,
): DetectorObservation | null {
  const threshold = limits.guard_phase_reentry_n;
  const observed = state.counters.phase_entries[state.phase] ?? 0;
  if (observed >= threshold) {
    return {
      detector: "phase_reentry",
      observed,
      threshold,
      task_id: null,
      turn_id: null,
    };
  }
  return null;
}

// Ordered detector table (design.md §7 extension point):
// silent -> repeat_tool_signature -> no_progress -> phase_reentry
const L2_DETECTORS: readonly DetectorFn[] = Object.freeze([
  (s, l, nowMs) => detectSilent(s, l, nowMs),
  (s, l) => detectRepeatToolSignature(s, l),
  (s, l) => detectNoProgress(s, l),
  (s, l) => detectPhaseReentry(s, l),
]);

export function detectRunaway(
  state: WorkflowState,
  limits: LimitsSnapshot,
  nowTs: string,
): RunawayDetection | null {
  if (!state.initialized || TERMINAL_PHASES.includes(state.phase)) {
    return null;
  }

  // R41 (C3-RUN-02): While any Worker task has terminating=runaway set by an L0 detector
  // without its paired worker.exited folded yet, L0 does not enter the L2 ladder.
  for (const task of Object.values(state.tasks)) {
    if (
      task.role === "worker" &&
      task.terminating === "runaway" &&
      task.terminating_guard_layer === "L0" &&
      !task.exited_seen
    ) {
      return null;
    }
  }

  const nextLevel = nextLadderLevel(state.guard.highest_level);
  if (nextLevel === null) {
    return null;
  }

  // R5 A1-C2 / A2-C-03 (C3-RUN-02): Once latched (>= abort), always continue advancing using the
  // latched episode's detector, target, and observed/threshold values until stop — never allow
  // another detector (e.g. silent after repeat_tool_signature) to overwrite attribution.
  if (state.guard.latched) {
    return {
      detector: state.guard.latched_detector ?? "silent",
      level: nextLevel,
      observed: state.guard.latched_observed ?? state.guard.last_escalated?.observed ?? 1,
      threshold: state.guard.latched_threshold ?? state.guard.last_escalated?.threshold ?? 1,
      task_id: state.guard.latched_task_id,
      turn_id: state.guard.latched_turn_id,
    };
  }

  const nowMs = parseIsoUtcMs(nowTs);
  for (const detectorFn of L2_DETECTORS) {
    const hit = detectorFn(state, limits, nowMs);
    if (hit !== null) {
      return {
        detector: hit.detector,
        level: nextLevel,
        observed: hit.observed,
        threshold: hit.threshold,
        task_id: hit.task_id,
        turn_id: hit.turn_id,
      };
    }
  }

  return null;
}
