// D5 (C3-COR-01..03): Pure event correlation classifier (unknown -> duplicate -> stale -> current).
import { hasFoldedEventId } from "./folded-events.js";
import type { EventEnvelope, TimerPurpose, WorkflowState } from "./types.js";

export type EventClassification = "unknown" | "duplicate" | "stale" | "current";

export interface ExpectedTimerMeta {
  readonly purpose: TimerPurpose;
  readonly ref: string;
}

function stringArraysEqual(a: readonly string[], b: unknown): boolean {
  if (!Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function expectedTimerMeta(
  timerKey: string,
  goalId: string,
): ExpectedTimerMeta | null {
  if (timerKey === "goal:wallclock") {
    return { purpose: "goal_wallclock", ref: goalId };
  }
  const idx = timerKey.indexOf(":");
  if (idx <= 0 || idx === timerKey.length - 1) return null;
  const prefix = timerKey.slice(0, idx);
  const ref = timerKey.slice(idx + 1);
  if (prefix === "worker") return { purpose: "worker_wallclock", ref };
  if (prefix === "review") return { purpose: "review_timeout", ref };
  if (prefix === "turn") return { purpose: "turn_timeout", ref };
  return null;
}

export function classifyEvent(
  state: WorkflowState,
  event: EventEnvelope,
): EventClassification {
  if (
    hasFoldedEventId(state.folded_event_ids, event.id) ||
    (state.initialized &&
      typeof event.goal_seq === "number" &&
      Number.isSafeInteger(event.goal_seq) &&
      event.goal_seq > 0 &&
      event.goal_seq <= state.last_seq)
  ) {
    return "duplicate";
  }

  const { type, payload } = event;

  switch (type) {
    case "goal.received":
      return state.initialized ? "duplicate" : "current";

    case "operator.kill":
      return state.seen_singletons.operator_kill ? "duplicate" : "current";

    case "budget.exhausted":
      return state.seen_singletons.budget_exhausted ? "duplicate" : "current";

    case "goal.stopped":
      return state.seen_singletons.goal_stopped ? "duplicate" : "current";

    case "agent.turn.started": {
      const turnId = payload["turn_id"];
      if (typeof turnId !== "string") return "unknown";
      if (state.turn.started_ids.includes(turnId)) return "duplicate";
      return "current";
    }

    case "agent.decision":
    case "agent.turn.failed": {
      const turnId = payload["turn_id"];
      if (typeof turnId !== "string" || !state.turn.started_ids.includes(turnId)) {
        return "unknown";
      }
      if (state.turn.result_received_ids.includes(turnId)) {
        return "duplicate";
      }
      if (
        state.turn.superseded_ids.includes(turnId) ||
        state.turn.closed_ids.includes(turnId) ||
        !state.turn.open ||
        state.turn.current_turn_id !== turnId
      ) {
        return "stale";
      }
      return "current";
    }

    case "policy.allowed":
    case "policy.rejected": {
      const decId = payload["decision_event_id"];
      const turnId = payload["turn_id"];
      const tool = payload["tool"];
      if (typeof decId !== "string") return "unknown";
      const rec = state.turn.decisions_by_event_id[decId];
      if (!rec || rec.tool !== tool || rec.turn_id !== turnId) {
        return "unknown";
      }
      if (rec.adjudicated) {
        return "duplicate";
      }
      if (
        state.turn.superseded_ids.includes(rec.turn_id) ||
        state.turn.current_turn_id !== rec.turn_id ||
        state.turn.current_decision_event_id !== decId
      ) {
        return "stale";
      }
      return "current";
    }

    case "worker.started":
    case "worker.exited":
    case "task.evidence": {
      const taskId = payload["task_id"];
      const outboxId = payload["outbox_id"];
      if (typeof taskId !== "string" || typeof outboxId !== "string") return "unknown";
      const task = state.tasks[taskId];
      if (!task || task.role !== "worker") return "unknown";
      const cmd = state.commands[outboxId];
      if (!cmd || cmd.kind !== "start_worker" || cmd.task_id !== taskId) {
        return "unknown";
      }
      if (type === "task.evidence" && !task.exited_seen) {
        return "unknown";
      }
      if (
        (type === "worker.started" && task.started_seen) ||
        (type === "worker.exited" && task.exited_seen) ||
        (type === "task.evidence" && task.evidence_seen)
      ) {
        return "duplicate";
      }
      if (task.retired || state.current.worker_task_id !== taskId) {
        return "stale";
      }
      return "current";
    }

    case "worker.progress": {
      const taskId = payload["task_id"];
      const outboxId = payload["outbox_id"];
      const sampleSeq = payload["sample_seq"];
      const treeHash = payload["tree_hash"];
      if (
        typeof taskId !== "string" ||
        typeof outboxId !== "string" ||
        typeof sampleSeq !== "number" ||
        !Number.isSafeInteger(sampleSeq) ||
        sampleSeq < 1 ||
        typeof treeHash !== "string"
      ) {
        return "unknown";
      }
      const task = state.tasks[taskId];
      if (!task || task.role !== "worker") return "unknown";
      const cmd = state.commands[outboxId];
      if (!cmd || cmd.kind !== "start_worker" || cmd.task_id !== taskId) {
        return "unknown";
      }
      // R46 (R1 A1-C3 / A2-C-07): deduplicate by (outbox_id, sample_seq), not tree_hash,
      // so legitimate A -> B -> A progress is never swallowed.
      const seqKey = `${outboxId}:${sampleSeq}`;
      if (task.progress_seqs.includes(seqKey)) return "duplicate";
      if (task.retired || state.current.worker_task_id !== taskId) return "stale";
      return "current";
    }

    case "task.created": {
      const taskId = payload["task_id"];
      if (typeof taskId !== "string") return "unknown";
      const task = state.tasks[taskId];
      if (!task) return "unknown";
      const base = payload["base"] as Record<string, unknown> | null | undefined;
      if (
        payload["role"] !== task.role ||
        !stringArraysEqual(task.scope_globs, payload["scope_globs"]) ||
        !base ||
        typeof base !== "object" ||
        base["kind"] !== task.base.kind ||
        base["commit"] !== task.base.commit
      ) {
        return "unknown";
      }
      if (task.created_verified) return "duplicate";
      return "current";
    }

    case "review.started":
    case "review.passed":
    case "review.rejected": {
      const taskId = payload["task_id"];
      const outboxId = payload["outbox_id"];
      if (typeof taskId !== "string" || typeof outboxId !== "string") return "unknown";
      const task = state.tasks[taskId];
      if (!task || task.role !== "reviewer" || task.review_expectation === null) {
        return "unknown";
      }
      const cmd = state.commands[outboxId];
      if (!cmd || cmd.kind !== "run_review" || cmd.task_id !== taskId) {
        return "unknown";
      }
      const exp = task.review_expectation;
      if (
        payload["mode"] !== exp.mode ||
        payload["plan_version"] !== exp.plan_version ||
        payload["head"] !== exp.head ||
        !stringArraysEqual(exp.target_task_ids, payload["target_task_ids"])
      ) {
        return "unknown";
      }
      if (type === "review.started" && task.review_started_seen) {
        return "duplicate";
      }
      if ((type === "review.passed" || type === "review.rejected") && task.review_concluded_seen) {
        return "duplicate";
      }
      if (task.retired || state.current.review_task_id !== taskId) {
        return "stale";
      }
      return "current";
    }

    case "timer.fired": {
      const key = payload["timer_key"];
      const purpose = payload["purpose"];
      const ref = payload["ref"];
      const generation = payload["generation"];
      if (typeof key !== "string") return "unknown";
      const timerStatus = state.timers[key];
      if (timerStatus === undefined) return "unknown";
      const expected = expectedTimerMeta(key, state.goal_id);
      if (
        expected === null ||
        generation !== 1 ||
        purpose !== expected.purpose ||
        ref !== expected.ref
      ) {
        return "unknown";
      }
      if (timerStatus === "fired") return "duplicate";
      if (timerStatus === "cancelled") return "stale";
      return "current";
    }

    case "outbox.dead": {
      const outboxId = payload["outbox_id"];
      const kind = payload["kind"];
      const taskId = payload["task_id"] ?? null;
      if (typeof outboxId !== "string") return "unknown";
      const cmd = state.commands[outboxId];
      if (!cmd || cmd.kind !== kind || cmd.task_id !== taskId) {
        return "unknown";
      }
      if (cmd.dead) return "duplicate";

      if (cmd.kind === "stop_worker") {
        const task = typeof taskId === "string" ? state.tasks[taskId] : undefined;
        if (task && task.exited_seen) return "stale";
        return "current";
      }
      if (cmd.kind === "start_worker") {
        const task = typeof taskId === "string" ? state.tasks[taskId] : undefined;
        if (!task) return "unknown";
        if (task.retired && task.exited_seen) return "stale";
        if (state.current.worker_task_id === task.task_id && !task.exited_seen) {
          return "current";
        }
        return "stale";
      }
      if (cmd.kind === "run_review") {
        const task = typeof taskId === "string" ? state.tasks[taskId] : undefined;
        if (!task) return "unknown";
        if (task.retired || state.current.review_task_id !== task.task_id) {
          return "stale";
        }
        return "current";
      }
      return "unknown";
    }

    case "guard.escalated": {
      const taskId = payload["task_id"];
      const turnId = payload["turn_id"];
      const level = payload["level"];
      if (typeof taskId === "string" && state.tasks[taskId] === undefined) {
        return "unknown";
      }
      if (typeof turnId === "string" && !state.turn.started_ids.includes(turnId)) {
        return "unknown";
      }
      if (
        level !== "stop" &&
        typeof taskId === "string" &&
        state.tasks[taskId]?.retired === true
      ) {
        return "stale";
      }
      return "current";
    }

    case "outbox.enqueued": {
      const outboxId = payload["outbox_id"];
      if (typeof outboxId !== "string") return "unknown";
      if (state.commands[outboxId] !== undefined) return "duplicate";
      return "current";
    }

    case "worker.output":
    case "agent.tool.called":
    case "agent.tool.returned":
    case "goal.finished":
      return "current";

    default:
      return "unknown";
  }
}
