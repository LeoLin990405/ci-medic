// Row #1 and #2 handler for goal.received (reused by both Goal.rehydrate and D7 step).
import { emptyTokenLedger, rehydrateBudget } from "./budget.js";
import { EMPTY_FOLDED_EVENT_IDS, appendFoldedEventId } from "./folded-events.js";
import { Spent } from "./spent.js";
import { stripEvidenceLineFragment } from "./types.js";
import type {
  AcceptanceInfo,
  Effect,
  EventEnvelope,
  FlagsSnapshot,
  LimitsSnapshot,
  SandboxKind,
  TargetInfo,
  WorkerKind,
  WorkflowState,
} from "./types.js";

export function applyGoalReceived(
  state: WorkflowState,
  event: EventEnvelope,
): { state: WorkflowState; effects: Effect[] } {
  const payload = event.payload;
  const target = payload["target"] as TargetInfo;
  const budgetRaw = payload["budget"];
  const budget = rehydrateBudget(budgetRaw);
  const limits = payload["limits_snapshot"] as LimitsSnapshot;
  const flags = payload["flags_snapshot"] as FlagsSnapshot;
  const workerKind = payload["worker_kind"] as WorkerKind;
  const sandboxKind = payload["sandbox_kind"] as SandboxKind;
  const acceptance = payload["acceptance"] as AcceptanceInfo;
  const evidence = Array.isArray(payload["evidence"])
    ? (payload["evidence"] as string[])
    : [];
  const mockOutput =
    typeof payload["mock_output"] === "string" ? payload["mock_output"] : null;

  // R4 A2-C-02: Keep folded envelope IDs strictly separate from payload EvidencePointers.
  // Only artifact:* pointers from payload.evidence enter known_pointers; payload event:* refs
  // are never registered as folded events of this Goal.
  const foldedEventIds = appendFoldedEventId(EMPTY_FOLDED_EVENT_IDS, event.id);
  const knownPointers: string[] = [];
  for (const ptr of evidence) {
    if (typeof ptr === "string" && ptr.startsWith("artifact:")) {
      const clean = stripEvidenceLineFragment(ptr);
      if (!knownPointers.includes(clean)) knownPointers.push(clean);
    }
  }

  const baseState: WorkflowState = {
    ...state,
    initialized: true,
    goal_id: event.goal_id,
    size: null,
    budget,
    spent: new Spent({ tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 }),
    limits: { ...limits },
    flags: { ...flags },
    allowed_scope: [...target.allowed_scope],
    target: { ...target, allowed_scope: [...target.allowed_scope] },
    worker_kind: workerKind,
    sandbox_kind: sandboxKind,
    acceptance: { ...acceptance },
    goal_evidence: [...evidence],
    mock_output: mockOutput,
    integration_head: target.base_commit,
    kill_requested: false,
    guard_narrowed: false,
    first_ts: event.ts,
    last_ts: event.ts,
    last_seq: event.goal_seq,
    plan: null,
    accepted_steps: [],
    tasks: {},
    task_order: [],
    commands: {},
    current: {
      worker_task_id: null,
      review_task_id: null,
      failed_task_id: null,
      recover_reason: null,
    },
    turn: {
      awaiting: null,
      current_turn_id: null,
      open: false,
      started_ids: [],
      superseded_ids: [],
      closed_ids: [],
      result_received_ids: [],
      decisions_by_event_id: {},
      current_decision_event_id: null,
      ledger: emptyTokenLedger(),
    },
    counters: {
      rejections: 0,
      turn_failures: 0,
      aborts: 0,
      retries: {},
      replans: 0,
      phase_entries: {},
      phase_visit_seq: 0,
      turns_since_progress: 0,
    },
    timers: {},
    guard: {
      agent_signatures: {},
      agent_signature_last_turn: {},
      highest_level: null,
      latched: false,
      latched_detector: null,
      latched_task_id: null,
      latched_turn_id: null,
      latched_observed: null,
      latched_threshold: null,
      pending_guard_abort_turn_id: null,
      last_escalated: null,
    },
    folded_event_ids: foldedEventIds,
    known_pointers: knownPointers,
    last_review: null,
    last_policy_rejection: null,
    seen_singletons: {
      operator_kill: false,
      budget_exhausted: false,
      goal_stopped: false,
    },
    outcome: null,
    stop_reason: null,
  };

  // Row #2: origin = external && sandbox_kind !== container -> stopped(sandbox_unavailable)
  if (target.origin === "external" && sandboxKind !== "container") {
    const summary = `isolation level ${sandboxKind} unavailable for origin ${target.origin}`;
    const stoppedState: WorkflowState = {
      ...baseState,
      phase: "stopped",
      stop_reason: "sandbox_unavailable",
      turn: { ...baseState.turn, awaiting: null },
    };
    const effects: Effect[] = [
      {
        type: "emit",
        draft: {
          type: "goal.stopped",
          v: 1,
          actor: "host",
          task_id: null,
          causation_id: event.id,
          idem_key: `${event.id}:goal.stopped`,
          payload: {
            reason: "sandbox_unavailable",
            summary,
            side_effects: [],
          },
        },
      },
    ];
    return { state: stoppedState, effects };
  }

  // Row #1: valid origin/sandbox -> classify, schedule goal:wallclock, need_decision(classify, 1)
  const classifyState: WorkflowState = {
    ...baseState,
    phase: "classify",
    turn: {
      ...baseState.turn,
      awaiting: {
        phase: "classify",
        attempt: 1,
        awaiting_seq: event.goal_seq,
      },
    },
    counters: {
      ...baseState.counters,
      phase_entries: { classify: 1 },
      phase_visit_seq: 1,
    },
    timers: {
      "goal:wallclock": "active",
    },
  };

  // R7-03 (A1-C3 / A2-Imp1, Q-C3-R7-WALLCLOCK-CLAMP):
  // Clamp goal:wallclock due_in_ms to a safe-integer, JS-Date- and Postgres-TIMESTAMPTZ-representable
  // ceiling relative to event.ts so persisted C1-valid budgets up to Number.MAX_SAFE_INTEGER never
  // overflow milliseconds or Date construction while normal durations stay untouched.
  const MAX_JS_DATE_MS = 8_640_000_000_000_000;
  const parsedTs = Date.parse(event.ts);
  const baseMs = Number.isFinite(parsedTs) ? Math.max(0, parsedTs) : 0;
  const maxRepresentableDueMs = Math.max(1000, MAX_JS_DATE_MS - baseMs - 86_400_000);
  const wallclockDueInMs =
    budget.max_wall_clock_s > Math.floor(maxRepresentableDueMs / 1000)
      ? maxRepresentableDueMs
      : budget.max_wall_clock_s * 1000;

  const effects: Effect[] = [
    {
      type: "schedule_timer",
      key: "goal:wallclock",
      due_in_ms: wallclockDueInMs,
      purpose: "goal_wallclock",
      ref: event.goal_id,
    },
    {
      type: "need_decision",
      phase: "classify",
      allowed_tools: ["classify", "stop"],
      attempt: 1,
      awaiting_seq: event.goal_seq,
    },
  ];
  return { state: classifyState, effects };
}
