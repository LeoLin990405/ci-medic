// D6 / D1 (C3-SM-02): Single allowedTools table shared by Policy and state machine.
import { retryCounterKey } from "./types.js";
import type { DecisionTool, LimitsSnapshot, WorkflowState } from "./types.js";

const NARROWED_ALLOWED = new Set<DecisionTool>(["finish", "stop"]);
export const V1_MAX_REPLAN = 1;

// R5 A2-C-04 (Design D-4, C3-SM-02, C3-POL-04): Single effective replan cap shared by
// allowedTools, Policy, and enterRecover so max_replan > 1 in snapshot never deadlocks.
export function effectiveMaxReplan(limits: Pick<LimitsSnapshot, "max_replan">): number {
  return Math.min(limits.max_replan, V1_MAX_REPLAN);
}

function baseAllowedTools(state: WorkflowState): DecisionTool[] {
  switch (state.phase) {
    case "classify":
      return ["classify", "stop"];
    case "plan":
      return ["submit_plan", "stop"];
    case "dispatch":
      return ["dispatch", "stop"];
    case "finalize":
      return ["finish", "stop"];
    case "recover": {
      const canReplan =
        state.size === "large" && state.counters.replans < effectiveMaxReplan(state.limits);

      if (state.current.recover_reason === "final_review_failed" || state.current.failed_task_id === null) {
        return canReplan ? ["replan", "stop"] : [];
      }

      const failedTask = state.tasks[state.current.failed_task_id];
      if (!failedTask) {
        return canReplan ? ["replan", "stop"] : [];
      }

      const key = retryCounterKey(failedTask.plan_version, failedTask.step_id);
      const retriesUsed = state.counters.retries[key] ?? 0;
      const canRetry =
        failedTask.retry_of === null && retriesUsed < state.limits.max_retry_per_step;

      if (state.size === "large") {
        if (canRetry && canReplan) return ["retry", "replan", "stop"];
        if (canRetry) return ["retry", "stop"];
        if (canReplan) return ["replan", "stop"];
        return [];
      }

      return canRetry ? ["retry", "stop"] : [];
    }
    case "working":
    case "reviewing":
    case "final_review":
    case "finished":
    case "stopped":
      return [];
  }
}

export function allowedTools(state: WorkflowState): DecisionTool[] {
  const tools = baseAllowedTools(state);
  if (!state.guard_narrowed) return tools;
  return tools.filter((tool) => NARROWED_ALLOWED.has(tool));
}
