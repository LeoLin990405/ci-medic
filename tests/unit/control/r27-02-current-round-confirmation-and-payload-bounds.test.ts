// R27-02 Canon TDD (A1 #2 + A2 #1, #2): kill confirmation MUST separate the display-only last-seen
// report cache from the CURRENT-round confirmation state, enforce the OpenAPI EventPage cursor rules
// and terminal sequence bounds, and validate stop-relevant event payloads against the C1 contracts:
//  1. a member confirmed in an earlier round whose latest read lags `last_seq`, returns 503, or times
//     out MUST invalidate its confirmation — deadline expiry can never exit 0 on stale reports;
//  2. a missing `next_after` is never a final page; a full page with a null cursor is malformed; a
//     stream exceeding the Goal view `last_seq` is corrupt evidence;
//  3. missing/invalid `outbox.enqueued.kind`, non-enum `worker.exited.reason`, and missing/invalid
//     `review.rejected.outcome` fail closed (never dropped, never synthesized as checks_failed).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ApiClientFactory,
  ApiHttpError,
  EXIT_CODES,
  listPendingKills,
  runCli,
  type ApiClient,
} from "../../../src/control/index.js";
import { deriveKillReport as deriveKillReportRaw } from "../../../src/orchestration/index.js";
import { sealKillStream } from "../../helpers/c1-kill-envelope.js";

function deriveKillReport(goalId: string, events: Array<Record<string, unknown>>) {
  return deriveKillReportRaw(goalId, sealKillStream(events) as never);
}

const G1 = "g_01JD00000000000000000000G1";
const G2 = "g_01JD00000000000000000000G2";
const T1 = "t_01JD00000000000000000000T1";
const R1 = "t_01JD00000000000000000000R1";
const API_URL = "http://127.0.0.1:19972";
const OP_TOKEN = ["tok", "op", "r27", "02"].join("-");
const ADMIN_TOKEN = ["tok", "adm", "r27", "02"].join("-");
const KILL_ID = "kill-0123456789abcdef0123456789abcdef";

function makeIo() {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: (s: string) => {
        stdout += s;
      },
      stderr: (s: string) => {
        stderr += s;
      },
      isTTY: false,
    },
    out: () => stdout,
    err: () => stderr,
  };
}

function fakeApi(handler: Partial<ApiClient>): ApiClient {
  return ApiClientFactory.create("fake", { handler: handler as never }).port;
}

function killReceipt() {
  return { accepted: true as const, request_id: "r_r2702", kill_id: KILL_ID };
}

function received(gid: string, seq: number) {
  return { goal_id: gid, goal_seq: seq, type: "goal.received", task_id: null, payload: {} };
}
function stopped(gid: string, seq: number) {
  return { goal_id: gid, goal_seq: seq, type: "goal.stopped", task_id: null, payload: { reason: "kill_switch", summary: "killed", side_effects: [] } };
}

