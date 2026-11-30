// R29-01 Canon TDD (A1 #1 + A2 #1): kill confirmation must validate the FULL C1 event
// (envelope + payload) before trusting it. A conflicting envelope/payload task_id, a disallowed
// actor, or a review.started that is not bound to the original run_review enqueue fails closed
// (confirmed false — the CLI therefore keeps the recovery key and exits non-zero).
import { describe, expect, it } from "vitest";
import { deriveKillReport } from "../../../src/orchestration/index.js";
import type { EventEnvelopeRecord } from "../../../src/orchestration/ports/goal-service-ports.js";
import { sealC1Event, sealKillStream } from "../../helpers/c1-kill-envelope.js";

const G1 = "g_01JD00000000000000000000G1";
const T1 = "t_01JD00000000000000000000T1";
const T_OTHER = "t_01JD00000000000000000000T2";
const R1 = "t_01JD00000000000000000000R1";
const O1 = "o_01JD00000000000000000000A1";
const O2 = "o_01JD00000000000000000000A2";

const CHECK_IDS = [
  "fresh_clone_tests",
  "scope",
  "tests_untouched",
  "no_new_deps",
  "no_ci_or_lockfile_change",
  "no_skip_only_or_deleted",
  "no_secrets_in_diff",
] as const;

function ev(type: string, payload: Record<string, unknown>, taskId: string | null = null, extra: Record<string, unknown> = {}): EventEnvelopeRecord {
  return sealC1Event({ goal_id: G1, goal_seq: 0, type, task_id: taskId, payload, ...extra }) as unknown as EventEnvelopeRecord;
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

const workerGone = [
  ev("outbox.enqueued", { outbox_id: O1, kind: "start_worker", task_id: T1, idem_key: `start_worker:${T1}` }, T1),
  ev(
    "worker.started",
    {
      task_id: T1,
      outbox_id: O1,
      claim_token: "c".repeat(32),
      sandbox: "worktree",
      workspace_ref: "ws/t1",
      handle: { host_id: "h1", pgid: 4242 },
      attempt: 1,
    },
    T1,
  ),
  ev(
    "worker.exited",
    {
      task_id: T1,
      outbox_id: O1,
      exit_code: null,
      signal: "SIGKILL",
      reason: "killed",
      duration_ms: 10,
      detail: "stopped by operator",
    },
    T1,
  ),
];

describe("R29-01 full C1 event validation at the kill confirmation boundary", () => {
  it("A1 #1: envelope task_id conflicting with payload task_id must not confirm cleanup", () => {
    const exited = ev(
      "worker.exited",
      {
        task_id: T1,
        outbox_id: O1,
        exit_code: null,
        signal: "SIGKILL",
        reason: "killed",
        duration_ms: 10,
        detail: "stopped by operator",
      },
      T_OTHER,
    );
    const report = derive([
      ev("outbox.enqueued", { outbox_id: O1, kind: "start_worker", task_id: T1, idem_key: `start_worker:${T1}` }, T1),
      exited,
      stopped,
    ]);
    expect(report.confirmed, "conflicting envelope/payload task_id must fail closed").toBe(false);
    expect(report.rows.some((r) => r.state.startsWith("gone")), "conflict must not count as gone").toBe(false);
  });

  it("A1 #1: a disallowed actor for worker.exited must not confirm cleanup", () => {
    const exited = ev(
      "worker.exited",
      {
        task_id: T1,
        outbox_id: O1,
        exit_code: null,
        signal: "SIGKILL",
        reason: "killed",
        duration_ms: 10,
        detail: "stopped by operator",
      },
      T1,
      { actor: "reviewer" },
    );
    const report = derive([
      ev("outbox.enqueued", { outbox_id: O1, kind: "start_worker", task_id: T1, idem_key: `start_worker:${T1}` }, T1),
      exited,
      stopped,
    ]);
    expect(report.confirmed, "disallowed actor must fail closed").toBe(false);
  });

  it("A2 #1: an orphaned review.started (no original run_review enqueue) must not confirm", () => {
    const started = ev(
      "review.started",
      {
        task_id: R1,
        outbox_id: O2,
        target_task_ids: [T1],
        mode: "final",
        plan_version: 1,
        head: "a".repeat(40),
      },
      R1,
    );
    const report = derive([...workerGone, started, stopped]);
    expect(report.confirmed, "orphaned review.started must fail closed").toBe(false);
  });

  it("control: a fully valid bound stream, including review.started bound to run_review, still confirms", () => {
    const report = derive([
      ...workerGone,
      ev("outbox.enqueued", { outbox_id: O2, kind: "run_review", task_id: R1, idem_key: `run_review:${R1}` }, R1),
      ev(
        "review.started",
        {
          task_id: R1,
          outbox_id: O2,
          target_task_ids: [T1],
          mode: "final",
          plan_version: 1,
          head: "a".repeat(40),
        },
        R1,
      ),
      ev(
        "review.passed",
        {
          task_id: R1,
          outbox_id: O2,
          target_task_ids: [T1],
          mode: "final",
          plan_version: 1,
          head: "a".repeat(40),
          checks: CHECK_IDS.map((id) => ({ id, ok: true, detail: "ok" })),
        },
        R1,
      ),
      stopped,
    ]);
    expect(report.confirmed, "valid full events must still confirm").toBe(true);
    expect(report.rows.map((r) => r.state)).toEqual(["gone (killed)", "gone (passed)"]);
  });
});
