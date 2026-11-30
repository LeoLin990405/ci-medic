// R28-02 Canon TDD (A1 #2 + A2 #2): the kill confirmation boundary MUST validate stop-decisive
// events against the frozen C1 payload schemas and bind every worker/review result to the ORIGINAL
// enqueued command by (kind, task_id, outbox_id):
//  1. an incomplete `review.passed` (missing required C1 fields) can never mark a review `gone`;
//  2. a `worker.started` without a matching original enqueue is corrupt evidence, not ignorable;
//  3. worker exits / review results bound to a foreign outbox_id (or missing one) fail closed;
//  4. terminal `goal.stopped`/`goal.finished` missing `reason`/`outcome` are never defaulted;
//  5. a fully C1-valid, correctly bound stream still confirms (no over-rejection).
import { describe, expect, it } from "vitest";
import { deriveKillReport } from "../../../src/orchestration/index.js";
import type { EventEnvelopeRecord } from "../../../src/orchestration/ports/goal-service-ports.js";
import { sealC1Event, sealKillStream } from "../../helpers/c1-kill-envelope.js";

const G1 = "g_01JD00000000000000000000G1";
const T1 = "t_01JD00000000000000000000T1";
const R1 = "t_01JD00000000000000000000R1";
const O1 = "o_01JD00000000000000000000A1";
const O2 = "o_01JD00000000000000000000A2";
const O_OTHER = "o_01JD00000000000000000000AX";

const CHECK_IDS = [
  "fresh_clone_tests",
  "scope",
  "tests_untouched",
  "no_new_deps",
  "no_ci_or_lockfile_change",
  "no_skip_only_or_deleted",
  "no_secrets_in_diff",
] as const;

function ev(type: string, payload: Record<string, unknown>, taskId: string | null = null): EventEnvelopeRecord {
  return sealC1Event({ goal_id: G1, goal_seq: 0, type, task_id: taskId, payload }) as unknown as EventEnvelopeRecord;
}

function derive(events: EventEnvelopeRecord[]) {
  return deriveKillReport(
    G1,
    sealKillStream(events.map((e, i) => ({ ...(e as unknown as Record<string, unknown>), goal_seq: i + 1 }))) as EventEnvelopeRecord[],
  );
}

const created = (taskId: string, role: "worker" | "reviewer") =>
  ev("task.created", { task_id: taskId, role, workspace_ref: "ws/t1" }, taskId);

const enqueued = (taskId: string, kind: "start_worker" | "run_review", outboxId: string) =>
  ev("outbox.enqueued", { outbox_id: outboxId, kind, task_id: taskId, idem_key: `${kind}:${taskId}` }, taskId);

const started = (taskId: string, outboxId: string) =>
  ev(
    "worker.started",
    {
      task_id: taskId,
      outbox_id: outboxId,
      claim_token: "c".repeat(32),
      sandbox: "worktree",
      workspace_ref: "ws/t1",
      handle: { host_id: "h1", pgid: 4242 },
      attempt: 1,
    },
    taskId,
  );

const exited = (taskId: string, outboxId: string, reason: string) =>
  ev(
    "worker.exited",
    {
      task_id: taskId,
      outbox_id: outboxId,
      exit_code: null,
      signal: reason === "cancelled" ? null : "SIGKILL",
      reason,
      duration_ms: 10,
      detail: "stopped by operator",
    },
    taskId,
  );

const reviewPassed = (taskId: string, outboxId: string) =>
  ev(
    "review.passed",
    {
      task_id: taskId,
      outbox_id: outboxId,
      target_task_ids: [T1],
      mode: "final",
      plan_version: 1,
      head: "a".repeat(40),
      checks: CHECK_IDS.map((id) => ({ id, ok: true, detail: "ok" })),
    },
    taskId,
  );

const stopped = ev("goal.stopped", { reason: "kill_switch", summary: "killed", side_effects: [] });

describe("R28-02 C1 schema validation and (kind, task_id, outbox_id) binding at the confirmation boundary", () => {
  it("A1 #2: incomplete review.passed (missing required C1 fields) must NOT mark the review gone", () => {
    const report = derive([
      created(R1, "reviewer"),
      enqueued(R1, "run_review", O2),
      ev("review.passed", { task_id: R1, outbox_id: O2 }, R1),
      stopped,
    ]);
    expect(report.confirmed, "incomplete review.passed must fail closed").toBe(false);
  });

  it("A1 #2: worker.started without an original enqueue is corrupt evidence, not ignorable", () => {
    const report = derive([created(T1, "worker"), started(T1, O1), stopped]);
    expect(report.confirmed, "a started worker with no enqueue must never confirm").toBe(false);
  });

  it("A2 #2: worker.exited bound to a FOREIGN outbox_id must fail closed", () => {
    const report = derive([
      created(T1, "worker"),
      enqueued(T1, "start_worker", O1),
      started(T1, O1),
      exited(T1, O_OTHER, "killed"),
      stopped,
    ]);
    expect(report.confirmed, "foreign-outbox worker exit must never confirm").toBe(false);
  });

  it("A2 #2: review.passed bound to a FOREIGN outbox_id must fail closed", () => {
    const report = derive([
      created(R1, "reviewer"),
      enqueued(R1, "run_review", O2),
      reviewPassed(R1, O_OTHER),
      stopped,
    ]);
    expect(report.confirmed, "foreign-outbox review result must never confirm").toBe(false);
  });

  it("A2 #2: incomplete worker.exited (missing C1 exit_code/signal/duration_ms/detail) must fail closed", () => {
    const report = derive([
      created(T1, "worker"),
      enqueued(T1, "start_worker", O1),
      started(T1, O1),
      ev("worker.exited", { task_id: T1, outbox_id: O1, reason: "killed" }, T1),
      stopped,
    ]);
    expect(report.confirmed, "incomplete worker.exited must never confirm").toBe(false);
  });

  it("A2 #2: goal.stopped missing reason must NOT be defaulted into a terminal verdict", () => {
    const report = derive([ev("goal.stopped", { summary: "killed", side_effects: [] })]);
    expect(report.confirmed, "missing stop reason must fail closed").toBe(false);
    expect(report.terminal, "no synthesized terminal verdict").toBeNull();
  });

  it("A2 #2: goal.finished missing outcome must NOT be defaulted into a terminal verdict", () => {
    const report = derive([ev("goal.finished", { summary: "done", evidence: [] })]);
    expect(report.confirmed, "missing finish outcome must fail closed").toBe(false);
    expect(report.terminal, "no synthesized terminal verdict").toBeNull();
  });

  it("A1 #2: goal.stopped missing summary/side_effects (incomplete C1 payload) must fail closed", () => {
    const report = derive([ev("goal.stopped", { reason: "kill_switch" })]);
    expect(report.confirmed, "incomplete goal.stopped must fail closed").toBe(false);
  });

  it("control: a fully C1-valid stream with correct (kind, task_id, outbox_id) binding still confirms", () => {
    const report = derive([
      created(T1, "worker"),
      enqueued(T1, "start_worker", O1),
      started(T1, O1),
      exited(T1, O1, "killed"),
      created(R1, "reviewer"),
      enqueued(R1, "run_review", O2),
      reviewPassed(R1, O2),
      stopped,
    ]);
    expect(report.confirmed, "valid bound evidence must still confirm").toBe(true);
    expect(report.rows.map((r) => r.state)).toEqual(["gone (killed)", "gone (passed)"]);
    expect(report.terminal).toEqual({ state: "stopped", detail: "kill_switch" });
  });
});
