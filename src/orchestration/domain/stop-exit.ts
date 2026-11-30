// D7 (C3-SM-04): Unified stop exit and persisted-facts emergencyStop (R29).
import { markTurnSuperseded } from "./budget.js";
import type {
  Effect,
  EmergencyStopFacts,
  EventEnvelope,
  SideEffectEntry,
  StopReason,
  TimerStatus,
  WorkerHandle,
  WorkflowState,
} from "./types.js";
import { truncateUtf8Bytes } from "./utf8.js";

const MAX_SUMMARY_BYTES = 4000;

export function handleToSideEffect(
  taskId: string,
  handle: WorkerHandle | null,
  exited: boolean,
): SideEffectEntry | null {
  if (handle !== null) {
    const finalState: SideEffectEntry["final_state"] = exited ? "exited" : "terminating";
    if (typeof handle.container_name === "string" && handle.container_name.length > 0) {
      return {
        kind: "container",
        ref: handle.container_name,
        final_state: finalState,
      };
    }
    if (typeof handle.pgid === "number") {
      return {
        kind: "process_group",
        ref: `${handle.host_id}:${handle.pgid}`,
        final_state: finalState,
      };
    }
    return {
      kind: "process_group",
      ref: `${handle.host_id}:unknown`,
      final_state: finalState,
    };
  }
  if (!exited) {
    return {
      kind: "process_group",
      ref: `pending:${taskId}`,
      final_state: "unknown",
    };
  }
  return null;
}

export function buildSideEffectsFromState(state: WorkflowState): SideEffectEntry[] {
  const entries: SideEffectEntry[] = [];
  for (const taskId of state.task_order) {
    const t = state.tasks[taskId];
    if (!t || t.role !== "worker") continue;
    entries.push({
      kind: "workspace",
      ref: t.workspace_ref,
      final_state: "retained",
    });
    const proc = handleToSideEffect(t.task_id, t.handle, t.exited_seen);
    if (proc !== null) {
      entries.push(proc);
    }
  }
  return entries;
}

export function activeTimerKeysInCancelOrder(
  timers: Readonly<Record<string, TimerStatus>>,
): string[] {
  const keys: string[] = [];
  for (const [key, status] of Object.entries(timers)) {
    if (status === "active") keys.push(key);
  }
  keys.sort();
  return keys;
}

export function cancelAllActiveTimers(
  timers: Readonly<Record<string, TimerStatus>>,
): { nextTimers: Record<string, TimerStatus>; effects: Effect[] } {
  const keys = activeTimerKeysInCancelOrder(timers);
  const nextTimers: Record<string, TimerStatus> = { ...timers };
  const effects: Effect[] = [];
  for (const key of keys) {
    nextTimers[key] = "cancelled";
    effects.push({ type: "cancel_timer", key });
  }
  return { nextTimers, effects };
}

export function makeStopWorkerEffect(taskId: string, isKill: boolean): Effect {
  if (isKill) {
    return {
      type: "enqueue",
      kind: "stop_worker",
      task_id: taskId,
      idem_key: `stop_worker:${taskId}:kill`,
      payload: {
        task_id: taskId,
        reason: "kill",
        grace_ms: 2000,
      },
    };
  }
  return {
    type: "enqueue",
    kind: "stop_worker",
    task_id: taskId,
    idem_key: `stop_worker:${taskId}`,
    payload: {
      task_id: taskId,
      reason: "stop",
      grace_ms: 5000,
    },
  };
}