describe("R27-02 current-round confirmation state (cross-round lag / 503 / timeout)", () => {
  function crossRoundApi(mode: "lag" | "503" | "timeout"): ApiClient {
    let g1Reads = 0;
    let g2Reads = 0;
    return fakeApi({
      killAll: async () => ({ ...killReceipt(), goal_ids: [G2, G1] }),
      getGoal: async (gid: string) => ({ id: gid, state: "stopped", last_seq: 2 }),
      getGoalEvents: async (gid: string, opts: { signal?: AbortSignal }) => {
        if (gid === G2) {
          g2Reads += 1;
          // G2 lags ONLY in round 1 so polling continues; it confirms from round 2 onward.
          if (g2Reads === 1) {
            return { events: [received(G2, 1)], next_after: null };
          }
          return { events: [received(G2, 1), stopped(G2, 2)], next_after: null };
        }
        g1Reads += 1;
        // G1 confirms in round 1, then degrades on every later read.
        if (g1Reads === 1) {
          return { events: [received(G1, 1), stopped(G1, 2)], next_after: null };
        }
        if (mode === "lag") {
          return { events: [received(G1, 1)], next_after: null };
        }
        if (mode === "503") {
          throw new ApiHttpError(503, "not_ready", "draining", "r_503");
        }
        return new Promise<{ events: Array<Record<string, unknown>>; next_after: number | null }>((resolve) => {
          opts.signal?.addEventListener("abort", () => resolve({ events: [], next_after: null }));
        });
      },
    });
  }

  for (const mode of ["lag", "503", "timeout"] as const) {
    it(`A1 #2 / A2 #1: member confirmed earlier then ${mode} on later rounds must NOT exit 0 at deadline (resume key preserved)`, async () => {
      const dataDir = mkdtempSync(join(tmpdir(), `cimedic-r27-02-xround-${mode}-`));
      try {
        const { io, err } = makeIo();
        const code = await runCli(["kill", "--all"], {
          env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_API_URL: API_URL, CIMEDIC_TOKEN_ADMIN: ADMIN_TOKEN },
          cwd: dataDir,
          io,
          apiClient: crossRoundApi(mode),
          killConfirmTimeoutMs: 150,
          pollIntervalMs: 5,
        });
        expect(code, `stale ${mode} confirmation must not succeed; stderr=${err()}`).toBe(
          EXIT_CODES.NOT_CONFIRMED_IN_TIME,
        );
        expect(listPendingKills(dataDir), `stale ${mode} confirmation must retain the resume key`).toHaveLength(1);
      } finally {
        rmSync(dataDir, { recursive: true, force: true });
      }
    });
  }
});

