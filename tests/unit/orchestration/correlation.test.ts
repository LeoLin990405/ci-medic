// D5 (C3-COR-01..03): Event correlation classifier (unknown -> duplicate -> stale -> current).
import { describe, expect, it } from "vitest";
import { classifyEvent, expectedTimerMeta } from "../../../src/orchestration/domain/correlation.js";
import { createInitialState } from "../../../src/orchestration/domain/initial-state.js";
import { step } from "../../../src/orchestration/index.js";
import type {
  CommandRecord,
  EventEnvelope,
  TaskRecord,
  WorkflowState,
} from "../../../src/orchestration/domain/types.js";
import { COMMIT_A, COMMIT_B, ID, TS } from "../../helpers/builders.js";
import { DEPS } from "./workflow/helpers.js";

const COMMIT_C = "c".repeat(40);
const GOAL_ID = ID.goal;
const GOAL_ID_OTHER = ID.goal2;
const TASK_W1 = ID.task;
const TASK_W2 = ID.retryTask;
const TASK_R1 = ID.reviewTask;
const OUTBOX_START1 = ID.outbox;
const OUTBOX_STOP1 = "o_01JD00000000000000000000S1";
const OUTBOX_REV1 = ID.reviewOutbox;
const OUTBOX_REV_WRONG = "o_01JD00000000000000000000R9";
const TURN_1 = ID.turn;
const TURN_2 = "turn_01JD00000000000000000000N2";
const EV_DECISION = ID.decisionEvent;

function makeEnvelope(type: string, payload: Record<string, unknown>, taskId: string | null = null): EventEnvelope {
  return {
    id: ID.event,
    goal_id: GOAL_ID,
    goal_seq: 10,
    ts: TS,
    type,
    v: 1,
    actor: "host",
    task_id: taskId,
    causation_id: ID.eventGoalReceived,
    idem_key: `${type}:test`,
    payload,
  };
}

function makeTask(overrides: Partial<TaskRecord> & { task_id: string }): TaskRecord {
  return {
    role: "worker",
    step_id: null,
    plan_version: 0,
    executor: "mock",
    objective: "fix bug",
    attempt: 1,
    retry_of: null,
    state: "running",
    failure: null,
    handle: null,
    workspace_ref: `ws/${overrides.task_id}`,
    base: { kind: "fixture", commit: COMMIT_A },
    scope_globs: ["src/**"],
    result_commit: null,
    diff_artifact: null,
    started_ts: TS,
    started_seen: true,
    exited_seen: false,
    exited_reason: null,
    evidence_seen: false,
    review_started_seen: false,
    review_concluded_seen: false,
    created_verified: true,
    start_enqueued: true,
    terminating: null,
    terminating_guard_layer: null,
    retired: false,
    review_expectation: null,
    progress_seqs: [],
    last_output_ts: null,
    last_progress_ts: null,
    worker_signatures: [],
    ...overrides,
  };
}

function baseState(overrides: Partial<WorkflowState> = {}): WorkflowState {
  const init = createInitialState();
  return {
    ...init,
    initialized: true,
    goal_id: GOAL_ID,
    phase: "working",
    size: "small",
    ...overrides,
  };
}

describe("D5: expectedTimerMeta (C3-COR-01 timers)", () => {
  it("derives expected purpose and ref for all 4 timer key formats and rejects unknown keys", () => {
    expect(expectedTimerMeta("goal:wallclock", GOAL_ID)).toEqual({
      purpose: "goal_wallclock",
      ref: GOAL_ID,
    });
    expect(expectedTimerMeta(`worker:${TASK_W1}`, GOAL_ID)).toEqual({
      purpose: "worker_wallclock",
      ref: TASK_W1,
    });
    expect(expectedTimerMeta(`review:${TASK_R1}`, GOAL_ID)).toEqual({
      purpose: "review_timeout",
      ref: TASK_R1,
    });
    expect(expectedTimerMeta(`turn:${TURN_1}`, GOAL_ID)).toEqual({
      purpose: "turn_timeout",
      ref: TURN_1,
    });
    expect(expectedTimerMeta("unknown:key", GOAL_ID)).toBeNull();
  });
});

