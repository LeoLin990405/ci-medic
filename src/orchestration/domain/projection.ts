// D1 (C3-GOAL-02, C3-SM-01): Pure Goal projection view.
import type { GoalProjection, TaskProjection, WorkflowState } from "./types.js";

export function projection(state: WorkflowState): GoalProjection {
  const tasks: TaskProjection[] = [];
  for (const taskId of state.task_order) {
    const t = state.tasks[taskId];
    if (!t) continue;
    const hasResult = t.exited_seen || t.evidence_seen || t.review_concluded_seen;
    tasks.push({
      id: t.task_id,
      task_id: t.task_id,
      role: t.role,
      executor: t.executor,
      objective: t.objective,
      scope_globs: [...t.scope_globs],
      step_id: t.step_id,
      plan_version: t.plan_version,
      attempt: t.attempt,
      retry_of: t.retry_of,
      state: t.state,
      failure: t.failure,
      exited_reason: t.exited_reason,
      result: hasResult
        ? {
            exit_reason: t.exited_reason,
            exit_code: t.exit_code ?? null,
            files_changed: t.files_changed ?? 0,
            review_failed: t.review_failed ?? null,
          }
        : null,
      retired: t.retired,
    });
  }

  return {
    state: state.phase,
    size: state.size,
    outcome: state.outcome,
    stop_reason: state.stop_reason,
    spent: state.spent,
    awaiting: state.turn.awaiting,
    needs_turn: state.turn.awaiting !== null,
    guard_narrowed: state.guard_narrowed,
    tasks,
  };
}
