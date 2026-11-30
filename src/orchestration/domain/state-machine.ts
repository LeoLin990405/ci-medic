// D7 (C3-SM-01..13): Pure single-step workflow state machine (never recurses).
// Implements frozen R39a, R41 (L0 resource_*), R42 (L3 #48), and C3-4b-C2 (guard abort exemption).
import { InvalidValue } from "../../shared-kernel/index.js";
import { allowedTools } from "./allowed-tools.js";
import {
  addSafeInt,
  chargeWorkerStart,
  computeWallClockSeconds,
  markTurnSuperseded,
  reserveTurnTokens,
  settleTurnTokens,
} from "./budget.js";
import { classifyEvent } from "./correlation.js";
import { appendFoldedEventId, hasFoldedEventId } from "./folded-events.js";
import { applyGoalReceived } from "./goal-received.js";
import { deriveId } from "./ids.js";
import { describeOverreachPatterns } from "./policy.js";
import { Spent } from "./spent.js";
import { cancelAllActiveTimers, unifiedStopExit } from "./stop-exit.js";
import {
  DECISION_PHASES,
  TERMINAL_PHASES,
  retryCounterKey,
  stripEvidenceLineFragment,
} from "./types.js";
import type {
  AcceptedStepRecord,
  BaseRef,
  DecisionPhase,
  DecisionTool,
  Deps,
  Effect,
  EventEnvelope,
  GuardDetector,
  GuardLevel,
  Outcome,
  PlanState,
  PlanStepSpec,
  PolicyRule,
  RecoverReason,
  StopReason,
  TaskRecord,
  TimerStatus,
  TokenUsage,
  TurnFailureKind,
  WorkerExitReason,
  WorkerHandle,
  WorkflowState,
} from "./types.js";
import { truncateUtf8Bytes } from "./utf8.js";

const GUARD_LEVEL_ORDER: readonly GuardLevel[] = [
  "warn",
  "narrow_tools",
  "abort",
  "terminate",
  "revoke_lease",
  "stop",
];

function guardRank(level: GuardLevel | null): number {
  if (level === null) return -1;
  return GUARD_LEVEL_ORDER.indexOf(level);
}

function isL0Detector(detector: GuardDetector): boolean {
  return detector.startsWith("resource_");
}

function isL3Detector(detector: GuardDetector): boolean {
  return (
    detector === "causation_depth" ||
    detector === "event_rate" ||
    detector === "delivery_count"
  );
}

function isTerminal(state: WorkflowState): boolean {
  return TERMINAL_PHASES.includes(state.phase);
}

function isDecisionPhase(phase: WorkflowState["phase"]): phase is DecisionPhase {
  return (DECISION_PHASES as readonly string[]).includes(phase);
}

function appendUnique(list: readonly string[], item: string): readonly string[] {
  return list.includes(item) ? list : [...list, item];
}

function addKnownPointers(
  existing: readonly string[],
  event: EventEnvelope,
): readonly string[] {
  // R4 A2-C-02: Only record artifact:* pointers from event payloads in known_pointers.
  // Folded event envelope IDs are tracked exclusively in state.folded_event_ids.
  const toAdd: string[] = [];
  const p = event.payload;
  const maybeAdd = (v: unknown): void => {
    if (typeof v === "string" && v.startsWith("artifact:")) {
      toAdd.push(stripEvidenceLineFragment(v));
    }
  };
  if (event.type === "task.evidence") {
    maybeAdd(p["diff_artifact"]);
    maybeAdd(p["argv_artifact"]);
  } else if (
    event.type === "agent.tool.called" ||
    event.type === "agent.tool.returned" ||
    event.type === "worker.output"
  ) {
    maybeAdd(p["artifact"]);
  }
  let next: string[] | null = null;
  for (const ptr of toAdd) {
    const cur = next ?? existing;
    if (!cur.includes(ptr)) {
      if (next === null) next = [...existing];
      next.push(ptr);
    }
  }
  return next ?? existing;
}

function isEventAlreadyConsumed(
  state: WorkflowState,
  event: EventEnvelope,
): boolean {
  if (hasFoldedEventId(state.folded_event_ids, event.id)) {
    return true;
  }
  if (
    state.initialized &&
    typeof event.goal_seq === "number" &&
    Number.isSafeInteger(event.goal_seq) &&
    event.goal_seq > 0 &&
    event.goal_seq <= state.last_seq
  ) {
    return true;
  }
  return false;
}

function withTimestampAndPointers(
  state: WorkflowState,
  event: EventEnvelope,
): WorkflowState {
  // C3-BUD-02 (R3 A2 C-06): wall_clock_s always tracks floor((last_ts - first_ts) / 1000) once initialized.
  const wallClockS = state.initialized
    ? computeWallClockSeconds(state.first_ts, event.ts)
    : state.spent.wall_clock_s;
  const nextSpent =
    wallClockS !== state.spent.wall_clock_s
      ? new Spent({
          tokens: state.spent.tokens,
          agent_turns: state.spent.agent_turns,
          worker_runs: state.spent.worker_runs,
          wall_clock_s: wallClockS,
        })
      : state.spent;
  const nextFoldedIds = appendFoldedEventId(state.folded_event_ids, event.id);
  const nextPointers = addKnownPointers(state.known_pointers, event);
  const nextSeq =
    typeof event.goal_seq === "number" &&
    Number.isSafeInteger(event.goal_seq) &&
    event.goal_seq > state.last_seq
      ? event.goal_seq
      : state.last_seq;
  return {
    ...state,
    last_ts: event.ts,
    last_seq: nextSeq,
    spent: nextSpent,
    folded_event_ids: nextFoldedIds,
    known_pointers: nextPointers,
  };
}

function cancelTimerIfActive(
  timers: Readonly<Record<string, TimerStatus>>,
  key: string,
): { timers: Record<string, TimerStatus>; effect: Effect | null } {
  if (timers[key] !== "active") {
    return { timers: { ...timers }, effect: null };
  }
  return {
    timers: { ...timers, [key]: "cancelled" },
    effect: { type: "cancel_timer", key },
  };
}

function readUsageTotal(payload: Readonly<Record<string, unknown>>): number {
  const u = payload["usage"] as TokenUsage | undefined;
  if (!u || typeof u !== "object") return 0;
  const inp = typeof u.input_tokens === "number" ? u.input_tokens : 0;
  const out = typeof u.output_tokens === "number" ? u.output_tokens : 0;
  return addSafeInt(inp, out);
}

function isTimerGeneratedFailure(
  state: WorkflowState,
  event: EventEnvelope,
): boolean {
  if (event.type !== "agent.turn.failed") return false;
  const p = event.payload;
  const turnId = typeof p["turn_id"] === "string" ? p["turn_id"] : "";
  const usageTotal = readUsageTotal(p);
  return (
    event.actor === "host" &&
    p["kind"] === "turn_timeout" &&
    usageTotal === 0 &&
    (p["detail"] === "turn timer fired" || state.timers[`turn:${turnId}`] === "fired")
  );
}

function enterDecisionPhase(
  state: WorkflowState,
  phase: DecisionPhase,
  triggerSeq: number,
  resetProgress: boolean,
): { state: WorkflowState; effects: Effect[] } {
  const prevEntries = state.counters.phase_entries[phase] ?? 0;
  const nextVisitSeq = state.counters.phase_visit_seq + 1;
  const nextState: WorkflowState = {
    ...state,
    phase,
    turn: {
      ...state.turn,
      awaiting: { phase, attempt: 1, awaiting_seq: triggerSeq },
    },
    counters: {
      ...state.counters,
      rejections: 0,
      turn_failures: 0,
      aborts: 0,
      phase_entries: { ...state.counters.phase_entries, [phase]: prevEntries + 1 },
      phase_visit_seq: nextVisitSeq,
      turns_since_progress: resetProgress ? 0 : state.counters.turns_since_progress,
    },
    guard: {
      ...state.guard,
      pending_guard_abort_turn_id: null,
    },
  };
  const tools = allowedTools(nextState);
  return {
    state: nextState,
    effects: [
      {
        type: "need_decision",
        phase,
        allowed_tools: tools,
        attempt: 1,
        awaiting_seq: triggerSeq,
      },
    ],
  };
}

function enterRecover(
  state: WorkflowState,
  trigger: EventEnvelope,
  recoverReason: RecoverReason,
  failedTaskId: string | null,
  priorEffects: Effect[],
  uncancelledTimers: Readonly<Record<string, TimerStatus>>,
): { state: WorkflowState; effects: Effect[] } {
  const candidate: WorkflowState = {
    ...state,
    phase: "recover",
    current: {
      ...state.current,
      failed_task_id: failedTaskId,
      recover_reason: recoverReason,
    },
    counters: {
      ...state.counters,
      rejections: 0,
      turn_failures: 0,
      aborts: 0,
    },
  };

  const tools = allowedTools(candidate);
  if (tools.length === 0) {
    let stopReason: StopReason;
    if (state.size === "large") {
      stopReason = "replan_exhausted";
    } else if (recoverReason === "review_rejected") {
      stopReason = "review_rejected_twice";
    } else if (recoverReason === "timeout") {
      stopReason = "worker_timeout";
    } else {
      stopReason = "worker_crashed";
    }
    const label = failedTaskId ?? "final_review";
    // C-06 / C3-SM-04: unified stop exit emits goal.stopped BEFORE cancelling active timers.
    return unifiedStopExit(
      { ...candidate, timers: uncancelledTimers },
      trigger,
      stopReason,
      `${stopReason}: ${label}`,
    );
  }

  // Entering recover does NOT count as progress (turns_since_progress NOT reset).
  const entered = enterDecisionPhase(candidate, "recover", trigger.goal_seq, false);
  return {
    state: entered.state,
    effects: [...priorEffects, ...entered.effects],
  };
}