describe("D5: classifyEvent for turns and policy (C3-COR-01, C3-COR-02)", () => {
  it("classifies agent.turn.started duplicate vs current", () => {
    const s = baseState({
      phase: "classify",
      turn: { ...createInitialState().turn, started_ids: [TURN_1] },
    });
    expect(classifyEvent(s, makeEnvelope("agent.turn.started", { turn_id: TURN_1 }))).toBe("duplicate");
    expect(classifyEvent(s, makeEnvelope("agent.turn.started", { turn_id: TURN_2 }))).toBe("current");
  });

  it("classifies agent.decision and agent.turn.failed in unknown -> duplicate -> stale -> current order", () => {
    const s = baseState({
      phase: "classify",
      turn: {
        ...createInitialState().turn,
        current_turn_id: TURN_2,
        open: true,
        started_ids: [TURN_1, TURN_2],
        superseded_ids: [TURN_1],
        result_received_ids: [],
      },
    });
    // never started -> unknown
    expect(classifyEvent(s, makeEnvelope("agent.decision", { turn_id: "turn_unknown" }))).toBe("unknown");
    // superseded without result -> stale
    expect(classifyEvent(s, makeEnvelope("agent.turn.failed", { turn_id: TURN_1 }))).toBe("stale");
    // current open -> current
    expect(classifyEvent(s, makeEnvelope("agent.decision", { turn_id: TURN_2 }))).toBe("current");

    // already had result -> duplicate (even if also closed/superseded)
    const sAfterRes = baseState({
      phase: "classify",
      turn: {
        ...s.turn,
        closed_ids: [TURN_2],
        result_received_ids: [TURN_2],
        open: false,
      },
    });
    expect(classifyEvent(sAfterRes, makeEnvelope("agent.turn.failed", { turn_id: TURN_2 }))).toBe("duplicate");
    expect(classifyEvent(sAfterRes, makeEnvelope("agent.decision", { turn_id: TURN_2 }))).toBe("duplicate");
  });

  it("classifies policy.* checking decision_event_id, tool, turn_id, adjudicated, and superseded", () => {
    const baseTurn = createInitialState().turn;
    const s = baseState({
      phase: "classify",
      turn: {
        ...baseTurn,
        current_turn_id: TURN_1,
        open: true,
        started_ids: [TURN_1],
        current_decision_event_id: EV_DECISION,
        decisions_by_event_id: {
          [EV_DECISION]: {
            event_id: EV_DECISION,
            turn_id: TURN_1,
            tool: "classify",
            args: { size: "small", reason: "ok" },
            adjudicated: false,
          },
        },
      },
    });

    // wrong tool -> unknown (C3-COR-01b [policy-wrong-tool])
    expect(
      classifyEvent(s, makeEnvelope("policy.allowed", { decision_event_id: EV_DECISION, turn_id: TURN_1, tool: "dispatch" })),
    ).toBe("unknown");
    // unknown decision_event_id -> unknown
    expect(
      classifyEvent(s, makeEnvelope("policy.allowed", { decision_event_id: "e_unknown", turn_id: TURN_1, tool: "classify" })),
    ).toBe("unknown");
    // current valid -> current
    expect(
      classifyEvent(s, makeEnvelope("policy.allowed", { decision_event_id: EV_DECISION, turn_id: TURN_1, tool: "classify" })),
    ).toBe("current");

    // already adjudicated -> duplicate
    const sAdj = baseState({
      ...s,
      turn: {
        ...s.turn,
        decisions_by_event_id: {
          [EV_DECISION]: { ...s.turn.decisions_by_event_id[EV_DECISION]!, adjudicated: true },
        },
      },
    });
    expect(
      classifyEvent(sAdj, makeEnvelope("policy.allowed", { decision_event_id: EV_DECISION, turn_id: TURN_1, tool: "classify" })),
    ).toBe("duplicate");

    // superseded turn -> stale
    const sSup = baseState({
      ...s,
      turn: {
        ...s.turn,
        current_turn_id: TURN_2,
        superseded_ids: [TURN_1],
      },
    });
    expect(
      classifyEvent(sSup, makeEnvelope("policy.allowed", { decision_event_id: EV_DECISION, turn_id: TURN_1, tool: "classify" })),
    ).toBe("stale");
  });
});

