// R30-01: every confirmation event is validated before a kill verdict. A corrupted start_worker
// enqueue on a terminal Goal must not disappear into an empty confirmed table. review.passed must
// match the head recorded by review.started. A real unstarted cancel still confirms, and the CLI
// keeps the pending-kill key when confirmation fails.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ApiClientFactory, EXIT_CODES, listPendingKills, runCli, type ApiClient } from "../../../src/control/index.js";
import { deriveKillReport } from "../../../src/orchestration/index.js";
import type { EventEnvelopeRecord } from "../../../src/orchestration/ports/goal-service-ports.js";
import { sealC1Event, sealKillStream } from "../../helpers/c1-kill-envelope.js";

const G1 = "g_01JD00000000000000000000G1";
const T1 = "t_01JD00000000000000000000T1";
const R1 = "t_01JD00000000000000000000R1";
const O1 = "o_01JD00000000000000000000A1";
const O2 = "o_01JD00000000000000000000A2";
const API_URL = "http://127.0.0.1:19930";
const OP_TOKEN = "tok-op-r30-01-confirm";
const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);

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

function reviewPassed(head: string): EventEnvelopeRecord {
  return ev(
    "review.passed",
    {
      task_id: R1,
      outbox_id: O2,
      target_task_ids: [T1],
      mode: "final",
      plan_version: 1,
      head,
      checks: CHECK_IDS.map((id) => ({ id, ok: true, detail: "ok" })),
    },
    R1,
  );
}

function fakeApi(events: EventEnvelopeRecord[]): ApiClient {
  return ApiClientFactory.create("fake", {
    handler: {
      killGoal: async () => ({
        accepted: true,
        request_id: "r_r3001",
        kill_id: "kill-0123456789abcdef0123456789abcdef",
      }),
      getGoal: async (gid: string) => ({ id: gid, state: "stopped", last_seq: 2 }),
      getGoalEvents: async () => ({ events, next_after: null, has_more: false }),
    },
  }).port;
}

describe("R30-01 full-stream C1 validation and review head binding", () => {
  it("a corrupted start_worker enqueue on a terminal Goal must not confirm", () => {
    const corrupt = ev(
      "start_worker",
      { outbox_id: O1, kind: "start_worker", task_id: T1, idem_key: `start_worker:${T1}` },
      T1,
    );
    const report = derive([corrupt, stopped]);
    expect(report.confirmed, "unknown/corrupt enqueue must fail closed").toBe(false);
    expect(report.terminal).toBeNull();
  });

  it("review.passed whose head differs from review.started must not confirm", () => {
    const report = derive([
      ev("outbox.enqueued", { outbox_id: O2, kind: "run_review", task_id: R1, idem_key: `run_review:${R1}` }, R1),
      ev(
        "review.started",
        {
          task_id: R1,
          outbox_id: O2,
          target_task_ids: [T1],
          mode: "final",
          plan_version: 1,
          head: HEAD_A,
        },
        R1,
      ),
      reviewPassed(HEAD_B),
      stopped,
    ]);
    expect(report.confirmed, "mismatched review head must fail closed").toBe(false);
    expect(report.rows.some((r) => r.state.startsWith("gone"))).toBe(false);
  });

  it("control: an unstarted worker cancel still confirms never_started", () => {
    const report = derive([
      ev("outbox.enqueued", { outbox_id: O1, kind: "start_worker", task_id: T1, idem_key: `start_worker:${T1}` }, T1),
      ev(
        "worker.exited",
        {
          task_id: T1,
          outbox_id: O1,
          exit_code: null,
          signal: null,
          reason: "cancelled",
          duration_ms: 0,
          detail: "cancelled before start",
        },
        T1,
      ),
      stopped,
    ]);
    expect(report.confirmed, "legitimate unstarted cancel must still confirm").toBe(true);
    expect(report.rows.map((r) => r.state)).toEqual(["never_started"]);
  });

  it("CLI kill keeps the pending-kill key when the confirmation stream has a corrupt enqueue", async () => {
    const corrupt = sealC1Event({
      goal_id: G1,
      goal_seq: 1,
      type: "start_worker",
      task_id: T1,
      payload: { outbox_id: O1, kind: "start_worker", task_id: T1, idem_key: `start_worker:${T1}` },
    }) as unknown as EventEnvelopeRecord;
    const terminal = sealC1Event({
      goal_id: G1,
      goal_seq: 2,
      type: "goal.stopped",
      task_id: null,
      payload: { reason: "kill_switch", summary: "killed", side_effects: [] },
    }) as unknown as EventEnvelopeRecord;
    const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r30-01-kill-"));
    try {
      let stderr = "";
      const code = await runCli(["kill", G1], {
        env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_API_URL: API_URL, CIMEDIC_TOKEN_OPERATOR: OP_TOKEN },
        cwd: dataDir,
        io: {
          stdout: () => undefined,
          stderr: (s) => {
            stderr += s;
          },
          isTTY: false,
        },
        apiClient: fakeApi([corrupt, terminal]),
        killConfirmTimeoutMs: 200,
        pollIntervalMs: 5,
      });
      expect(code, `corrupt stream must not exit 0; stderr=${stderr}`).not.toBe(EXIT_CODES.SUCCESS);
      expect(listPendingKills(dataDir), "pending-kill recovery key must be kept").toHaveLength(1);
      expect(existsSync(join(dataDir, "cli", "pending-kill"))).toBe(true);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