describe("R27-02 EventPage pagination cursor rules and terminal sequence bounds", () => {
  it("A2 #2: a page MISSING next_after is corrupt evidence, never a final page (fail closed, key retained)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r27-02-missing-cursor-"));
    try {
      const api = fakeApi({
        killGoal: async () => killReceipt(),
        getGoal: async () => ({ id: G1, state: "stopped", last_seq: 2 }),
        getGoalEvents: async () => ({ events: [received(G1, 1), stopped(G1, 2)] }) as never,
      });
      const { io, err } = makeIo();
      const code = await runCli(["kill", G1], {
        env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_API_URL: API_URL, CIMEDIC_TOKEN_OPERATOR: OP_TOKEN },
        cwd: dataDir,
        io,
        apiClient: api,
        killConfirmTimeoutMs: 150,
        pollIntervalMs: 5,
      });
      expect(code, `missing next_after must fail closed; stderr=${err()}`).toBe(EXIT_CODES.UNEXPECTED);
      expect(listPendingKills(dataDir)).toHaveLength(1);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("A2 #2: a FULL page (limit events) with a null next_after cursor is malformed (fail closed, key retained)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r27-02-full-null-"));
    try {
      const events: Array<Record<string, unknown>> = [];
      for (let seq = 1; seq <= 500; seq += 1) {
        events.push(seq === 500 ? stopped(G1, seq) : received(G1, seq));
      }
      const api = fakeApi({
        killGoal: async () => killReceipt(),
        getGoal: async () => ({ id: G1, state: "stopped", last_seq: 500 }),
        getGoalEvents: async () => ({ events, next_after: null }),
      });
      const { io, err } = makeIo();
      const code = await runCli(["kill", G1], {
        env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_API_URL: API_URL, CIMEDIC_TOKEN_OPERATOR: OP_TOKEN },
        cwd: dataDir,
        io,
        apiClient: api,
        killConfirmTimeoutMs: 150,
        pollIntervalMs: 5,
      });
      expect(code, `full page with null cursor must fail closed; stderr=${err()}`).toBe(EXIT_CODES.UNEXPECTED);
      expect(listPendingKills(dataDir)).toHaveLength(1);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("A1 #2: an event stream EXCEEDING the Goal view last_seq is corrupt evidence (fail closed, key retained)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r27-02-overlength-"));
    try {
      const api = fakeApi({
        killGoal: async () => killReceipt(),
        getGoal: async () => ({ id: G1, state: "stopped", last_seq: 2 }),
        getGoalEvents: async () => ({
          events: [received(G1, 1), stopped(G1, 2), received(G1, 3)],
          next_after: null,
        }),
      });
      const { io, err } = makeIo();
      const code = await runCli(["kill", G1], {
        env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_API_URL: API_URL, CIMEDIC_TOKEN_OPERATOR: OP_TOKEN },
        cwd: dataDir,
        io,
        apiClient: api,
        killConfirmTimeoutMs: 150,
        pollIntervalMs: 5,
      });
      expect(code, `over-length stream must fail closed; stderr=${err()}`).toBe(EXIT_CODES.UNEXPECTED);
      expect(listPendingKills(dataDir)).toHaveLength(1);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe("R27-02 C1 stop-payload validation in deriveKillReport", () => {
  // R28-02: stop-decisive payloads must be FULL C1 schema members bound by (kind, task_id, outbox_id).
  const OB1 = "o_01JD00000000000000000000B1";
  const OB2 = "o_01JD00000000000000000000B2";
  const CHECK_IDS = [
    "fresh_clone_tests",
    "scope",
    "tests_untouched",
    "no_new_deps",
    "no_ci_or_lockfile_change",
    "no_skip_only_or_deleted",
    "no_secrets_in_diff",
  ];
  const created = (taskId: string, role: string) => ({
    goal_id: G1,
    goal_seq: 1,
    type: "task.created",
    task_id: taskId,
    payload: { task_id: taskId, role, workspace_ref: "ws/x" },
  });
  const enqueued = (taskId: string, kind: unknown, seq = 2) => ({
    goal_id: G1,
    goal_seq: seq,
    type: "outbox.enqueued",
    task_id: taskId,
    payload: { task_id: taskId, outbox_id: OB1, idem_key: `cmd:${taskId}`, ...(kind !== undefined ? { kind } : {}) },
  });
  const exitedEv = (seq: number, reason: string) => ({
    goal_id: G1,
    goal_seq: seq,
    type: "worker.exited",
    task_id: T1,
    payload: { task_id: T1, outbox_id: OB1, exit_code: null, signal: null, reason, duration_ms: 0, detail: "d" },
  });
  const rejectedEv = (seq: number, outcome: string) => ({
    goal_id: G1,
    goal_seq: seq,
    type: "review.rejected",
    task_id: R1,
    payload: {
      task_id: R1,
      outbox_id: OB1,
      target_task_ids: [T1],
      mode: "final",
      plan_version: 1,
      head: "a".repeat(40),
      outcome,
      checks:
        outcome === "checks_failed"
          ? CHECK_IDS.map((id) => ({ id, ok: id !== "fresh_clone_tests", detail: id === "fresh_clone_tests" ? "failed" : "ok" }))
          : CHECK_IDS.map((id) => ({ id, ok: false, detail: id === "fresh_clone_tests" ? outcome : `not run (${outcome})` })),
      failed: outcome === "checks_failed" ? ["fresh_clone_tests"] : CHECK_IDS,
    },
  });
  const terminal = (seq: number) => stopped(G1, seq);

  it("A1 #2: outbox.enqueued with MISSING kind must not drop the task (fail closed)", () => {
    const report = deriveKillReport(G1, [created(T1, "worker"), enqueued(T1, undefined), terminal(3)]);
    expect(report.confirmed).toBe(false);
    expect(report.terminal).toBeNull();
  });

  it("A1 #2: outbox.enqueued with a non-C1 kind must not drop the task (fail closed)", () => {
    const report = deriveKillReport(G1, [created(T1, "worker"), enqueued(T1, "bogus_kind"), terminal(3)]);
    expect(report.confirmed).toBe(false);
    expect(report.terminal).toBeNull();
  });

  it("A1 #2: a valid stop_worker enqueue is accepted and a well-formed stream still confirms", () => {
    const report = deriveKillReport(G1, [
      created(T1, "worker"),
      enqueued(T1, "start_worker"),
      { goal_id: G1, goal_seq: 3, type: "outbox.enqueued", task_id: T1, payload: { task_id: T1, kind: "stop_worker", outbox_id: OB2, idem_key: `stop:${T1}` } },
      exitedEv(4, "killed"),
      terminal(5),
    ]);
    expect(report.confirmed).toBe(true);
    expect(report.rows[0]?.state).toBe("gone (killed)");
  });

  it("A1 #2 / A2 #2: worker.exited with a non-enum reason is corrupt evidence (fail closed)", () => {
    const report = deriveKillReport(G1, [
      created(T1, "worker"),
      enqueued(T1, "start_worker"),
      { goal_id: G1, goal_seq: 3, type: "worker.exited", task_id: T1, payload: { task_id: T1, reason: "definitely_not_c1" } },
      terminal(4),
    ]);
    expect(report.confirmed).toBe(false);
    expect(report.terminal).toBeNull();
  });

  it("A1 #2: worker.exited with a MISSING reason is corrupt evidence (fail closed)", () => {
    const report = deriveKillReport(G1, [
      created(T1, "worker"),
      enqueued(T1, "start_worker"),
      { goal_id: G1, goal_seq: 3, type: "worker.exited", task_id: T1, payload: { task_id: T1 } },
      terminal(4),
    ]);
    expect(report.confirmed).toBe(false);
    expect(report.terminal).toBeNull();
  });

  it("A1 #2: review.rejected with a MISSING outcome must NOT be synthesized as checks_failed (fail closed)", () => {
    const report = deriveKillReport(G1, [
      created(R1, "reviewer"),
      enqueued(R1, "run_review"),
      { goal_id: G1, goal_seq: 3, type: "review.rejected", task_id: R1, payload: { task_id: R1 } },
      terminal(4),
    ]);
    expect(report.confirmed).toBe(false);
    expect(report.terminal).toBeNull();
  });

  it("A1 #2: review.rejected with a non-enum outcome is corrupt evidence (fail closed)", () => {
    const report = deriveKillReport(G1, [
      created(R1, "reviewer"),
      enqueued(R1, "run_review"),
      { goal_id: G1, goal_seq: 3, type: "review.rejected", task_id: R1, payload: { task_id: R1, outcome: "weird_outcome" } },
      terminal(4),
    ]);
    expect(report.confirmed).toBe(false);
    expect(report.terminal).toBeNull();
  });

  it("A1 #2: every C1 worker_exit_reason and review_outcome enum member still confirms", () => {
    for (const reason of ["exited", "timeout", "killed", "crashed", "cancelled"]) {
      const report = deriveKillReport(G1, [
        created(T1, "worker"),
        enqueued(T1, "start_worker"),
        exitedEv(3, reason),
        terminal(4),
      ]);
      expect(report.confirmed, `reason ${reason}`).toBe(true);
    }
    for (const outcome of ["checks_failed", "cancelled", "timeout"]) {
      const report = deriveKillReport(G1, [
        created(R1, "reviewer"),
        enqueued(R1, "run_review"),
        rejectedEv(3, outcome),
        terminal(4),
      ]);
      expect(report.confirmed, `outcome ${outcome}`).toBe(true);
    }
  });

  it("A1 #2: CLI kill with a non-enum worker.exited reason fails closed and retains the resume key", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r27-02-cli-bad-reason-"));
    try {
      const api = fakeApi({
        killGoal: async () => killReceipt(),
        getGoal: async () => ({ id: G1, state: "stopped", last_seq: 4 }),
        getGoalEvents: async () => ({
          events: [
            created(T1, "worker"),
            enqueued(T1, "start_worker"),
            { goal_id: G1, goal_seq: 3, type: "worker.exited", task_id: T1, payload: { task_id: T1, reason: "definitely_not_c1" } },
            terminal(4),
          ],
          next_after: null,
        }),
      });
      const { io, err } = makeIo();
      const code = await runCli(["kill", G1], {
        env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_API_URL: API_URL, CIMEDIC_TOKEN_OPERATOR: OP_TOKEN },
        cwd: dataDir,
        io,
        apiClient: api,
        killConfirmTimeoutMs: 100,
        pollIntervalMs: 5,
      });
      expect(code, `non-enum reason must not confirm; stderr=${err()}`).toBe(EXIT_CODES.NOT_CONFIRMED_IN_TIME);
      expect(listPendingKills(dataDir)).toHaveLength(1);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