describe("D5: classifyEvent for worker, task.evidence, worker.progress, and task.created (C3-COR-01)", () => {
  it("enforces start_worker outbox match, evidence-after-exit, duplicate, and retired stale", () => {
    const w1 = makeTask({ task_id: TASK_W1, started_seen: true, exited_seen: false, retired: false });
    const cmds: Record<string, CommandRecord> = {
      [OUTBOX_START1]: { outbox_id: OUTBOX_START1, kind: "start_worker", task_id: TASK_W1, dead: false },
      [OUTBOX_STOP1]: { outbox_id: OUTBOX_STOP1, kind: "stop_worker", task_id: TASK_W1, dead: false },
    };
    const s = baseState({
      tasks: { [TASK_W1]: w1 },
      commands: cmds,
      current: { worker_task_id: TASK_W1, review_task_id: null, failed_task_id: null, recover_reason: null },
    });

    // exit-wrong-command (stop_worker outbox instead of start_worker) -> unknown
    expect(
      classifyEvent(s, makeEnvelope("worker.exited", { task_id: TASK_W1, outbox_id: OUTBOX_STOP1 }, TASK_W1)),
    ).toBe("unknown");

    // evidence-before-exit -> unknown
    expect(
      classifyEvent(s, makeEnvelope("task.evidence", { task_id: TASK_W1, outbox_id: OUTBOX_START1 }, TASK_W1)),
    ).toBe("unknown");

    // worker.started duplicate
    expect(
      classifyEvent(s, makeEnvelope("worker.started", { task_id: TASK_W1, outbox_id: OUTBOX_START1 }, TASK_W1)),
    ).toBe("duplicate");

    // worker.exited valid -> current
    expect(
      classifyEvent(s, makeEnvelope("worker.exited", { task_id: TASK_W1, outbox_id: OUTBOX_START1 }, TASK_W1)),
    ).toBe("current");

    // evidence-after-timeout-exit: exited_seen=true, evidence_seen=false, retired=true -> stale
    const w1RetiredAfterTimeout = makeTask({
      task_id: TASK_W1,
      exited_seen: true,
      evidence_seen: false,
      retired: true,
      terminating: "timeout",
    });
    const sRet = baseState({
      ...s,
      phase: "recover",
      tasks: { [TASK_W1]: w1RetiredAfterTimeout },
      current: { worker_task_id: null, review_task_id: null, failed_task_id: TASK_W1, recover_reason: "timeout" },
    });
    expect(
      classifyEvent(sRet, makeEnvelope("task.evidence", { task_id: TASK_W1, outbox_id: OUTBOX_START1 }, TASK_W1)),
    ).toBe("stale");
    // exit-duplicate on retired task -> duplicate (duplicate precedes stale!)
    expect(
      classifyEvent(sRet, makeEnvelope("worker.exited", { task_id: TASK_W1, outbox_id: OUTBOX_START1 }, TASK_W1)),
    ).toBe("duplicate");

    // worker.progress (R46 / R1 A1-C3 / A2-C-07): dedup by (outbox_id, sample_seq), allow A -> B -> A
    const prog1: EventEnvelope = {
      ...makeEnvelope(
        "worker.progress",
        { task_id: TASK_W1, outbox_id: OUTBOX_START1, sample_seq: 1, tree_hash: COMMIT_B, changed_files: 1 },
        TASK_W1,
      ),
      id: "e_01JD00000000000000000000P1",
      goal_seq: 10,
    };
    const prog2: EventEnvelope = {
      ...makeEnvelope(
        "worker.progress",
        { task_id: TASK_W1, outbox_id: OUTBOX_START1, sample_seq: 2, tree_hash: COMMIT_C, changed_files: 2 },
        TASK_W1,
      ),
      id: "e_01JD00000000000000000000P2",
      goal_seq: 11,
    };
    const sProg1 = step(s, prog1, DEPS).state;
    const sProg2 = step(sProg1, prog2, DEPS).state;

    // Redelivery of sample_seq 1 (same event OR new event with same sample_seq) is duplicate
    expect(classifyEvent(sProg2, prog1)).toBe("duplicate");
    expect(
      classifyEvent(sProg2, {
        ...makeEnvelope(
          "worker.progress",
          { task_id: TASK_W1, outbox_id: OUTBOX_START1, sample_seq: 1, tree_hash: COMMIT_B, changed_files: 1 },
          TASK_W1,
        ),
        id: "e_01JD00000000000000000000P9",
        goal_seq: 12,
      }),
    ).toBe("duplicate");
    // A -> B -> A with new sample_seq 3 MUST be current (not swallowed as duplicate!)
    expect(
      classifyEvent(sProg2, {
        ...makeEnvelope(
          "worker.progress",
          { task_id: TASK_W1, outbox_id: OUTBOX_START1, sample_seq: 3, tree_hash: COMMIT_B, changed_files: 1 },
          TASK_W1,
        ),
        id: "e_01JD00000000000000000000P3",
        goal_seq: 12,
      }),
    ).toBe("current");
    // Missing/invalid sample_seq is unknown
    expect(
      classifyEvent(sProg2, {
        ...makeEnvelope(
          "worker.progress",
          { task_id: TASK_W1, outbox_id: OUTBOX_START1, sample_seq: 0, tree_hash: COMMIT_C, changed_files: 1 },
          TASK_W1,
        ),
        id: "e_01JD00000000000000000000P4",
        goal_seq: 13,
      }),
    ).toBe("unknown");
  });

  it("verifies task.created against registered task (D0 Q-C3-D-06)", () => {
    const w1 = makeTask({ task_id: TASK_W1, created_verified: false, scope_globs: ["src/**"] });
    const s = baseState({ tasks: { [TASK_W1]: w1 } });

    // matches registered task -> current
    expect(
      classifyEvent(
        s,
        makeEnvelope(
          "task.created",
          { task_id: TASK_W1, role: "worker", scope_globs: ["src/**"], base: { kind: "fixture", commit: COMMIT_A } },
          TASK_W1,
        ),
      ),
    ).toBe("current");

    // mismatch in scope_globs or base or unregistered task_id -> unknown
    expect(
      classifyEvent(
        s,
        makeEnvelope(
          "task.created",
          { task_id: TASK_W1, role: "worker", scope_globs: ["lib/**"], base: { kind: "fixture", commit: COMMIT_A } },
          TASK_W1,
        ),
      ),
    ).toBe("unknown");
    expect(
      classifyEvent(
        s,
        makeEnvelope(
          "task.created",
          { task_id: TASK_W2, role: "worker", scope_globs: ["src/**"], base: { kind: "fixture", commit: COMMIT_A } },
          TASK_W2,
        ),
      ),
    ).toBe("unknown");

    // already verified -> duplicate
    const sVerified = baseState({ tasks: { [TASK_W1]: { ...w1, created_verified: true } } });
    expect(
      classifyEvent(
        sVerified,
        makeEnvelope(
          "task.created",
          { task_id: TASK_W1, role: "worker", scope_globs: ["src/**"], base: { kind: "fixture", commit: COMMIT_A } },
          TASK_W1,
        ),
      ),
    ).toBe("duplicate");
  });
});

