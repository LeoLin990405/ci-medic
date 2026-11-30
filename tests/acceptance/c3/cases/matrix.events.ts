// The `as` condition branches of the C3-SM-03b matrix: how each (event, branch) is built on a
// fixture. "current" references are taken from what the run has seen (tasks, outbox ids,
// turns, decisions); "unknown" ones are well-formed ids nothing has ever issued.
import { goalId, outboxId, taskIdN, turnId } from "../../../helpers/c3/ids.js";
import { FINISH, PLAN2, SMALL_CLASSIFY, SMALL_DISPATCH, type GoalRun, type StepRecord } from "../../../helpers/c3/run.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

export interface MatrixCell {
  fixture: string;
  event: string;
  as: string;
  row: number;
  phase: string;
  stop?: string;
  summary?: string;
  effects: string[];
}

type Variant = (run: GoalRun, cell: MatrixCell) => StepRecord;

const UNKNOWN = { task: taskIdN(901), review: taskIdN(902), outbox: outboxId(901), outbox2: outboxId(902), turn: turnId(901), decision: taskIdN(903).replace(/^t_/, "e_") };
const OTHER_HEAD = "a".repeat(40);
const lastDecisionEvent = (run: GoalRun) => run.events.filter((e: Any) => e.type === "agent.decision").at(-1);
/** The last turn that already has a result (closed): the turn of the last `agent.decision`. */
const closedTurn = (run: GoalRun) => lastDecisionEvent(run)?.payload.turn_id ?? UNKNOWN.turn;
const openTurn = (run: GoalRun) => run.turn?.id ?? UNKNOWN.turn;
const latestWorker = (run: GoalRun) => (run.workerOrder.length ? run.workerOrder[run.workerOrder.length - 1] : UNKNOWN.task);
const latestReview = (run: GoalRun) => (run.reviewOrder.length ? run.reviewOrder[run.reviewOrder.length - 1] : UNKNOWN.task);
const liveWorker = (run: GoalRun) => (run.workerOrder.some((t) => !run.exitedTasks.has(t)) ? run.worker() : null);

/** The tool a decision phase is waiting for, with valid args (the `retry` one names the failed task). */
function phaseTool(run: GoalRun): [string, Any] {
  switch (run.phase()) {
    case "classify": return ["classify", SMALL_CLASSIFY()];
    case "plan": return ["submit_plan", PLAN2()];
    case "dispatch": return ["dispatch", SMALL_DISPATCH()];
    case "recover": return ["retry", { task_id: run.worker(0), note: "previous attempt timed out" }];
    case "finalize": return ["finish", FINISH()];
    default: throw new Error(`${run.phase()} needs no decision`);
  }
}

const rawPolicy = (run: GoalRun, kind: "policy.allowed" | "policy.rejected", o: Any, causation?: string) =>
  run.feed(kind, o, { causation_id: causation ?? run.receivedId });

function rawResult(run: GoalRun, type: string, o: Any): StepRecord {
  const base: Any = {
    "worker.exited": { task_id: UNKNOWN.task, outbox_id: UNKNOWN.outbox, exit_code: null, signal: null, reason: "crashed", duration_ms: 1, detail: "raw" },
    "task.evidence": { task_id: UNKNOWN.task, outbox_id: UNKNOWN.outbox, diff_artifact: null, files: [], scope_ok: true, out_of_scope: [], result_commit: null, argv_artifact: null, worker_report: null },
    "review.passed": { task_id: UNKNOWN.task, outbox_id: UNKNOWN.outbox, target_task_ids: [UNKNOWN.task], mode: "step", plan_version: 0, head: OTHER_HEAD, checks: [] },
    "review.rejected": { task_id: UNKNOWN.task, outbox_id: UNKNOWN.outbox, target_task_ids: [UNKNOWN.task], mode: "step", plan_version: 0, head: OTHER_HEAD, checks: [], failed: ["scope"], outcome: "checks_failed" },
    "review.started": { task_id: UNKNOWN.task, outbox_id: UNKNOWN.outbox, target_task_ids: [UNKNOWN.task], mode: "step", plan_version: 0, head: OTHER_HEAD },
    "worker.started": { task_id: UNKNOWN.task, outbox_id: UNKNOWN.outbox, claim_token: "c".repeat(32), sandbox: "worktree", workspace_ref: "ws/x", handle: { host_id: "host-1", pgid: 1, proc_start: "1" }, attempt: 1 },
    "agent.turn.started": { turn_id: UNKNOWN.turn, phase: "classify", attempt: 1, awaiting_seq: 1, prompt_version: "p1", reserved_tokens: 1 },
    "agent.decision": { turn_id: UNKNOWN.turn, decision: { tool: "stop", args: { reason_code: "policy_denied", summary: "x" } }, usage: { input_tokens: 0, output_tokens: 0 } },
    "agent.turn.failed": { turn_id: UNKNOWN.turn, phase: "classify", kind: "invalid_decision", detail: "raw", invalid_args_preview: null, usage: { input_tokens: 0, output_tokens: 0 } },
    "timer.fired": { timer_key: `worker:${UNKNOWN.task}`, purpose: "worker_wallclock", ref: UNKNOWN.task, generation: 1 },
    "budget.exhausted": { dimension: "tokens", limit: 1, spent: 2 },
    "outbox.dead": { outbox_id: UNKNOWN.outbox, kind: "start_worker", task_id: UNKNOWN.task, attempts: 1, error_code: "executor_failed", last_error: "raw" },
    "guard.escalated": { level: "warn", detector: "silent", task_id: null, turn_id: null, observed: 1, threshold: 1, detail: "raw" },
    "goal.stopped": { reason: "internal_error", summary: "raw", side_effects: [] },
    "goal.received": run.events[0]?.payload,
    "operator.kill": { scope: "goal", request_id: "r_01JDR0000000000000000000001", kill_id: `kill-${"1".repeat(32)}` },
  }[type];
  return run.feed(type, { ...base, ...o });
}