export function unifiedStopExit(
  state: WorkflowState,
  trigger: EventEnvelope,
  reason: StopReason,
  summary: string,
  options: { readonly emitGoalStopped?: boolean } = {},
): { state: WorkflowState; effects: Effect[] } {
  const emitGoalStopped = options.emitGoalStopped !== false;
  const isKill = reason === "kill_switch";
  const effects: Effect[] = [];

  if (emitGoalStopped) {
    effects.push({
      type: "emit",
      draft: {
        type: "goal.stopped",
        v: 1,
        actor: "host",
        task_id: null,
        causation_id: trigger.id,
        idem_key: `${trigger.id}:goal.stopped`,
        payload: {
          reason,
          summary: truncateUtf8Bytes(summary, MAX_SUMMARY_BYTES),
          side_effects: buildSideEffectsFromState(state),
        },
      },
    });
  }

  for (const taskId of state.task_order) {
    const t = state.tasks[taskId];
    if (!t || t.role !== "worker") continue;
    if (t.start_enqueued && !t.exited_seen) {
      effects.push(makeStopWorkerEffect(t.task_id, isKill));
    }
  }

  const { nextTimers, effects: cancelEffects } = cancelAllActiveTimers(state.timers);
  effects.push(...cancelEffects);

  const closedIds =
    state.turn.current_turn_id !== null &&
    !state.turn.closed_ids.includes(state.turn.current_turn_id)
      ? [...state.turn.closed_ids, state.turn.current_turn_id]
      : state.turn.closed_ids;

  // R36/R50: An open turn closed by stop exit retains its reserved tokens and must never be refunded.
  const nextLedger =
    state.turn.current_turn_id !== null
      ? markTurnSuperseded(state.turn.ledger, state.turn.current_turn_id)
      : state.turn.ledger;

  const nextState: WorkflowState = {
    ...state,
    initialized: true,
    phase: "stopped",
    stop_reason: reason,
    kill_requested: state.kill_requested || isKill,
    turn: {
      ...state.turn,
      awaiting: null,
      open: false,
      current_turn_id: null,
      current_decision_event_id: null,
      closed_ids: closedIds,
      ledger: nextLedger,
    },
    guard: {
      ...state.guard,
      pending_guard_abort_turn_id: null,
    },
    counters: {
      ...state.counters,
      phase_visit_seq: state.counters.phase_visit_seq + 1,
    },
    timers: nextTimers,
  };

  return { state: nextState, effects };
}

export function emergencyStop(
  facts: EmergencyStopFacts,
  reason: StopReason,
  summary: string,
  causationIdArg?: string,
): Effect[] {
  const isKill = reason === "kill_switch";
  const sideEffects: SideEffectEntry[] = [];
  const stopEffects: Effect[] = [];

  for (const task of facts.open_worker_tasks) {
    sideEffects.push({
      kind: "workspace",
      ref: task.workspace_ref,
      final_state: "retained",
    });
    const proc = handleToSideEffect(task.task_id, task.handle, false);
    if (proc !== null) {
      sideEffects.push(proc);
    }
    stopEffects.push(makeStopWorkerEffect(task.task_id, isKill));
  }

  // Guard facts.causation_id with hasOwnProperty so strict 2-field R29 Proxy callers never trigger get("causation_id").
  const rawFactCausation =
    Object.prototype.hasOwnProperty.call(facts, "causation_id")
      ? facts.causation_id
      : undefined;
  const rawCausation =
    typeof causationIdArg === "string" && causationIdArg.length > 0
      ? causationIdArg
      : typeof rawFactCausation === "string" && rawFactCausation.length > 0
        ? rawFactCausation
        : null;
  const causationId = rawCausation;
  const idemKey =
    causationId !== null
      ? `${causationId}:goal.stopped`
      : `emergency:goal.stopped:${reason}`;

  const effects: Effect[] = [
    {
      type: "emit",
      draft: {
        type: "goal.stopped",
        v: 1,
        actor: "host",
        task_id: null,
        causation_id: causationId,
        idem_key: idemKey,
        payload: {
          reason,
          summary: truncateUtf8Bytes(summary, MAX_SUMMARY_BYTES),
          side_effects: sideEffects,
        },
      },
    },
    ...stopEffects,
  ];

  for (const key of facts.active_timer_keys) {
    effects.push({ type: "cancel_timer", key });
  }

  return effects;
}