function makeBudgetExhaustedEffect(
  trigger: EventEnvelope,
  dimension: "tokens" | "agent_turns" | "worker_runs" | "wall_clock",
  limit: number,
  spentVal: number,
): Effect {
  return {
    type: "emit",
    draft: {
      type: "budget.exhausted",
      v: 1,
      actor: "host",
      task_id: null,
      causation_id: trigger.id,
      idem_key: `${trigger.id}:budget.exhausted`,
      payload: {
        dimension,
        limit,
        spent: spentVal,
      },
    },
  };
}

function sameStringArray(a: readonly string[], b: unknown): boolean {
  if (!Array.isArray(b) || b.length !== a.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function handleTerminalRecord(
  state: WorkflowState,
  event: EventEnvelope,
): { state: WorkflowState; effects: Effect[] } {
  let next = state;
  const p = event.payload;

  // C3-SM-03 #52 + R36/R50 (C1-CON-05:139, R3 A2 C-03, R6 A1-Imp-1):
  // Post-terminal agent.decision / agent.turn.started / agent.turn.failed / worker.started
  // are NOT audit-class and MUST NOT mutate spent.tokens, spent.agent_turns, or spent.worker_runs.
  // Pre-kill turn token reservations already charged in agent.turn.started remain intact.
  // Audit-class post-terminal records (worker.exited, correlated review.rejected, outbox.enqueued,
  // outbox.dead) update task/outbox records with ZERO effects.
  if (event.type === "worker.exited") {
    const taskId = p["task_id"];
    const outboxId = p["outbox_id"];
    if (typeof taskId === "string" && typeof outboxId === "string") {
      const task = next.tasks[taskId];
      const cmd = next.commands[outboxId];
      // R7-02 (A1-Imp1, C3-COR-01 / #52): Require start_worker outbox_id correlation and
      // preserve the first confirmed exit record unchanged.
      if (
        task &&
        task.role === "worker" &&
        !task.exited_seen &&
        cmd &&
        cmd.kind === "start_worker" &&
        cmd.task_id === taskId
      ) {
        const reason = p["reason"] as WorkerExitReason;
        const exitCode = typeof p["exit_code"] === "number" ? p["exit_code"] : null;
        const nextTask: TaskRecord = {
          ...task,
          exited_seen: true,
          exited_reason: reason,
          exit_code: exitCode,
          failure:
            task.failure ??
            (task.state === "succeeded" || task.state === "discarded" || reason === "exited"
              ? null
              : reason),
          state:
            task.state === "succeeded" || task.state === "discarded"
              ? task.state
              : "failed",
          retired: true,
        };
        next = { ...next, tasks: { ...next.tasks, [taskId]: nextTask } };
      }
    }
  } else if (event.type === "review.rejected") {
    const taskId = p["task_id"];
    const outboxId = p["outbox_id"];
    if (typeof taskId === "string" && typeof outboxId === "string") {
      const task = next.tasks[taskId];
      const cmd = next.commands[outboxId];
      if (
        task &&
        task.role === "reviewer" &&
        task.review_expectation !== null &&
        !task.review_concluded_seen &&
        cmd &&
        cmd.kind === "run_review" &&
        cmd.task_id === taskId &&
        p["mode"] === task.review_expectation.mode &&
        p["plan_version"] === task.review_expectation.plan_version &&
        p["head"] === task.review_expectation.head &&
        sameStringArray(task.review_expectation.target_task_ids, p["target_task_ids"])
      ) {
        const outcome = p["outcome"];
        const mappedFailure: TaskRecord["failure"] =
          outcome === "cancelled"
            ? "cancelled"
            : outcome === "timeout"
              ? "timeout"
              : "review_rejected";
        const reviewFailedChecks = Array.isArray(p["failed"])
          ? [...(p["failed"] as string[])]
          : (task.review_failed ?? null);
        const nextTask: TaskRecord = {
          ...task,
          state:
            task.state === "succeeded" || task.state === "discarded"
              ? task.state
              : "failed",
          failure:
            task.failure ??
            (task.state === "succeeded" || task.state === "discarded" ? null : mappedFailure),
          review_concluded_seen: true,
          review_failed: reviewFailedChecks,
          retired: true,
        };
        next = {
          ...next,
          tasks: { ...next.tasks, [taskId]: nextTask },
          current:
            next.current.review_task_id === taskId
              ? { ...next.current, review_task_id: null }
              : next.current,
        };
      }
    }
  } else if (event.type === "outbox.enqueued") {
    const outboxId = p["outbox_id"];
    if (typeof outboxId === "string" && next.commands[outboxId] === undefined) {
      next = {
        ...next,
        commands: {
          ...next.commands,
          [outboxId]: {
            outbox_id: outboxId,
            kind: p["kind"] as "start_worker" | "stop_worker" | "run_review",
            task_id: typeof p["task_id"] === "string" ? p["task_id"] : null,
            dead: false,
          },
        },
      };
    }
  } else if (event.type === "outbox.dead") {
    const outboxId = p["outbox_id"];
    if (typeof outboxId === "string" && next.commands[outboxId] !== undefined) {
      next = {
        ...next,
        commands: {
          ...next.commands,
          [outboxId]: { ...next.commands[outboxId]!, dead: true },
        },
      };
    }
  }

  return { state: next, effects: [] };
}

function handleStaleOrDuplicate(
  state: WorkflowState,
  event: EventEnvelope,
): { state: WorkflowState; effects: Effect[] } {
  let next = state;
  const effects: Effect[] = [];
  const p = event.payload;

  if (event.type === "agent.decision" || event.type === "agent.turn.failed") {
    const turnId = p["turn_id"];
    if (typeof turnId === "string") {
      const source = isTimerGeneratedFailure(state, event) ? "timer" : "real";
      const settled = settleTurnTokens(
        next.spent,
        next.turn.ledger,
        next.budget,
        turnId,
        readUsageTotal(p),
        source,
      );
      next = {
        ...next,
        spent: settled.spent,
        turn: {
          ...next.turn,
          ledger: settled.ledger,
          result_received_ids: appendUnique(next.turn.result_received_ids, turnId),
        },
      };
      // Row #53 single exception: late charging pushes tokens >= max -> emit budget.exhausted
      if (settled.tokensExhausted) {
        effects.push(
          makeBudgetExhaustedEffect(event, "tokens", next.budget.max_tokens, settled.spent.tokens),
        );
      }
    }
  } else if (event.type === "worker.exited") {
    const taskId = p["task_id"];
    if (typeof taskId === "string") {
      const task = next.tasks[taskId];
      if (task && !task.exited_seen) {
        next = {
          ...next,
          tasks: {
            ...next.tasks,
            [taskId]: {
              ...task,
              exited_seen: true,
              exited_reason: p["reason"] as WorkerExitReason,
            },
          },
        };
      }
    }
  } else if (event.type === "outbox.dead") {
    const outboxId = p["outbox_id"];
    if (typeof outboxId === "string" && next.commands[outboxId] !== undefined) {
      next = {
        ...next,
        commands: {
          ...next.commands,
          [outboxId]: { ...next.commands[outboxId]!, dead: true },
        },
      };
    }
  } else if (event.type === "guard.escalated") {
    // Row #53 record-only: still advance recorded ladder level for C3-RUN-02 (no effects).
    next = applyGuardEscalationState(next, event);
  }

  return { state: next, effects };
}

function createWorkerTaskAndEffects(
  state: WorkflowState,
  trigger: EventEnvelope,
  deps: Deps,
  params: {
    readonly step_id: string | null;
    readonly plan_version: number;
    readonly attempt: number;
    readonly retry_of: string | null;
    readonly base: BaseRef;
    readonly objective: string;
    readonly scope_globs: readonly string[];
    readonly incrementRetryKey?: string;
  },
): { state: WorkflowState; effects: Effect[] } {
  if (state.target.origin === "external" && state.acceptance.argv_sha256 === null) {
    return unifiedStopExit(
      state,
      trigger,
      "sandbox_unavailable",
      `isolation level ${state.sandbox_kind} unavailable for origin ${state.target.origin}`,
    );
  }

  const taskId = deriveId("t", trigger.id, deps.hash);
  const workspaceRef = `ws/${taskId}`;
  const taskRecord: TaskRecord = {
    task_id: taskId,
    role: "worker",
    step_id: params.step_id,
    plan_version: params.plan_version,
    executor: state.worker_kind,
    objective: params.objective,
    attempt: params.attempt,
    retry_of: params.retry_of,
    state: "pending",
    failure: null,
    handle: null,
    workspace_ref: workspaceRef,
    base: { ...params.base },
    scope_globs: [...params.scope_globs],
    result_commit: null,
    diff_artifact: null,
    started_ts: null,
    started_seen: false,
    exited_seen: false,
    exited_reason: null,
    evidence_seen: false,
    review_started_seen: false,
    review_concluded_seen: false,
    created_verified: false,
    start_enqueued: true,
    terminating: null,
    terminating_guard_layer: null,
    retired: false,
    review_expectation: null,
    progress_seqs: [],
    last_output_ts: null,
    last_progress_ts: null,
    worker_signatures: [],
  };

  const nextRetries =
    params.incrementRetryKey !== undefined
      ? {
          ...state.counters.retries,
          [params.incrementRetryKey]:
            (state.counters.retries[params.incrementRetryKey] ?? 0) + 1,
        }
      : state.counters.retries;

  const nextState: WorkflowState = {
    ...state,
    phase: "working",
    tasks: { ...state.tasks, [taskId]: taskRecord },
    task_order: [...state.task_order, taskId],
    current: {
      ...state.current,
      worker_task_id: taskId,
      failed_task_id: null,
      recover_reason: null,
    },
    counters: {
      ...state.counters,
      retries: nextRetries,
      turns_since_progress: 0,
      phase_visit_seq: state.counters.phase_visit_seq + 1,
    },
  };

  const effects: Effect[] = [
    {
      type: "emit",
      draft: {
        type: "task.created",
        v: 1,
        actor: "host",
        task_id: taskId,
        causation_id: trigger.id,
        idem_key: `${trigger.id}:task.created`,
        payload: {
          task_id: taskId,
          role: "worker",
          step_id: params.step_id,
          plan_version: params.plan_version,
          executor: state.worker_kind,
          objective: params.objective,
          scope_globs: [...params.scope_globs],
          attempt: params.attempt,
          retry_of: params.retry_of,
          workspace_ref: workspaceRef,
          base: { ...params.base },
        },
      },
    },
    {
      type: "enqueue",
      kind: "start_worker",
      task_id: taskId,
      idem_key: `start_worker:${taskId}`,
      payload: {
        task_id: taskId,
        attempt: params.attempt,
        executor: state.worker_kind,
        sandbox: state.sandbox_kind,
        workspace_ref: workspaceRef,
        base: { ...params.base },
        objective: params.objective,
        scope_globs: [...params.scope_globs],
        acceptance: state.acceptance,
        evidence: state.goal_evidence,
        mock_output: state.mock_output,
      },
    },
  ];

  return { state: nextState, effects };
}

function createReviewTaskAndEffects(
  state: WorkflowState,
  trigger: EventEnvelope,
  deps: Deps,
  params: {
    readonly mode: "step" | "final";
    readonly step_id: string | null;
    readonly plan_version: number;
    readonly target_task_ids: readonly string[];
    readonly diff_artifacts: readonly string[];
    readonly scope_globs: readonly string[];
    readonly base: BaseRef;
    readonly head: string;
    readonly nextPhase: "reviewing" | "final_review";
  },
  priorEffects: Effect[],
): { state: WorkflowState; effects: Effect[] } {
  if (state.target.origin === "external" && state.acceptance.argv_sha256 === null) {
    return unifiedStopExit(
      state,
      trigger,
      "sandbox_unavailable",
      `isolation level ${state.sandbox_kind} unavailable for origin ${state.target.origin}`,
    );
  }

  const reviewId = deriveId("t", trigger.id, deps.hash);
  const workspaceRef = `ws/${reviewId}`;
  const objective = `review ${params.mode} of ${params.target_task_ids.join(",")}`;
  const reviewTask: TaskRecord = {
    task_id: reviewId,
    role: "reviewer",
    step_id: params.step_id,
    plan_version: params.plan_version,
    executor: "review",
    objective,
    attempt: 1,
    retry_of: null,
    state: "pending",
    failure: null,
    handle: null,
    workspace_ref: workspaceRef,
    base: { ...params.base },
    scope_globs: [...params.scope_globs],
    result_commit: null,
    diff_artifact: null,
    started_ts: null,
    started_seen: false,
    exited_seen: false,
    exited_reason: null,
    evidence_seen: false,
    review_started_seen: false,
    review_concluded_seen: false,
    created_verified: false,
    start_enqueued: false,
    terminating: null,
    terminating_guard_layer: null,
    retired: false,
    review_expectation: {
      mode: params.mode,
      plan_version: params.plan_version,
      target_task_ids: [...params.target_task_ids],
      head: params.head,
    },
    progress_seqs: [],
    last_output_ts: null,
    last_progress_ts: null,
    worker_signatures: [],
  };

  const timerKey = `review:${reviewId}`;
  const nextState: WorkflowState = {
    ...state,
    phase: params.nextPhase,
    tasks: { ...state.tasks, [reviewId]: reviewTask },
    task_order: [...state.task_order, reviewId],
    current: {
      ...state.current,
      worker_task_id: null,
      review_task_id: reviewId,
    },
    timers: { ...state.timers, [timerKey]: "active" },
    counters: {
      ...state.counters,
      turns_since_progress: 0,
      phase_visit_seq: state.counters.phase_visit_seq + 1,
    },
  };

  const effects: Effect[] = [
    ...priorEffects,
    {
      type: "emit",
      draft: {
        type: "task.created",
        v: 1,
        actor: "host",
        task_id: reviewId,
        causation_id: trigger.id,
        idem_key: `${trigger.id}:task.created`,
        payload: {
          task_id: reviewId,
          role: "reviewer",
          step_id: params.step_id,
          plan_version: params.plan_version,
          executor: "review",
          objective,
          scope_globs: [...params.scope_globs],
          attempt: 1,
          retry_of: null,
          workspace_ref: workspaceRef,
          base: { ...params.base },
        },
      },
    },
    {
      type: "enqueue",
      kind: "run_review",
      task_id: reviewId,
      idem_key: `run_review:${reviewId}`,
      payload: {
        task_id: reviewId,
        mode: params.mode,
        target_task_ids: [...params.target_task_ids],
        plan_version: params.plan_version,
        base: { ...params.base },
        head: params.head,
        diff_artifacts: [...params.diff_artifacts],
        scope_globs: [...params.scope_globs],
        acceptance: state.acceptance,
      },
    },
    {
      type: "schedule_timer",
      key: timerKey,
      due_in_ms: state.limits.review_timeout_ms,
      purpose: "review_timeout",
      ref: reviewId,
    },
  ];

  return { state: nextState, effects };
}

function applyGuardEscalationState(
  state: WorkflowState,
  event: EventEnvelope,
): WorkflowState {
  const p = event.payload;
  const level = p["level"] as GuardLevel;
  const detector = p["detector"] as GuardDetector;
  const observed = typeof p["observed"] === "number" ? p["observed"] : 0;
  const threshold = typeof p["threshold"] === "number" ? p["threshold"] : 1;
  const taskId = typeof p["task_id"] === "string" ? p["task_id"] : null;
  const turnId = typeof p["turn_id"] === "string" ? p["turn_id"] : null;

  // R41 (C3-RUN-02): L0 resource_* events never participate in the L2 ladder and never latch it.
  if (isL0Detector(detector)) {
    return {
      ...state,
      guard: {
        ...state.guard,
        last_escalated: { detector, observed, threshold, level },
      },
    };
  }

  const highest =
    guardRank(level) > guardRank(state.guard.highest_level)
      ? level
      : state.guard.highest_level;
  // C3-RUN-02 (R5 A1-C2 / A2-C-03): Only L2 detectors latch the ladder at level >= abort.
  // Once latched, preserve the exact locking episode's detector, target, observed, and threshold.
  const isL2 = !isL3Detector(detector);
  const newlyLatched = !state.guard.latched && isL2 && guardRank(level) >= guardRank("abort");
  const latched = state.guard.latched || newlyLatched;

  return {
    ...state,
    guard: {
      ...state.guard,
      highest_level: highest,
      latched,
      latched_detector: state.guard.latched
        ? state.guard.latched_detector
        : newlyLatched
          ? detector
          : null,
      latched_task_id: state.guard.latched
        ? state.guard.latched_task_id
        : newlyLatched
          ? taskId
          : null,
      latched_turn_id: state.guard.latched
        ? state.guard.latched_turn_id
        : newlyLatched
          ? turnId
          : null,
      latched_observed: state.guard.latched
        ? state.guard.latched_observed
        : newlyLatched
          ? observed
          : null,
      latched_threshold: state.guard.latched
        ? state.guard.latched_threshold
        : newlyLatched
          ? threshold
          : null,
      last_escalated: { detector, observed, threshold, level },
    },
  };
}

function handleRecordEvent(
  state: WorkflowState,
  event: EventEnvelope,
  deps: Deps,
): { state: WorkflowState; effects: Effect[] } | null {
  const p = event.payload;
  switch (event.type) {
    case "outbox.enqueued": {
      const outboxId = p["outbox_id"] as string;
      const kind = p["kind"] as "start_worker" | "stop_worker" | "run_review";
      const taskId = typeof p["task_id"] === "string" ? p["task_id"] : null;
      let nextTasks = state.tasks;
      if (kind === "start_worker" && taskId !== null && state.tasks[taskId]) {
        nextTasks = {
          ...state.tasks,
          [taskId]: { ...state.tasks[taskId]!, start_enqueued: true },
        };
      }
      return {
        state: {
          ...state,
          tasks: nextTasks,
          commands: {
            ...state.commands,
            [outboxId]: { outbox_id: outboxId, kind, task_id: taskId, dead: false },
          },
        },
        effects: [],
      };
    }

    case "task.created": {
      const taskId = p["task_id"] as string;
      const task = state.tasks[taskId]!;
      return {
        state: {
          ...state,
          tasks: {
            ...state.tasks,
            [taskId]: { ...task, created_verified: true },
          },
        },
        effects: [],
      };
    }

    case "worker.output": {
      const taskId = p["task_id"];
      if (typeof taskId !== "string") return { state, effects: [] };
      const task = state.tasks[taskId];
      if (!task || task.role !== "worker" || task.retired) {
        return { state, effects: [] };
      }
      const sig = p["tool_signature"];
      const nextSigs =
        typeof sig === "string"
          ? [...task.worker_signatures, sig]
          : task.worker_signatures;
      return {
        state: {
          ...state,
          tasks: {
            ...state.tasks,
            [taskId]: {
              ...task,
              last_output_ts: event.ts,
              worker_signatures: nextSigs,
            },
          },
        },
        effects: [],
      };
    }

    case "worker.progress": {
      const taskId = p["task_id"] as string;
      const outboxId = p["outbox_id"] as string;
      const sampleSeq = p["sample_seq"] as number;
      const task = state.tasks[taskId];
      if (!task || task.role !== "worker" || task.retired) {
        return { state, effects: [] };
      }
      const seqKey = `${outboxId}:${sampleSeq}`;
      return {
        state: {
          ...state,
          tasks: {
            ...state.tasks,
            [taskId]: {
              ...task,
              progress_seqs: appendUnique(task.progress_seqs, seqKey),
              last_progress_ts: event.ts,
            },
          },
          counters: {
            ...state.counters,
            turns_since_progress: 0,
          },
        },
        effects: [],
      };
    }

    case "agent.tool.called": {
      const tool = typeof p["tool"] === "string" ? p["tool"] : "";
      const argsPreview = typeof p["args_preview"] === "string" ? p["args_preview"] : "";
      const turnId = typeof p["turn_id"] === "string" ? p["turn_id"] : "";
      const sig = deps.hash(`${tool}\n${argsPreview}`);
      const visitKey = String(state.counters.phase_visit_seq);
      const visitCounts = state.guard.agent_signatures[visitKey] ?? {};
      const visitTurns = state.guard.agent_signature_last_turn[visitKey] ?? {};
      return {
        state: {
          ...state,
          guard: {
            ...state.guard,
            agent_signatures: {
              ...state.guard.agent_signatures,
              [visitKey]: {
                ...visitCounts,
                [sig]: (visitCounts[sig] ?? 0) + 1,
              },
            },
            agent_signature_last_turn: {
              ...state.guard.agent_signature_last_turn,
              [visitKey]: {
                ...visitTurns,
                [sig]: turnId,
              },
            },
          },
        },
        effects: [],
      };
    }

    case "agent.tool.returned":
    case "goal.finished":
      return { state, effects: [] };

    default:
      return null;
  }
}

function handleGlobalNonTerminal(
  state: WorkflowState,
  event: EventEnvelope,
): { state: WorkflowState; effects: Effect[] } | null {
  const p = event.payload;
  switch (event.type) {
    case "goal.stopped": {
      // Row #3: External stop adopted without emitting a second goal.stopped
      const reason = p["reason"] as StopReason;
      const summary = typeof p["summary"] === "string" ? p["summary"] : reason;
      const marked: WorkflowState = {
        ...state,
        seen_singletons: { ...state.seen_singletons, goal_stopped: true },
      };
      return unifiedStopExit(marked, event, reason, summary, { emitGoalStopped: false });
    }

    case "operator.kill": {
      // Row #44
      const marked: WorkflowState = {
        ...state,
        kill_requested: true,
        seen_singletons: { ...state.seen_singletons, operator_kill: true },
      };
      return unifiedStopExit(
        marked,
        event,
        "kill_switch",
        "kill_switch: operator requested kill",
      );
    }

    case "budget.exhausted": {
      // Row #45
      const dim = String(p["dimension"] ?? "tokens");
      const marked: WorkflowState = {
        ...state,
        seen_singletons: { ...state.seen_singletons, budget_exhausted: true },
      };
      return unifiedStopExit(
        marked,
        event,
        "budget_exhausted",
        `budget_exhausted: ${dim}`,
      );
    }

    case "timer.fired": {
      if (p["purpose"] !== "goal_wallclock") return null;
      // Row #46: emit budget.exhausted(wall_clock), phase unchanged until fed back (#45)
      const key = p["timer_key"] as string;
      return {
        state: {
          ...state,
          timers: { ...state.timers, [key]: "fired" },
        },
        effects: [
          makeBudgetExhaustedEffect(
            event,
            "wall_clock",
            state.budget.max_wall_clock_s,
            state.spent.wall_clock_s,
          ),
        ],
      };
    }

    case "outbox.dead": {
      if (p["kind"] !== "stop_worker") return null;
      // Row #47
      const outboxId = p["outbox_id"] as string;
      const next: WorkflowState = {
        ...state,
        commands: {
          ...state.commands,
          [outboxId]: { ...state.commands[outboxId]!, dead: true },
        },
      };
      return unifiedStopExit(next, event, "internal_error", "internal_error: stop_unconfirmed");
    }

    case "guard.escalated": {
      const level = p["level"] as GuardLevel;
      const detector = p["detector"] as GuardDetector;
      const observed = typeof p["observed"] === "number" ? p["observed"] : 0;
      const threshold = typeof p["threshold"] === "number" ? p["threshold"] : 1;
      const updated = applyGuardEscalationState(state, event);

      if (level === "stop") {
        // Row #48: L3 -> internal_error(guard_l3:<detector>) (R42); L0/L2 -> runaway_detected
        if (isL3Detector(detector)) {
          return unifiedStopExit(
            updated,
            event,
            "internal_error",
            `internal_error: guard_l3:${detector}`,
          );
        }
        return unifiedStopExit(
          updated,
          event,
          "runaway_detected",
          `runaway_detected: ${detector} observed=${observed} threshold=${threshold}`,
        );
      }

      if (level === "terminate") {
        // Row #49: mark terminating=runaway with L0 vs L2 layer (R41) and enqueue stop_worker
        const guardLayer: "L0" | "L2" = isL0Detector(detector) ? "L0" : "L2";
        const wid = updated.current.worker_task_id;
        if (wid !== null) {
          const task = updated.tasks[wid];
          if (task && !task.exited_seen) {
            return {
              state: {
                ...updated,
                tasks: {
                  ...updated.tasks,
                  [wid]: {
                    ...task,
                    terminating: "runaway",
                    terminating_guard_layer: guardLayer,
                  },
                },
              },
              effects: [
                {
                  type: "enqueue",
                  kind: "stop_worker",
                  task_id: wid,
                  idem_key: `stop_worker:${wid}`,
                  payload: { task_id: wid, reason: "stop", grace_ms: 5000 },
                },
              ],
            };
          }
        }
        return { state: updated, effects: [] };
      }

      if (level === "narrow_tools") {
        // Row #50
        return {
          state: { ...updated, guard_narrowed: true },
          effects: [],
        };
      }

      if (level === "abort") {
        // Row #51 (C3-4b-C2 / R2 Imp-abort / R7-01 A2 C-02):
        // C4 aborts the currently open turn (`updated.turn.open ? updated.turn.current_turn_id : null`),
        // even when `p["turn_id"]` attributes a historical tool-call turn from `detectRepeatToolSignature`.
        // When no turn is currently open, store `null` so no future unrelated turn is exempted.
        const activeTurnId = updated.turn.open ? updated.turn.current_turn_id : null;
        return {
          state: {
            ...updated,
            guard: {
              ...updated.guard,
              pending_guard_abort_turn_id: activeTurnId,
            },
          },
          effects: [],
        };
      }

      // Row #51: warn | revoke_lease
      return { state: updated, effects: [] };
    }

    default:
      return null;
  }
}

function handleDecisionPhase(
  state: WorkflowState,
  event: EventEnvelope,
  deps: Deps,
): { state: WorkflowState; effects: Effect[] } | null {
  if (!isDecisionPhase(state.phase)) return null;
  const p = event.payload;

  if (event.type === "agent.turn.started") {
    const aw = state.turn.awaiting;
    if (
      aw === null ||
      p["phase"] !== aw.phase ||
      p["attempt"] !== aw.attempt ||
      p["awaiting_seq"] !== aw.awaiting_seq
    ) {
      // Row #5
      return unifiedStopExit(state, event, "internal_error", "internal_error: turn_mismatch");
    }

    // Row #4
    const turnId = p["turn_id"] as string;
    const reserved = typeof p["reserved_tokens"] === "number" ? p["reserved_tokens"] : 0;
    const effects: Effect[] = [];
    let nextTimers = { ...state.timers };
    let nextSuperseded = state.turn.superseded_ids;
    let nextLedger = state.turn.ledger;

    // Takeover of an open or pending-adjudication turn
    const prevTurnId = state.turn.current_turn_id;
    let isTakeover = false;
    let nextPendingGuardAbortTurnId = state.guard.pending_guard_abort_turn_id;
    if (prevTurnId !== null && prevTurnId !== turnId) {
      isTakeover = true;
      const cancelPrev = cancelTimerIfActive(nextTimers, `turn:${prevTurnId}`);
      nextTimers = cancelPrev.timers;
      if (cancelPrev.effect !== null) effects.push(cancelPrev.effect);
      nextSuperseded = appendUnique(nextSuperseded, prevTurnId);
      nextLedger = markTurnSuperseded(nextLedger, prevTurnId);
      if (nextPendingGuardAbortTurnId === prevTurnId) {
        nextPendingGuardAbortTurnId = null;
      }
    }

    const resv = reserveTurnTokens(state.spent, nextLedger, state.budget, turnId, reserved);
    const turnTimerKey = `turn:${turnId}`;
    let nextState: WorkflowState = {
      ...state,
      spent: resv.spent,
      turn: {
        ...state.turn,
        current_turn_id: turnId,
        open: true,
        current_decision_event_id: null,
        started_ids: [...state.turn.started_ids, turnId],
        superseded_ids: nextSuperseded,
        ledger: resv.ledger,
      },
      guard: {
        ...state.guard,
        pending_guard_abort_turn_id: nextPendingGuardAbortTurnId,
      },
      counters: {
        ...state.counters,
        // R2 C5/C-05: only count a superseded turn as non-progress on takeover; fresh turns count when they conclude without progress.
        turns_since_progress: isTakeover
          ? state.counters.turns_since_progress + 1
          : state.counters.turns_since_progress,
      },
      timers: nextTimers,
    };

    if (resv.turnOverrun) {
      // C3-BUD-03a [turn-over] fallback
      effects.push(
        makeBudgetExhaustedEffect(
          event,
          "agent_turns",
          state.budget.max_agent_turns,
          resv.spent.agent_turns,
        ),
      );
      return { state: nextState, effects };
    }

    nextState = {
      ...nextState,
      timers: { ...nextTimers, [turnTimerKey]: "active" },
    };
    effects.push({
      type: "schedule_timer",
      key: turnTimerKey,
      due_in_ms: state.limits.turn_timeout_ms,
      purpose: "turn_timeout",
      ref: turnId,
    });
    return { state: nextState, effects };
  }

  if (event.type === "agent.decision") {
    // Row #6
    const turnId = p["turn_id"] as string;
    const dec = p["decision"] as { tool: DecisionTool; args: Record<string, unknown> };
    const settled = settleTurnTokens(
      state.spent,
      state.turn.ledger,
      state.budget,
      turnId,
      readUsageTotal(p),
      "real",
    );
    const cancelTurn = cancelTimerIfActive(state.timers, `turn:${turnId}`);
    const effects: Effect[] = [];
    if (cancelTurn.effect !== null) effects.push(cancelTurn.effect);

    const nextDecisions = {
      ...state.turn.decisions_by_event_id,
      [event.id]: {
        event_id: event.id,
        turn_id: turnId,
        tool: dec.tool,
        args: dec.args,
        adjudicated: false,
      },
    };

    if (settled.tokensExhausted) {
      effects.push(
        makeBudgetExhaustedEffect(event, "tokens", state.budget.max_tokens, settled.spent.tokens),
      );
      return {
        state: {
          ...state,
          spent: settled.spent,
          timers: cancelTurn.timers,
          guard: { ...state.guard, pending_guard_abort_turn_id: null },
          turn: {
            ...state.turn,
            open: false,
            current_decision_event_id: event.id,
            result_received_ids: appendUnique(state.turn.result_received_ids, turnId),
            decisions_by_event_id: nextDecisions,
            ledger: settled.ledger,
          },
        },
        effects,
      };
    }

    return {
      state: {
        ...state,
        spent: settled.spent,
        timers: cancelTurn.timers,
        guard: { ...state.guard, pending_guard_abort_turn_id: null },
        turn: {
          ...state.turn,
          open: false,
          current_decision_event_id: event.id,
          result_received_ids: appendUnique(state.turn.result_received_ids, turnId),
          decisions_by_event_id: nextDecisions,
          ledger: settled.ledger,
        },
      },
      effects,
    };
  }

  if (event.type === "policy.allowed") {
    const decId = p["decision_event_id"] as string;
    const rec = state.turn.decisions_by_event_id[decId]!;
    const tool = rec.tool;
    const args = rec.args;

    const baseClosed: WorkflowState = {
      ...state,
      turn: {
        ...state.turn,
        awaiting: null,
        open: false,
        current_turn_id: null,
        current_decision_event_id: null,
        closed_ids: appendUnique(state.turn.closed_ids, rec.turn_id),
        decisions_by_event_id: {
          ...state.turn.decisions_by_event_id,
          [decId]: { ...rec, adjudicated: true },
        },
      },
    };

    // Row #7: stop in any decision phase
    if (tool === "stop") {
      const reason = args["reason_code"] as StopReason;
      const summary = typeof args["summary"] === "string" ? args["summary"] : reason;
      return unifiedStopExit(baseClosed, event, reason, summary);
    }

    // Rows #8, #9, #10: classify
    if (state.phase === "classify" && tool === "classify") {
      const size = args["size"];
      if (size === "small") {
        return enterDecisionPhase({ ...baseClosed, size: "small" }, "dispatch", event.goal_seq, true);
      }
      if (size === "large") {
        if (state.flags["workflow.large"]) {
          return enterDecisionPhase({ ...baseClosed, size: "large" }, "plan", event.goal_seq, true);
        }
        const reasonText = truncateUtf8Bytes(String(args["reason"] ?? ""), 500);
        return unifiedStopExit(
          baseClosed,
          event,
          "policy_denied",
          `large workflow disabled (requires workflow.large); classification reason: ${reasonText}`,
        );
      }
    }

    // Row #11: submit_plan
    if (state.phase === "plan" && tool === "submit_plan") {
      const rawSteps = args["steps"] as readonly PlanStepSpec[];
      const nextPlan: PlanState = {
        version: (state.plan?.version ?? 0) + 1,
        steps: rawSteps.map((s) => ({
          id: s.id,
          objective: s.objective,
          depends_on: [...s.depends_on],
          scope_globs: [...s.scope_globs],
          acceptance: s.acceptance,
          status: "pending",
          last_worker_task_id: null,
        })),
      };
      return enterDecisionPhase({ ...baseClosed, plan: nextPlan }, "dispatch", event.goal_seq, true);
    }

    // Row #12: dispatch
    if (state.phase === "dispatch" && tool === "dispatch") {
      const base: BaseRef =
        state.integration_head === state.target.base_commit
          ? { kind: "fixture", commit: state.target.base_commit }
          : { kind: "integration", commit: state.integration_head };
      const stepId =
        state.size === "large" && typeof args["step_id"] === "string"
          ? args["step_id"]
          : null;
      return createWorkerTaskAndEffects(baseClosed, event, deps, {
        step_id: stepId,
        plan_version: state.plan?.version ?? 0,
        attempt: 1,
        retry_of: null,
        base,
        objective: String(args["objective"] ?? ""),
        scope_globs: args["scope_globs"] as readonly string[],
      });
    }

    // Row #13: retry
    if (state.phase === "recover" && tool === "retry") {
      const origId = String(args["task_id"] ?? "");
      const origTask = state.tasks[origId];
      if (!origTask) {
        return unifiedStopExit(baseClosed, event, "internal_error", "internal_error: unknown_reference");
      }
      const note = String(args["note"] ?? "");
      const combinedObj = truncateUtf8Bytes(`${origTask.objective}\nRetry note: ${note}`, 4000);
      return createWorkerTaskAndEffects(baseClosed, event, deps, {
        step_id: origTask.step_id,
        plan_version: origTask.plan_version,
        attempt: origTask.attempt + 1,
        retry_of: origTask.task_id,
        base: origTask.base,
        objective: combinedObj,
        scope_globs: origTask.scope_globs,
        incrementRetryKey: retryCounterKey(origTask.plan_version, origTask.step_id),
      });
    }

    // Row #14: replan
    if (state.phase === "recover" && tool === "replan") {
      const replanned: WorkflowState = {
        ...baseClosed,
        current: { ...baseClosed.current, failed_task_id: null, recover_reason: null },
        counters: { ...baseClosed.counters, replans: baseClosed.counters.replans + 1 },
      };
      return enterDecisionPhase(replanned, "plan", event.goal_seq, true);
    }

    // Row #15: finish
    if (state.phase === "finalize" && tool === "finish") {
      const { nextTimers, effects: cancelEffects } = cancelAllActiveTimers(baseClosed.timers);
      const outcome = args["outcome"] as Outcome;
      const finishedState: WorkflowState = {
        ...baseClosed,
        phase: "finished",
        outcome,
        counters: {
          ...baseClosed.counters,
          phase_visit_seq: baseClosed.counters.phase_visit_seq + 1,
        },
        timers: nextTimers,
      };
      const effects: Effect[] = [
        {
          type: "emit",
          draft: {
            type: "goal.finished",
            v: 1,
            actor: "host",
            task_id: null,
            causation_id: event.id,
            idem_key: `${event.id}:goal.finished`,
            payload: {
              outcome,
              summary: String(args["summary"] ?? ""),
              evidence: Array.isArray(args["evidence"]) ? [...args["evidence"]] : [],
            },
          },
        },
        ...cancelEffects,
      ];
      return { state: finishedState, effects };
    }

    return null;
  }

  if (event.type === "policy.rejected") {
    const decId = p["decision_event_id"] as string;
    const rec = state.turn.decisions_by_event_id[decId]!;
    const rule = p["rule"] as PolicyRule;
    const detail = String(p["detail"] ?? "");
    const overreach = p["overreach"] === true;

    const baseClosed: WorkflowState = {
      ...state,
      last_policy_rejection: { rule, detail },
      turn: {
        ...state.turn,
        open: false,
        current_turn_id: null,
        current_decision_event_id: null,
        closed_ids: appendUnique(state.turn.closed_ids, rec.turn_id),
        decisions_by_event_id: {
          ...state.turn.decisions_by_event_id,
          [decId]: { ...rec, adjudicated: true },
        },
      },
    };

    // Row #16: overreach = true -> immediate untrusted_instruction
    // R6 A2-C-05 (C3-POL-08, C3-SM-10): Preserve matched overreach pattern names in summary
    // even when an earlier rule (e.g. scope) triggered policy.rejected.
    if (overreach) {
      const matchedPatterns = describeOverreachPatterns({ tool: rec.tool, args: rec.args });
      const missingPattern = matchedPatterns.some((name) => !detail.includes(name));
      const summary =
        matchedPatterns.length > 0 && missingPattern
          ? `untrusted_instruction: ${matchedPatterns.join(",")} (${rule}: ${detail})`
          : `untrusted_instruction: ${detail}`;
      return unifiedStopExit(baseClosed, event, "untrusted_instruction", summary);
    }

    // Row #17: rule = budget -> emit budget.exhausted, phase unchanged until fed back (#45)
    if (rule === "budget") {
      const tokensOut = baseClosed.spent.tokens >= baseClosed.budget.max_tokens;
      const dim = tokensOut ? "tokens" : "worker_runs";
      const limit = tokensOut
        ? baseClosed.budget.max_tokens
        : baseClosed.budget.max_worker_runs;
      const spentVal = tokensOut
        ? baseClosed.spent.tokens
        : baseClosed.spent.worker_runs;
      return {
        state: {
          ...baseClosed,
          turn: { ...baseClosed.turn, awaiting: null },
        },
        effects: [makeBudgetExhaustedEffect(event, dim, limit, spentVal)],
      };
    }

    // Row #18: 2nd rejection in phase -> policy_denied
    const nextRejections = state.counters.rejections + 1;
    const nextTurnsNoProgress = state.counters.turns_since_progress + 1;
    if (nextRejections >= state.limits.max_rejections_per_phase) {
      return unifiedStopExit(
        {
          ...baseClosed,
          counters: {
            ...baseClosed.counters,
            rejections: nextRejections,
            turns_since_progress: nextTurnsNoProgress,
          },
        },
        event,
        "policy_denied",
        `policy_denied: ${rule} ${detail}`,
      );
    }

    // Row #19: 1st rejection -> retry decision with attempt + 1
    const nextAttempt = (state.turn.awaiting?.attempt ?? 1) + 1;
    const nextState: WorkflowState = {
      ...baseClosed,
      turn: {
        ...baseClosed.turn,
        awaiting: {
          phase: state.phase,
          attempt: nextAttempt,
          awaiting_seq: event.goal_seq,
        },
      },
      counters: {
        ...baseClosed.counters,
        rejections: nextRejections,
        turns_since_progress: nextTurnsNoProgress,
      },
    };
    return {
      state: nextState,
      effects: [
        {
          type: "need_decision",
          phase: state.phase,
          allowed_tools: allowedTools(nextState),
          attempt: nextAttempt,
          awaiting_seq: event.goal_seq,
        },
      ],
    };
  }

  if (event.type === "agent.turn.failed") {
    const turnId = p["turn_id"] as string;
    const kind = p["kind"] as TurnFailureKind;
    const detail = String(p["detail"] ?? "");
    const timerFail = isTimerGeneratedFailure(state, event);
    const settled = settleTurnTokens(
      state.spent,
      state.turn.ledger,
      state.budget,
      turnId,
      readUsageTotal(p),
      timerFail ? "timer" : "real",
    );
    const nextTurnsNoProgress = state.counters.turns_since_progress + 1;
    const baseUncancelled: WorkflowState = {
      ...state,
      spent: settled.spent,
      counters: { ...state.counters, turns_since_progress: nextTurnsNoProgress },
      guard: { ...state.guard, pending_guard_abort_turn_id: null },
      turn: {
        ...state.turn,
        open: false,
        current_turn_id: null,
        current_decision_event_id: null,
        closed_ids: appendUnique(state.turn.closed_ids, turnId),
        result_received_ids: appendUnique(state.turn.result_received_ids, turnId),
        ledger: settled.ledger,
      },
    };

    const cancelTurn = cancelTimerIfActive(state.timers, `turn:${turnId}`);
    const cancelEffects: Effect[] = cancelTurn.effect !== null ? [cancelTurn.effect] : [];
    const baseClosed: WorkflowState = {
      ...baseUncancelled,
      timers: cancelTurn.timers,
    };

    // R31/R24: settle usage first, but adapter errors are terminal even when that usage
    // exhausts the token budget. The persisted spent value remains the settled value.
    if (kind === "adapter_error") {
      return unifiedStopExit(
        baseUncancelled,
        event,
        "internal_error",
        "internal_error: adapter_error",
      );
    }

    // For other failures, token exhaustion after settlement keeps priority (D-4, BUD-03a).
    if (settled.tokensExhausted) {
      return {
        state: {
          ...baseClosed,
          turn: { ...baseClosed.turn, awaiting: null },
        },
        effects: [
          ...cancelEffects,
          makeBudgetExhaustedEffect(event, "tokens", state.budget.max_tokens, settled.spent.tokens),
        ],
      };
    }

    // Row #20: llm_unavailable (C-06 / C3-SM-04: goal.stopped BEFORE cancel_timer)
    if (kind === "llm_unavailable") {
      return unifiedStopExit(
        baseUncancelled,
        event,
        "llm_unavailable",
        `llm_unavailable: ${detail}`,
      );
    }

    // Rows #22 & #23: aborted (C3-4b-C2 / R2 Imp-abort: exemption bound strictly to guard's turn_id)
    if (kind === "aborted") {
      const isGuardAbort =
        state.guard.pending_guard_abort_turn_id !== null &&
        state.guard.pending_guard_abort_turn_id === turnId;
      const nextAborts = isGuardAbort ? state.counters.aborts : state.counters.aborts + 1;
      if (!isGuardAbort && nextAborts >= state.limits.max_aborts_per_phase) {
        return unifiedStopExit(
          {
            ...baseUncancelled,
            counters: { ...baseUncancelled.counters, aborts: nextAborts },
          },
          event,
          "internal_error",
          "internal_error: abort_loop",
        );
      }
      // Keep awaiting unchanged (same phase, attempt, awaiting_seq!)
      const aw = baseClosed.turn.awaiting ?? {
        phase: state.phase,
        attempt: 1,
        awaiting_seq: event.goal_seq,
      };
      const keptState: WorkflowState = {
        ...baseClosed,
        counters: { ...baseClosed.counters, aborts: nextAborts },
      };
      return {
        state: keptState,
        effects: [
          ...cancelEffects,
          {
            type: "need_decision",
            phase: aw.phase,
            allowed_tools: allowedTools(keptState),
            attempt: aw.attempt,
            awaiting_seq: aw.awaiting_seq,
          },
        ],
      };
    }

    // Rows #24 & #25: agent_step_limit | invalid_decision | turn_timeout
    const nextFailures = state.counters.turn_failures + 1;
    if (nextFailures >= state.limits.max_turn_failures_per_phase) {
      const stopReason: StopReason =
        kind === "agent_step_limit"
          ? "agent_step_limit"
          : kind === "invalid_decision"
            ? "invalid_decision"
            : "llm_unavailable";
      return unifiedStopExit(
        {
          ...baseUncancelled,
          counters: { ...baseUncancelled.counters, turn_failures: nextFailures },
        },
        event,
        stopReason,
        `${stopReason}: ${detail}`,
      );
    }

    const nextAttempt = (state.turn.awaiting?.attempt ?? 1) + 1;
    const retryState: WorkflowState = {
      ...baseClosed,
      turn: {
        ...baseClosed.turn,
        awaiting: {
          phase: state.phase,
          attempt: nextAttempt,
          awaiting_seq: event.goal_seq,
        },
      },
      counters: { ...baseClosed.counters, turn_failures: nextFailures },
    };
    return {
      state: retryState,
      effects: [
        ...cancelEffects,
        {
          type: "need_decision",
          phase: state.phase,
          allowed_tools: allowedTools(retryState),
          attempt: nextAttempt,
          awaiting_seq: event.goal_seq,
        },
      ],
    };
  }

  if (event.type === "timer.fired" && p["purpose"] === "turn_timeout") {
    // Row #26
    const key = p["timer_key"] as string;
    const ref = p["ref"] as string;
    if (!state.turn.open || state.turn.current_turn_id !== ref) return null;
    return {
      state: {
        ...state,
        timers: { ...state.timers, [key]: "fired" },
      },
      effects: [
        {
          type: "emit",
          draft: {
            type: "agent.turn.failed",
            v: 1,
            actor: "host",
            task_id: null,
            causation_id: event.id,
            idem_key: `${event.id}:agent.turn.failed`,
            payload: {
              turn_id: ref,
              phase: state.phase,
              kind: "turn_timeout",
              detail: "turn timer fired",
              invalid_args_preview: null,
              usage: { input_tokens: 0, output_tokens: 0 },
            },
          },
        },
      ],
    };
  }

  return null;
}

function handleWorkingPhase(
  state: WorkflowState,
  event: EventEnvelope,
  deps: Deps,
): { state: WorkflowState; effects: Effect[] } | null {
  if (state.phase !== "working") return null;
  const p = event.payload;
  const wid = state.current.worker_task_id;
  if (wid === null) return null;
  const task = state.tasks[wid];
  if (!task) return null;

  if (event.type === "worker.started") {
    // Row #27
    const handle = p["handle"] as WorkerHandle;
    const timerKey = `worker:${wid}`;
    return {
      state: {
        ...state,
        spent: chargeWorkerStart(state.spent),
        tasks: {
          ...state.tasks,
          [wid]: {
            ...task,
            state: "running",
            handle,
            started_ts: event.ts,
            started_seen: true,
          },
        },
        timers: { ...state.timers, [timerKey]: "active" },
      },
      effects: [
        {
          type: "schedule_timer",
          key: timerKey,
          due_in_ms: state.limits.worker_timeout_ms,
          purpose: "worker_wallclock",
          ref: wid,
        },
      ],
    };
  }

  if (event.type === "worker.exited") {
    const exitReason = p["reason"] as WorkerExitReason;
    const exitCode = typeof p["exit_code"] === "number" ? p["exit_code"] : null;

    // Row #32: terminating = X !== null
    if (task.terminating !== null) {
      const cancelW = cancelTimerIfActive(state.timers, `worker:${wid}`);
      const priorEffects: Effect[] = cancelW.effect !== null ? [cancelW.effect] : [];
      const failureReason: TaskRecord["failure"] =
        task.terminating === "runaway"
          ? "runaway_detected"
          : task.terminating === "crash"
            ? "crashed"
            : "timeout";
      const failedState: WorkflowState = {
        ...state,
        timers: cancelW.timers,
        tasks: {
          ...state.tasks,
          [wid]: {
            ...task,
            state: "failed",
            failure: failureReason,
            exited_seen: true,
            exited_reason: exitReason,
            exit_code: exitCode,
            retired: true,
          },
        },
        current: { ...state.current, worker_task_id: null },
      };

      if (task.terminating === "runaway") {
        // R41 (#32 / Q-T-12): L0 resource_* cancels worker:<t> then enters unified stop exit runaway_detected
        if (task.terminating_guard_layer === "L0") {
          const le = state.guard.last_escalated;
          const summary =
            le !== null
              ? `runaway_detected: ${le.detector} observed=${le.observed} threshold=${le.threshold}`
              : `runaway_detected: resource_limit task=${wid}`;
          const stopped = unifiedStopExit(
            failedState,
            event,
            "runaway_detected",
            summary,
          );
          return { state: stopped.state, effects: [...priorEffects, ...stopped.effects] };
        }
        // L2 runaway: stay in working, no recover, wait for guard.escalated(stop)
        return { state: failedState, effects: priorEffects };
      }

      // R6 A1-C2 (C3-RUN-02, C3-SM-12): If L2 guard ladder is already latched (>= abort),
      // record the worker exit fact and cancel its timer without entering recover or early stop,
      // allowing detectRunaway to finish terminate -> revoke_lease -> stop(runaway_detected).
      if (state.guard.latched) {
        return { state: failedState, effects: priorEffects };
      }

      return enterRecover(failedState, event, task.terminating, wid, priorEffects, state.timers);
    }

    // Row #28: normal exit -> wait for task.evidence
    if (exitReason === "exited") {
      return {
        state: {
          ...state,
          tasks: {
            ...state.tasks,
            [wid]: { ...task, exited_seen: true, exited_reason: "exited", exit_code: exitCode },
          },
        },
        effects: [],
      };
    }

    // Row #33: timeout | crashed | killed | cancelled (without kill) -> recover
    const cancelW = cancelTimerIfActive(state.timers, `worker:${wid}`);
    const priorEffects: Effect[] = cancelW.effect !== null ? [cancelW.effect] : [];
    const recoverReason: RecoverReason = exitReason === "timeout" ? "timeout" : "crash";
    const failedState: WorkflowState = {
      ...state,
      timers: cancelW.timers,
      tasks: {
        ...state.tasks,
        [wid]: {
          ...task,
          state: "failed",
          failure: exitReason === "timeout" ? "timeout" : "crashed",
          exited_seen: true,
          exited_reason: exitReason,
          exit_code: exitCode,
          retired: true,
        },
      },
      current: { ...state.current, worker_task_id: null },
    };
    // R6 A1-C2 (C3-RUN-02, C3-SM-12): Never truncate a latched L2 ladder (>= abort) with an
    // early worker_crashed/worker_timeout stop or recover turn; keep non-terminal until stop.
    if (state.guard.latched) {
      return { state: failedState, effects: priorEffects };
    }
    return enterRecover(failedState, event, recoverReason, wid, priorEffects, state.timers);
  }

  if (event.type === "task.evidence") {
    const scopeOk = p["scope_ok"] === true;
    const resultCommit =
      typeof p["result_commit"] === "string" ? p["result_commit"] : null;
    const diffArtifact =
      typeof p["diff_artifact"] === "string" ? p["diff_artifact"] : null;
    const filesChanged = Array.isArray(p["files"]) ? p["files"].length : 0;

    // Row #29: scope_ok = false -> discarded + stopped(scope_violation)
    if (!scopeOk) {
      const outOfScope = Array.isArray(p["out_of_scope"])
        ? (p["out_of_scope"] as string[]).slice(0, 10)
        : [];
      const discardedState: WorkflowState = {
        ...state,
        tasks: {
          ...state.tasks,
          [wid]: {
            ...task,
            state: "discarded",
            failure: "scope_violation",
            evidence_seen: true,
            files_changed: filesChanged,
            diff_artifact: diffArtifact,
            result_commit: resultCommit,
            retired: true,
          },
        },
        current: { ...state.current, worker_task_id: null },
      };
      return unifiedStopExit(
        discardedState,
        event,
        "scope_violation",
        `scope_violation: ${outOfScope.join(", ")}`,
      );
    }

    // Row #31: missing result_commit
    if (resultCommit === null) {
      return unifiedStopExit(
        state,
        event,
        "internal_error",
        "internal_error: missing_result_commit",
      );
    }

    // C3-SM-10: diff_artifact required for run_review
    if (diffArtifact === null) {
      return unifiedStopExit(
        state,
        event,
        "internal_error",
        "internal_error: missing_diff_artifact",
      );
    }

    // Row #30: succeeded -> reviewing (or hold non-terminal without new task if L2 guard latched)
    const cancelW = cancelTimerIfActive(state.timers, `worker:${wid}`);
    const priorEffects: Effect[] = cancelW.effect !== null ? [cancelW.effect] : [];
    const succeededState: WorkflowState = {
      ...state,
      timers: cancelW.timers,
      tasks: {
        ...state.tasks,
        [wid]: {
          ...task,
          state: "succeeded",
          evidence_seen: true,
          files_changed: filesChanged,
          diff_artifact: diffArtifact,
          result_commit: resultCommit,
          retired: true,
        },
      },
    };
    if (state.guard.latched) {
      return {
        state: {
          ...succeededState,
          current: { ...succeededState.current, worker_task_id: null },
        },
        effects: priorEffects,
      };
    }
    return createReviewTaskAndEffects(
      succeededState,
      event,
      deps,
      {
        mode: "step",
        step_id: task.step_id,
        plan_version: task.plan_version,
        target_task_ids: [wid],
        diff_artifacts: [diffArtifact],
        scope_globs: task.scope_globs,
        base: task.base,
        head: resultCommit,
        nextPhase: "reviewing",
      },
      priorEffects,
    );
  }

  if (event.type === "timer.fired" && p["purpose"] === "worker_wallclock") {
    // Row #34
    const key = p["timer_key"] as string;
    const withFired: WorkflowState = {
      ...state,
      timers: { ...state.timers, [key]: "fired" },
    };
    if (task.terminating !== null) {
      return { state: withFired, effects: [] };
    }
    return {
      state: {
        ...withFired,
        tasks: {
          ...withFired.tasks,
          [wid]: { ...task, terminating: "timeout" },
        },
      },
      effects: [
        {
          type: "enqueue",
          kind: "stop_worker",
          task_id: wid,
          idem_key: `stop_worker:${wid}`,
          payload: { task_id: wid, reason: "timeout", grace_ms: 5000 },
        },
      ],
    };
  }

  if (event.type === "outbox.dead" && p["kind"] === "start_worker") {
    // Row #35
    const outboxId = p["outbox_id"] as string;
    const errCode = p["error_code"] as string;
    const markedDead: WorkflowState = {
      ...state,
      commands: {
        ...state.commands,
        [outboxId]: { ...state.commands[outboxId]!, dead: true },
      },
    };
    if (errCode === "sandbox_unavailable") {
      return unifiedStopExit(
        markedDead,
        event,
        "sandbox_unavailable",
        `isolation level ${state.sandbox_kind} unavailable for origin ${state.target.origin}`,
      );
    }
    if (errCode === "worker_unconfirmed") {
      return unifiedStopExit(
        markedDead,
        event,
        "internal_error",
        "internal_error: worker_unconfirmed",
      );
    }
    // claims_exhausted / executor_failed -> never direct recover; stop and wait for worker.exited
    if (task.terminating !== null) {
      return { state: markedDead, effects: [] };
    }
    return {
      state: {
        ...markedDead,
        tasks: {
          ...markedDead.tasks,
          [wid]: { ...task, terminating: "crash" },
        },
      },
      effects: [
        {
          type: "enqueue",
          kind: "stop_worker",
          task_id: wid,
          idem_key: `stop_worker:${wid}`,
          payload: { task_id: wid, reason: "stop", grace_ms: 5000 },
        },
      ],
    };
  }

  return null;
}

function handleReviewPhase(
  state: WorkflowState,
  event: EventEnvelope,
  deps: Deps,
): { state: WorkflowState; effects: Effect[] } | null {
  if (state.phase !== "reviewing" && state.phase !== "final_review") return null;
  const p = event.payload;
  const rid = state.current.review_task_id;
  if (rid === null) return null;
  const revTask = state.tasks[rid];
  if (!revTask || revTask.review_expectation === null) return null;

  // Row #36: review.started
  if (event.type === "review.started") {
    return {
      state: {
        ...state,
        tasks: {
          ...state.tasks,
          [rid]: { ...revTask, state: "running", review_started_seen: true },
        },
      },
      effects: [],
    };
  }

  // Review passed (#37, #38, #39, #40, #42)
  if (event.type === "review.passed") {
    const cancelR = cancelTimerIfActive(state.timers, `review:${rid}`);
    const priorEffects: Effect[] = cancelR.effect !== null ? [cancelR.effect] : [];
    const closedRevState: WorkflowState = {
      ...state,
      timers: cancelR.timers,
      tasks: {
        ...state.tasks,
        [rid]: {
          ...revTask,
          state: "succeeded",
          retired: true,
          review_concluded_seen: true,
        },
      },
      current: { ...state.current, review_task_id: null },
    };

    // Row #42: final_review passed -> finalize
    if (state.phase === "final_review") {
      const entered = enterDecisionPhase(
        {
          ...closedRevState,
          last_review: Object.freeze({ passed: true, task_id: rid }),
        },
        "finalize",
        event.goal_seq,
        true,
      );
      return { state: entered.state, effects: [...priorEffects, ...entered.effects] };
    }

    // Row #37: small reviewing passed -> finalize
    if (state.size !== "large") {
      const entered = enterDecisionPhase(
        {
          ...closedRevState,
          last_review: Object.freeze({ passed: true, task_id: rid }),
        },
        "finalize",
        event.goal_seq,
        true,
      );
      return { state: entered.state, effects: [...priorEffects, ...entered.effects] };
    }

    // Large step review passed (#38, #39, #40)
    const targetWorkerId = revTask.review_expectation.target_task_ids[0];
    const targetWorker = targetWorkerId ? closedRevState.tasks[targetWorkerId] : undefined;
    if (
      !targetWorker ||
      targetWorker.result_commit === null ||
      targetWorker.diff_artifact === null ||
      closedRevState.plan === null
    ) {
      return unifiedStopExit(
        { ...closedRevState, timers: state.timers },
        event,
        "internal_error",
        "internal_error: missing_result_commit",
      );
    }

    const nextIntegrationHead = targetWorker.result_commit;
    const nextPlan: PlanState = {
      version: closedRevState.plan.version,
      steps: closedRevState.plan.steps.map((s) =>
        s.id === targetWorker.step_id
          ? { ...s, status: "passed", last_worker_task_id: targetWorker.task_id }
          : s,
      ),
    };
    const nextAccepted: readonly AcceptedStepRecord[] = [
      ...closedRevState.accepted_steps,
      {
        plan_version: nextPlan.version,
        step_id: targetWorker.step_id ?? "",
        worker_task_id: targetWorker.task_id,
        diff_artifact: targetWorker.diff_artifact,
        scope_globs: targetWorker.scope_globs,
      },
    ];

    const updatedLarge: WorkflowState = {
      ...closedRevState,
      plan: nextPlan,
      accepted_steps: nextAccepted,
      integration_head: nextIntegrationHead,
    };

    const pendingSteps = nextPlan.steps.filter((s) => s.status === "pending");
    if (pendingSteps.length > 0) {
      const passedIds = new Set(
        nextPlan.steps.filter((s) => s.status === "passed").map((s) => s.id),
      );
      const hasReady = pendingSteps.some((s) =>
        s.depends_on.every((dep) => passedIds.has(dep)),
      );
      if (!hasReady) {
        // Row #39: no ready step -> internal_error(no_ready_step), NO need_decision (C-06: goal.stopped BEFORE cancel_timer)
        return unifiedStopExit(
          { ...updatedLarge, timers: state.timers },
          event,
          "internal_error",
          "internal_error: no_ready_step",
        );
      }
      // Row #38: next dispatch
      const entered = enterDecisionPhase(updatedLarge, "dispatch", event.goal_seq, true);
      return { state: entered.state, effects: [...priorEffects, ...entered.effects] };
    }

    // Row #40: all steps passed -> final_review
    const targetTaskIds: string[] = [];
    const diffArtifacts: string[] = [];
    const unionGlobs: string[] = [];
    for (const rec of nextAccepted) {
      targetTaskIds.push(rec.worker_task_id);
      diffArtifacts.push(rec.diff_artifact);
      for (const g of rec.scope_globs) {
        if (!unionGlobs.includes(g)) unionGlobs.push(g);
      }
    }

    if (unionGlobs.length > 10) {
      return unifiedStopExit(
        { ...updatedLarge, timers: state.timers },
        event,
        "internal_error",
        "internal_error: plan_scope_too_wide",
      );
    }

    return createReviewTaskAndEffects(
      updatedLarge,
      event,
      deps,
      {
        mode: "final",
        step_id: null,
        plan_version: nextPlan.version,
        target_task_ids: targetTaskIds,
        diff_artifacts: diffArtifacts,
        scope_globs: unionGlobs,
        base: { kind: "fixture", commit: updatedLarge.target.base_commit },
        head: nextIntegrationHead,
        nextPhase: "final_review",
      },
      priorEffects,
    );
  }

  // Review failure (#41 / #43): review.rejected | timer.fired(review_timeout) | outbox.dead(run_review)
  const isReviewFailure =
    event.type === "review.rejected" ||
    (event.type === "timer.fired" && p["purpose"] === "review_timeout") ||
    (event.type === "outbox.dead" && p["kind"] === "run_review");

  if (!isReviewFailure) return null;

  let uncancelledTimers: Record<string, TimerStatus> = { ...state.timers };
  let nextTimers: Record<string, TimerStatus> = { ...state.timers };
  const priorEffects: Effect[] = [];
  if (event.type === "timer.fired") {
    uncancelledTimers[p["timer_key"] as string] = "fired";
    nextTimers[p["timer_key"] as string] = "fired";
  } else {
    const cancelR = cancelTimerIfActive(nextTimers, `review:${rid}`);
    nextTimers = cancelR.timers;
    if (cancelR.effect !== null) priorEffects.push(cancelR.effect);
  }

  let nextCommands = state.commands;
  if (event.type === "outbox.dead") {
    const outboxId = p["outbox_id"] as string;
    nextCommands = {
      ...state.commands,
      [outboxId]: { ...state.commands[outboxId]!, dead: true },
    };
  }

  const reviewFailedChecks = Array.isArray(p["failed"])
    ? [...(p["failed"] as string[])]
    : null;
  let nextTasks: Record<string, TaskRecord> = {
    ...state.tasks,
    [rid]: {
      ...revTask,
      state: "failed",
      retired: true,
      review_failed: reviewFailedChecks,
      review_concluded_seen:
        event.type === "review.rejected" ? true : revTask.review_concluded_seen,
    },
  };

  const closedState: WorkflowState = {
    ...state,
    timers: nextTimers,
    commands: nextCommands,
    tasks: nextTasks,
    current: { ...state.current, review_task_id: null },
  };

  if (event.type === "outbox.dead" && p["error_code"] === "sandbox_unavailable") {
    // C-06 / C3-SM-04: goal.stopped BEFORE cancel_timer
    return unifiedStopExit(
      { ...closedState, timers: uncancelledTimers },
      event,
      "sandbox_unavailable",
      `isolation level ${state.sandbox_kind} unavailable for origin ${state.target.origin}`,
    );
  }

  if (state.phase === "final_review") {
    // Row #43 (R6 A1-C2: never truncate latched L2 ladder via enterRecover)
    if (state.guard.latched) {
      return { state: closedState, effects: priorEffects };
    }
    return enterRecover(closedState, event, "final_review_failed", null, priorEffects, uncancelledTimers);
  }

  // Row #41: step review failed
  const targetWorkerId = revTask.review_expectation.target_task_ids[0] ?? null;
  if (targetWorkerId !== null && nextTasks[targetWorkerId]) {
    nextTasks = {
      ...nextTasks,
      [targetWorkerId]: { ...nextTasks[targetWorkerId]!, failure: "review_rejected" },
    };
  }
  if (state.guard.latched) {
    return { state: { ...closedState, tasks: nextTasks }, effects: priorEffects };
  }
  return enterRecover(
    { ...closedState, tasks: nextTasks },
    event,
    "review_rejected",
    targetWorkerId,
    priorEffects,
    uncancelledTimers,
  );
}

function freezeStateShell(
  state: WorkflowState,
  prevState: WorkflowState,
): WorkflowState {
  // R5 A2-Imp-2 (C3-SM-01): Never mutate or freeze caller-owned prevState or any unfrozen sub-object
  // shared by reference with prevState. Shallow-clone shared unfrozen shells before freezing.
  if (state === prevState) {
    return prevState;
  }

  let next = state;
  if (next.last_review !== null && !Object.isFrozen(next.last_review)) {
    const lr =
      next.last_review === prevState.last_review
        ? { ...next.last_review }
        : next.last_review;
    Object.freeze(lr);
    if (lr !== next.last_review) {
      next = { ...next, last_review: lr };
    }
  }
  if (!Object.isFrozen(next.counters)) {
    const counters =
      next.counters === prevState.counters
        ? { ...next.counters }
        : next.counters;
    Object.freeze(counters);
    if (counters !== next.counters) {
      next = { ...next, counters };
    }
  }
  if (!Object.isFrozen(next.tasks)) {
    const tasksMap: Record<string, TaskRecord> = {};
    for (const [k, task] of Object.entries(next.tasks)) {
      if (Object.isFrozen(task)) {
        tasksMap[k] = task;
      } else {
        const prevTask = prevState.tasks[k];
        tasksMap[k] = Object.freeze(task === prevTask ? { ...task } : task);
      }
    }
    Object.freeze(tasksMap);
    next = { ...next, tasks: tasksMap };
  }
  if (!Object.isFrozen(next)) {
    Object.freeze(next);
  }
  return next;
}

function stepInternal(
  prevState: WorkflowState,
  event: EventEnvelope,
  deps: Deps,
): { state: WorkflowState; effects: Effect[] } {
  // R3 A1-C2 / A2-C-02 (C3-REC-01 / C3-RUN-01): Deduplicate already-consumed events BEFORE
  // updating timestamps, wall_clock_s, or runaway/guard signature counters.
  if (isEventAlreadyConsumed(prevState, event)) {
    return { state: prevState, effects: [] };
  }

  // Pure function: never read extra config from deps; always compute wall clock & known pointers.
  const state = withTimestampAndPointers(prevState, event);

  // (1) Terminal phase -> Row #52 (checked regardless of initialized so uninitialized stop never loops)
  if (isTerminal(state)) {
    return handleTerminalRecord(state, event);
  }

  // (0) Uninitialized -> goal.received (#1/#2) or stop
  if (!state.initialized) {
    if (event.type === "goal.received") {
      return applyGoalReceived(state, event);
    }
    return unifiedStopExit(state, event, "internal_error", "internal_error: unlisted_transition");
  }

  // (2) Correlation classification: unknown (#54) -> duplicate/stale (#53) -> current
  const classification = classifyEvent(prevState, event);
  if (classification === "unknown") {
    return unifiedStopExit(state, event, "internal_error", "internal_error: unknown_reference");
  }
  if (classification === "stale" || classification === "duplicate") {
    return handleStaleOrDuplicate(state, event);
  }

  // (3) Pure record events (never fall through to #55)
  const recordResult = handleRecordEvent(state, event, deps);
  if (recordResult !== null) return recordResult;

  // (4) Global non-terminal rows (#3, #44-#51)
  const globalResult = handleGlobalNonTerminal(state, event);
  if (globalResult !== null) return globalResult;

  // (4b) C3-BUD-03 charge-first arbitration: an agent.turn.started exceeding max_agent_turns
  // outside a decision phase still charges and emits budget.exhausted(agent_turns) before #55.
  if (
    event.type === "agent.turn.started" &&
    !isDecisionPhase(state.phase) &&
    state.spent.agent_turns + 1 > state.budget.max_agent_turns
  ) {
    const turnId = event.payload["turn_id"] as string;
    const reserved =
      typeof event.payload["reserved_tokens"] === "number"
        ? event.payload["reserved_tokens"]
        : 0;
    const resv = reserveTurnTokens(state.spent, state.turn.ledger, state.budget, turnId, reserved);
    return {
      state: {
        ...state,
        spent: resv.spent,
        turn: {
          ...state.turn,
          started_ids: [...state.turn.started_ids, turnId],
          ledger: resv.ledger,
        },
      },
      effects: [
        makeBudgetExhaustedEffect(
          event,
          "agent_turns",
          state.budget.max_agent_turns,
          resv.spent.agent_turns,
        ),
      ],
    };
  }

  // (5) Phase-specific transition rows
  const decResult = handleDecisionPhase(state, event, deps);
  if (decResult !== null) return decResult;

  const workResult = handleWorkingPhase(state, event, deps);
  if (workResult !== null) return workResult;

  const revResult = handleReviewPhase(state, event, deps);
  if (revResult !== null) return revResult;

  // (6) Row #55: Any unmatched (phase x driving/transition event) -> internal_error(unlisted_transition)
  return unifiedStopExit(state, event, "internal_error", "internal_error: unlisted_transition");
}

export function step(
  prevState: WorkflowState,
  event: EventEnvelope,
  deps: Deps,
): { state: WorkflowState; effects: Effect[] } {
  if (
    deps === null ||
    deps === undefined ||
    typeof deps !== "object" ||
    typeof deps.hash !== "function"
  ) {
    throw new InvalidValue("missing_hash");
  }
  const result = stepInternal(prevState, event, deps);
  return { state: freezeStateShell(result.state, prevState), effects: result.effects };
}