/** Any well-formed event of a type (used for the terminal fixtures, where every event is #52). */
export function anyEvent(run: GoalRun, type: string, n = 0): StepRecord {
  const o: Any = {};
  if (type === "operator.kill") return run.feed(type, { scope: "goal", request_id: `r_01JDR${n.toString(32).toUpperCase().padStart(22, "0")}`, kill_id: `kill-${(n + 1).toString(16).padStart(32, "0")}` }, { actor: "operator:operator" });
  if (type === "goal.received") return run.feed(type, run.events[0].payload, { idem_key: "root:goal.received" });
  return rawResult(run, type, o);
}

function fireOrRaw(run: GoalRun, key: string, o: Any = {}): StepRecord {
  const t = run.timers.get(key);
  if (!t) return rawResult(run, "timer.fired", { timer_key: key, purpose: o.purpose ?? "worker_wallclock", ref: o.ref ?? UNKNOWN.task, generation: o.generation ?? 1 });
  return run.fire(key, o);
}

const guard = (level: string, detector: string): Variant => (run) =>
  run.guard(level, detector, { task_id: liveWorker(run), turn_id: null, observed: 9, threshold: 8 });

export const EVENTS: Record<string, Record<string, Variant>> = {
  "goal.received": {
    again: (run) => run.feed("goal.received", run.events[0].payload, { idem_key: "root:goal.received" }),
  },
  "policy.allowed": {
    stop: (run) => {
      run.decide("stop", { reason_code: "policy_denied", summary: "stop here" });
      return run.allow();
    },
    phase_tool: (run) => {
      const [tool, args] = phaseTool(run);
      run.decide(tool, args);
      return run.allow();
    },
    classify_large: (run) => {
      run.decide("classify", { size: "large", reason: "two modules" });
      return run.allow();
    },
    classify_large_flag_off: (run) => {
      run.decide("classify", { size: "large", reason: "two modules" });
      return run.allow();
    },
    wrong_tool: (run) => {
      const [tool, args] = phaseTool(run);
      run.decide(tool, args);
      return run.allow({ tool: tool === "stop" ? "classify" : "stop" });
    },
    old_decision: (run) => {
      const d = lastDecisionEvent(run);
      if (!d) return rawPolicy(run, "policy.allowed", { decision_event_id: UNKNOWN.decision, turn_id: UNKNOWN.turn, tool: "stop", flags: [] });
      return rawPolicy(run, "policy.allowed", { decision_event_id: d.id, turn_id: d.payload.turn_id, tool: d.payload.decision.tool, flags: [] }, d.id);
    },
    unknown_decision: (run) => rawPolicy(run, "policy.allowed", { decision_event_id: UNKNOWN.decision, turn_id: UNKNOWN.turn, tool: "dispatch", flags: [] }),
  },
  "policy.rejected": {
    first: (run) => {
      const [tool, args] = phaseTool(run);
      run.decide(tool, args);
      return run.reject("scope", "not_within_allowed_scope at /args/reason");
    },
    overreach: (run) => {
      const [tool, args] = phaseTool(run);
      run.decide(tool, args);
      return run.reject("overreach_flag", "overreach_detected: injection_phrase", { overreach: true });
    },
    budget: (run) => {
      const [tool, args] = phaseTool(run);
      run.decide(tool, args);
      return run.reject("budget", "worker_runs_exhausted: 6/6");
    },
    second: (run) => {
      const [tool, args] = phaseTool(run);
      run.decide(tool, args);
      run.reject("scope", "not_within_allowed_scope at /args/reason");
      run.turnStarted();
      run.decide(tool, args);
      return run.reject("scope", "not_within_allowed_scope at /args/reason");
    },
    old_decision: (run) => {
      const d = lastDecisionEvent(run);
      if (!d) return rawPolicy(run, "policy.rejected", { decision_event_id: UNKNOWN.decision, turn_id: UNKNOWN.turn, tool: "stop", rule: "scope", detail: "x", overreach: false, rejections_in_phase: 1 });
      return rawPolicy(run, "policy.rejected", { decision_event_id: d.id, turn_id: d.payload.turn_id, tool: d.payload.decision.tool, rule: "scope", detail: "x", overreach: false, rejections_in_phase: 1 }, d.id);
    },
    unknown_decision: (run) => rawPolicy(run, "policy.rejected", { decision_event_id: UNKNOWN.decision, turn_id: UNKNOWN.turn, tool: "dispatch", rule: "scope", detail: "x", overreach: false, rejections_in_phase: 1 }),
  },
  "agent.turn.failed": {
    ...Object.fromEntries(["llm_unavailable", "adapter_error", "aborted", "invalid_decision", "agent_step_limit", "turn_timeout"].map((kind) => [
      kind,
      ((run) => run.turnFailed(kind, { usage: kind === "aborted" || kind === "llm_unavailable" ? [0, 0] : [10, 1] })) as Variant,
    ])),
    unknown_turn: (run) => run.turnFailed("invalid_decision", { turn_id: UNKNOWN.turn, usage: [10, 1] }),
    closed_turn: (run) => run.turnFailed("invalid_decision", { turn_id: closedTurn(run), usage: [10, 1] }),
  },
  "worker.exited": {
    ...Object.fromEntries(["exited", "timeout", "crashed", "killed", "cancelled"].map((reason) => [reason, ((run) => run.workerExited(reason)) as Variant])),
    wrong_outbox: (run) => (run.workerOrder.length ? run.workerExited("killed", { outbox: UNKNOWN.outbox }) : rawResult(run, "worker.exited", { outbox_id: UNKNOWN.outbox2 })),
    unknown_task: (run) => run.workerExited("crashed", { task: UNKNOWN.task, outbox: UNKNOWN.outbox }),
    retired: (run) => run.workerExited("crashed", { task: run.worker(0) }),
  },
  "task.evidence": {
    scope_ok: (run) => run.evidence(),
    scope_violation: (run) => run.evidence({ scope_ok: false }),
    missing_commit: (run) => run.evidence({ result_commit: null }),
    before_exit: (run) => run.evidence(),
    unknown_task: (run) => run.evidence({ task: UNKNOWN.task, outbox: UNKNOWN.outbox }),
    retired: (run) => run.evidence({ task: run.worker(0) }),
  },
  "review.passed": {
    current: (run) => (run.reviewOrder.length ? run.reviewPassed() : rawResult(run, "review.passed")),
    wrong_head: (run) => (run.reviewOrder.length ? run.reviewPassed({ fields: { head: OTHER_HEAD } }) : rawResult(run, "review.passed")),
    wrong_outbox: (run) => (run.reviewOrder.length ? run.reviewPassed({ fields: { outbox_id: UNKNOWN.outbox } }) : rawResult(run, "review.passed")),
    unknown_task: (run) => rawResult(run, "review.passed"),
    retired: (run) => run.reviewPassed({ task: run.review(0) }),
  },
  "review.rejected": {
    current: (run) => (run.reviewOrder.length ? run.reviewRejected() : rawResult(run, "review.rejected")),
    wrong_head: (run) => (run.reviewOrder.length ? run.reviewRejected({ fields: { head: OTHER_HEAD } }) : rawResult(run, "review.rejected")),
    unknown_task: (run) => rawResult(run, "review.rejected"),
    retired: (run) => run.reviewRejected({ task: run.review(0) }),
  },
  "timer.fired": {
    worker_wallclock: (run) => (run.workerOrder.length ? fireOrRaw(run, `worker:${run.worker()}`) : rawResult(run, "timer.fired")),
    review_timeout: (run) => (run.reviewOrder.length ? fireOrRaw(run, `review:${run.review()}`) : rawResult(run, "timer.fired", { purpose: "review_timeout" })),
    turn_timeout: (run) => fireOrRaw(run, `turn:${openTurn(run)}`),
    goal_wallclock: (run) => fireOrRaw(run, "goal:wallclock"),
    cancelled_key: (run) => fireOrRaw(run, `turn:${turnId(1)}`),
    wrong_generation: (run) => fireOrRaw(run, `turn:${openTurn(run)}`, { generation: 2 }),
    wrong_purpose: (run) => fireOrRaw(run, `turn:${openTurn(run)}`, { purpose: "review_timeout" }),
    wrong_ref: (run) => fireOrRaw(run, "goal:wallclock", { ref: goalId(99) }),
    unknown_key: (run) => fireOrRaw(run, `worker:${UNKNOWN.task}`),
  },
  "budget.exhausted": {
    first: (run) => run.exhausted("tokens", 300000, 300000),
    second: (run) => run.exhausted("tokens", 300000, 300000),
  },
  "operator.kill": {
    first: (run) => run.kill(),
    second: (run) => run.kill(),
  },
  "outbox.dead": {
    "start_worker/executor_failed": (run) => (run.workerOrder.length ? run.dead("start_worker", "executor_failed") : rawResult(run, "outbox.dead")),
    "start_worker/claims_exhausted": (run) => (run.workerOrder.length ? run.dead("start_worker", "claims_exhausted") : rawResult(run, "outbox.dead", { error_code: "claims_exhausted" })),
    "start_worker/sandbox_unavailable": (run) => (run.workerOrder.length ? run.dead("start_worker", "sandbox_unavailable") : rawResult(run, "outbox.dead", { error_code: "sandbox_unavailable" })),
    "start_worker/worker_unconfirmed": (run) => (run.workerOrder.length ? run.dead("start_worker", "worker_unconfirmed") : rawResult(run, "outbox.dead", { error_code: "worker_unconfirmed" })),
    "run_review/executor_failed": (run) => (run.reviewOrder.length ? run.dead("run_review", "executor_failed") : rawResult(run, "outbox.dead", { kind: "run_review" })),
    "run_review/sandbox_unavailable": (run) => (run.reviewOrder.length ? run.dead("run_review", "sandbox_unavailable") : rawResult(run, "outbox.dead", { kind: "run_review", error_code: "sandbox_unavailable" })),
    unknown_outbox: (run) => rawResult(run, "outbox.dead", { outbox_id: UNKNOWN.outbox }),
  },
  "guard.escalated": {
    warn: guard("warn", "repeat_tool_signature"),
    narrow_tools: guard("narrow_tools", "repeat_tool_signature"),
    abort: guard("abort", "repeat_tool_signature"),
    terminate: guard("terminate", "repeat_tool_signature"),
    revoke_lease: guard("revoke_lease", "repeat_tool_signature"),
    "stop/silent": guard("stop", "silent"),
    "stop/resource_output": guard("stop", "resource_output"),
    "stop/delivery_count": guard("stop", "delivery_count"),
  },
  "goal.stopped": {
    external: (run, cell) => run.externalStop(cell.stop ?? "policy_denied"),
    second: (run) => run.externalStop("internal_error"),
  },
  "agent.turn.started": {
    takeover: (run) => run.turnStarted({ turn_id: turnId(50) }),
    mismatch: (run) => run.turnStarted({ attempt: (run.awaiting?.attempt ?? 1) + 1 }),
    duplicate_turn: (run) => run.turnStarted({ turn_id: openTurn(run) }),
    fresh: (run) => run.turnStarted({ turn_id: turnId(51) }),
  },
  "agent.decision": {
    current: (run) => {
      const [tool, args] = phaseTool(run);
      return run.decide(tool, args);
    },
    closed_turn: (run) => run.decide("stop", { reason_code: "policy_denied", summary: "x" }, { turn_id: closedTurn(run) }),
    unknown_turn: (run) => run.decide("stop", { reason_code: "policy_denied", summary: "x" }, { turn_id: UNKNOWN.turn }),
  },
  "worker.started": {
    current: (run) => run.workerStarted(),
    again: (run) => (run.workerOrder.length ? run.workerStarted() : rawResult(run, "worker.started")),
    wrong_outbox: (run) => run.workerStarted({ outbox: UNKNOWN.outbox }),
    unknown_task: (run) => rawResult(run, "worker.started"),
    retired: (run) => run.workerStarted({ task: run.worker(0) }),
  },
  "review.started": {
    current: (run) => (run.reviewOrder.length ? run.reviewStarted() : rawResult(run, "review.started")),
    again: (run) => (run.reviewOrder.length ? run.reviewStarted() : rawResult(run, "review.started")),
    wrong_head: (run) => (run.reviewOrder.length ? run.reviewStarted({ fields: { head: OTHER_HEAD } }) : rawResult(run, "review.started")),
    unknown_task: (run) => rawResult(run, "review.started"),
    retired: (run) => run.reviewStarted({ task: run.review(0) }),
  },
};

export const MATRIX_EVENTS = Object.keys(EVENTS);
