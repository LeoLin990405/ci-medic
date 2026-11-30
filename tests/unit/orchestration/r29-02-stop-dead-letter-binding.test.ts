// R29-02 Canon TDD (A1 #2 + A2 #2): outbox.dead{stop_worker} binds to the original stop_worker
// command id for BOTH worker and review tasks. While the exit is still unconfirmed the row is
// stop_failed. A later bound terminal result (worker.exited or review.rejected) moves that same
// task to gone instead of permanently failing the report on the historic dead letter.
import { describe, expect, it } from "vitest";
import { deriveKillReport } from "../../../src/orchestration/index.js";
import type { EventEnvelopeRecord } from "../../../src/orchestration/ports/goal-service-ports.js";
import { sealC1Event, sealKillStream } from "../../helpers/c1-kill-envelope.js";

const G1 = "g_01JD00000000000000000000G1";
const T1 = "t_01JD00000000000000000000T1";
const R1 = "t_01JD00000000000000000000R1";
const O1 = "o_01JD00000000000000000000A1";
const O2 = "o_01JD00000000000000000000A2";
const O3 = "o_01JD00000000000000000000A3";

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
    sealKillStream(
      events.map((e, i) => ({ ...(e as unknown as Record<string, unknown>), goal_seq: i + 1 })),
    ) as unknown as EventEnvelopeRecord[],
  );
}

const stopped = ev("goal.stopped", { reason: "kill_switch", summary: "killed", side_effects: [] });

function deadStop(taskId: string, outboxId: string): EventEnvelopeRecord {
  return ev(
    "outbox.dead",
    {
      outbox_id: outboxId,
      kind: "stop_worker",
      task_id: taskId,
      attempts: 2,
      error_code: "worker_unconfirmed",
      last_error: "stop command was not acknowledged",
    },
    taskId,
  );
}

const workerArmed = [
  ev("outbox.enqueued", { outbox_id: O1, kind: "start_worker", task_id: T1, idem_key: `start_worker:${T1}` }, T1),
  ev(
    "worker.started",
    {
      task_id: T1,
      outbox_id: O1,
      claim_token: "c".repeat(32),
      sandbox: "worktree",
      workspace_ref: "ws/t1",
      handle: { host_id: "h1", pgid: 7 },
      attempt: 1,
    },
    T1,
  ),
  ev("outbox.enqueued", { outbox_id: O3, kind: "stop_worker", task_id: T1, idem_key: `stop_worker:${T1}` }, T1),
];

const reviewArmed = [
  ev("outbox.enqueued", { outbox_id: O2, kind: "run_review", task_id: R1, idem_key: `run_review:${R1}` }, R1),
  ev("outbox.enqueued", { outbox_id: O3, kind: "stop_worker", task_id: R1, idem_key: `stop_worker:${R1}` }, R1),
];

describe("R29-02 stop_worker dead letters bind by original command id", () => {
  it("A1 #2: a bound worker dead letter is stop_failed until the worker exit arrives, then gone", () => {
    const pending = derive([...workerArmed, deadStop(T1, O3), stopped]);
    expect(pending.confirmed).toBe(false);
    expect(pending.rows.map((r) => r.state)).toEqual(["stop_failed"]);

    const exited = ev(
      "worker.exited",
      {
        task_id: T1,
        outbox_id: O1,
        exit_code: null,
        signal: "SIGKILL",
        reason: "killed",
        duration_ms: 4,
        detail: "stopped",
      },
      T1,
    );
    const gone = derive([...workerArmed, deadStop(T1, O3), exited, stopped]);
    expect(gone.confirmed).toBe(true);
    expect(gone.rows.map((r) => r.state)).toEqual(["gone (killed)"]);
  });

  it("A2 #2: a bound review dead letter is stop_failed until review.rejected, then gone", () => {
    const pending = derive([...reviewArmed, deadStop(R1, O3), stopped]);
    expect(pending.confirmed).toBe(false);
    expect(pending.rows.map((r) => r.state)).toEqual(["stop_failed"]);

    const rejected = ev(
      "review.rejected",
      {
        task_id: R1,
        outbox_id: O2,
        target_task_ids: [T1],
        mode: "final",
        plan_version: 1,
        head: "a".repeat(40),
        outcome: "cancelled",
        checks: CHECK_IDS.map((id) => ({ id, ok: false, detail: id === "fresh_clone_tests" ? "cancelled" : "not run (cancelled)" })),
        failed: [...CHECK_IDS],
      },
      R1,
    );
    const gone = derive([...reviewArmed, deadStop(R1, O3), rejected, stopped]);
    expect(gone.confirmed).toBe(true);
    expect(gone.rows.map((r) => r.state)).toEqual(["gone (cancelled)"]);
  });

  it("an outbox.dead whose outbox_id is not the original stop_worker command fails closed", () => {
    const foreign = derive([...workerArmed, deadStop(T1, O2), stopped]);
    expect(foreign.confirmed).toBe(false);
    expect(foreign.terminal).toBeNull();
  });
});