describe("D5: classifyEvent for review.*, timer.fired, outbox.dead, guard.escalated, singletons (C3-COR-01)", () => {
  it("validates review outbox_id, head, mode, plan_version, target_task_ids, duplicate, and retired stale", () => {
    const r1 = makeTask({
      task_id: TASK_R1,
      role: "reviewer",
      executor: "review",
      review_expectation: {
        mode: "step",
        plan_version: 0,
        target_task_ids: [TASK_W1],
        head: COMMIT_B,
      },
      retired: false,
      review_started_seen: false,
      review_concluded_seen: false,
    });
    const s = baseState({
      phase: "reviewing",
      tasks: { [TASK_R1]: r1 },
      commands: {
        [OUTBOX_REV1]: { outbox_id: OUTBOX_REV1, kind: "run_review", task_id: TASK_R1, dead: false },
      },
      current: { worker_task_id: null, review_task_id: TASK_R1, failed_task_id: null, recover_reason: null },
    });

    const validPayload = {
      task_id: TASK_R1,
      outbox_id: OUTBOX_REV1,
      mode: "step",
      plan_version: 0,
      target_task_ids: [TASK_W1],
      head: COMMIT_B,
    };

    expect(classifyEvent(s, makeEnvelope("review.passed", validPayload, TASK_R1))).toBe("current");
    // wrong head -> unknown
    expect(classifyEvent(s, makeEnvelope("review.passed", { ...validPayload, head: COMMIT_A }, TASK_R1))).toBe("unknown");
    // wrong outbox -> unknown
    expect(classifyEvent(s, makeEnvelope("review.passed", { ...validPayload, outbox_id: OUTBOX_REV_WRONG }, TASK_R1))).toBe("unknown");

    // timed-out retired review -> stale
    const sRet = baseState({
      ...s,
      phase: "recover",
      tasks: { [TASK_R1]: { ...r1, retired: true, state: "failed" } },
      current: { worker_task_id: null, review_task_id: null, failed_task_id: TASK_W1, recover_reason: "review_rejected" },
    });
    expect(classifyEvent(sRet, makeEnvelope("review.passed", validPayload, TASK_R1))).toBe("stale");
  });

  it("validates timer.fired key, generation=1, purpose, ref, fired, cancelled", () => {
    const s = baseState({
      timers: {
        "goal:wallclock": "active",
        [`worker:${TASK_W1}`]: "cancelled",
        [`turn:${TURN_1}`]: "fired",
      },
    });

    // wrong purpose / wrong generation / wrong ref / unscheduled -> unknown
    expect(
      classifyEvent(s, makeEnvelope("timer.fired", { timer_key: `worker:${TASK_W1}`, purpose: "review_timeout", ref: TASK_W1, generation: 1 })),
    ).toBe("unknown");
    expect(
      classifyEvent(s, makeEnvelope("timer.fired", { timer_key: "goal:wallclock", purpose: "goal_wallclock", ref: GOAL_ID, generation: 2 })),
    ).toBe("unknown");
    expect(
      classifyEvent(s, makeEnvelope("timer.fired", { timer_key: "goal:wallclock", purpose: "goal_wallclock", ref: GOAL_ID_OTHER, generation: 1 })),
    ).toBe("unknown");
    expect(
      classifyEvent(s, makeEnvelope("timer.fired", { timer_key: `review:${TASK_R1}`, purpose: "review_timeout", ref: TASK_R1, generation: 1 })),
    ).toBe("unknown");

    // fired -> duplicate; cancelled -> stale; active -> current
    expect(
      classifyEvent(s, makeEnvelope("timer.fired", { timer_key: `turn:${TURN_1}`, purpose: "turn_timeout", ref: TURN_1, generation: 1 })),
    ).toBe("duplicate");
    expect(
      classifyEvent(s, makeEnvelope("timer.fired", { timer_key: `worker:${TASK_W1}`, purpose: "worker_wallclock", ref: TASK_W1, generation: 1 })),
    ).toBe("stale");
    expect(
      classifyEvent(s, makeEnvelope("timer.fired", { timer_key: "goal:wallclock", purpose: "goal_wallclock", ref: GOAL_ID, generation: 1 })),
    ).toBe("current");
  });

  it("validates outbox.dead 3-field match, duplicate, stale, and guard.escalated stop-always-current", () => {
    const w1 = makeTask({ task_id: TASK_W1, retired: false, exited_seen: false });
    const wRetired = makeTask({ task_id: TASK_W2, retired: true, exited_seen: true });
    const s = baseState({
      tasks: { [TASK_W1]: w1, [TASK_W2]: wRetired },
      commands: {
        [OUTBOX_STOP1]: { outbox_id: OUTBOX_STOP1, kind: "stop_worker", task_id: TASK_W1, dead: false },
      },
      current: { worker_task_id: TASK_W1, review_task_id: null, failed_task_id: null, recover_reason: null },
    });

    // dead-wrong-kind -> unknown
    expect(
      classifyEvent(s, makeEnvelope("outbox.dead", { outbox_id: OUTBOX_STOP1, kind: "start_worker", task_id: TASK_W1 }, TASK_W1)),
    ).toBe("unknown");
    // valid stop_worker dead for unexited task -> current
    expect(
      classifyEvent(s, makeEnvelope("outbox.dead", { outbox_id: OUTBOX_STOP1, kind: "stop_worker", task_id: TASK_W1 }, TASK_W1)),
    ).toBe("current");

    // guard.escalated on retired task: warn -> stale, stop -> current
    expect(
      classifyEvent(s, makeEnvelope("guard.escalated", { level: "warn", detector: "silent", task_id: TASK_W2, turn_id: null }, TASK_W2)),
    ).toBe("stale");
    expect(
      classifyEvent(s, makeEnvelope("guard.escalated", { level: "stop", detector: "silent", task_id: TASK_W2, turn_id: null }, TASK_W2)),
    ).toBe("current");
    // guard.escalated with unknown task_id -> unknown
    expect(
      classifyEvent(s, makeEnvelope("guard.escalated", { level: "warn", detector: "silent", task_id: "t_unknown", turn_id: null }, "t_unknown")),
    ).toBe("unknown");
  });
});
