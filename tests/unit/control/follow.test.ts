// D5 unit tests: polling follower, drain state rebuilt from history, 5 s drain grace,
// unreachable 30 s retry budget, and /stream 503 (C7-API-09).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "../../helpers/repo.js";
import { createHttpServer, evaluateDrainState, followGoal } from "../../../src/control/index.js";

const G1 = "g_01JD00000000000000000000G1";
const T1 = "t_01JD00000000000000000000T1";
const R1 = "t_01JD00000000000000000000R1";

function ev(seq: number, type: string, ts: string, payload: Record<string, unknown> = {}, taskId: string | null = null) {
  return { goal_id: G1, goal_seq: seq, type, ts, task_id: taskId, payload };
}

describe("D5 C7-API-09 follow polling & drain rule", () => {
  it("evaluateDrainState rebuilds open workers/reviews from full history and drains when all exit or after 5 s", () => {
    const t0 = "2026-11-28T00:00:00.000Z";
    const t1 = "2026-11-28T00:00:01.000Z";
    const t6 = "2026-11-28T00:00:06.000Z";

    const beforeExit = [
      ev(1, "goal.received", t0),
      ev(2, "outbox.enqueued", t0, { kind: "start_worker", task_id: T1 }, T1),
      ev(3, "goal.stopped", t0, { reason: "kill_switch" }),
    ];
    // Terminal reached, worker still open, only 1 s elapsed -> NOT drained
    const s1 = evaluateDrainState(beforeExit, Date.parse(t1));
    expect(s1.terminal).toEqual({ state: "stopped", detail: "kill_switch", ts: t0 });
    expect(s1.openWorkerTasks).toEqual([T1]);
    expect(s1.drained).toBe(false);

    // 5 s+ elapsed since terminal.ts -> drained by 5 s deadline
    const sTimeout = evaluateDrainState(beforeExit, Date.parse(t6));
    expect(sTimeout.drained).toBe(true);

    // Worker exits -> drained immediately even at t1
    const afterExit = [...beforeExit, ev(4, "worker.exited", t1, { task_id: T1, reason: "killed" }, T1)];
    const sDone = evaluateDrainState(afterExit, Date.parse(t1));
    expect(sDone.openWorkerTasks).toEqual([]);
    expect(sDone.drained).toBe(true);

    // Open review blocks drain until review.passed / review.rejected arrives
    const openReview = [
      ev(1, "goal.received", t0),
      ev(2, "outbox.enqueued", t0, { kind: "run_review", task_id: R1 }, R1),
      ev(3, "goal.stopped", t0, { reason: "kill_switch" }),
    ];
    expect(evaluateDrainState(openReview, Date.parse(t1)).drained).toBe(false);
    expect(
      evaluateDrainState([...openReview, ev(4, "review.rejected", t1, { task_id: R1, outcome: "cancelled" }, R1)], Date.parse(t1)).drained,
    ).toBe(true);
  });

  it("followGoal continues immediately on full 500-event pages and sleeps only on partial pages", async () => {
    const t0 = "2026-11-28T00:00:00.000Z";
    const allEvents = Array.from({ length: 620 }, (_, idx) =>
      idx === 619 ? ev(620, "goal.finished", t0, { outcome: "fixed" }) : ev(idx + 1, "worker.output", t0, { text: `line ${idx + 1}` }),
    );
    let sleepCalls = 0;
    const seen: number[] = [];

    const result = await followGoal({
      goalId: G1,
      fetchPage: async (after, limit) => {
        const slice = allEvents.filter((e) => e.goal_seq > after).slice(0, limit);
        const next_after = slice.length === limit ? slice[slice.length - 1]!.goal_seq : null;
        return { events: slice, next_after };
      },
      onEvent: (e) => void seen.push(Number(e["goal_seq"])),
      sleep: async () => {
        sleepCalls += 1;
      },
      nowMs: () => Date.parse(t0),
    });

    expect(result.timedOut).toBe(false);
    expect(result.terminal?.state).toBe("finished");
    expect(seen.length).toBe(620);
    expect(seen[0]).toBe(1);
    expect(seen[619]).toBe(620);
    // Page 1 (500, full) -> immediate page 2 (120, drained) -> 0 sleeps!
    expect(sleepCalls).toBe(0);
  });

  it("C7-API-09a restart-after-terminal & late-exit: rebuilds drain state from after=0 and waits for late worker.exited", async () => {
    const t0 = "2026-11-28T00:00:00.000Z";
    const t1 = "2026-11-28T00:00:01.000Z";
    const storeEvents = [
      ev(1, "goal.received", t0),
      ev(2, "outbox.enqueued", t0, { kind: "start_worker", task_id: T1 }, T1),
      ev(3, "goal.stopped", t0, { reason: "kill_switch" }),
    ];

    let polls = 0;
    let clock = Date.parse(t0);
    const seen: number[] = [];

    // Simulate restart AFTER goal.stopped already committed (monitor starts fresh at after=0)
    // and worker.exited arrives on the second poll (1 s later).
    const res = await followGoal({
      goalId: G1,
      fetchPage: async (after, limit) => {
        polls += 1;
        if (polls === 2) {
          clock = Date.parse(t1);
          storeEvents.push(ev(4, "worker.exited", t1, { task_id: T1, reason: "killed" }, T1));
        }
        const slice = storeEvents.filter((e) => e.goal_seq > after).slice(0, limit);
        return { events: slice, next_after: slice.length === limit ? slice[slice.length - 1]!.goal_seq : null };
      },
      onEvent: (e) => void seen.push(Number(e["goal_seq"])),
      sleep: async () => undefined,
      nowMs: () => clock,
    });

    expect(res.terminal).toEqual({ state: "stopped", detail: "kill_switch", ts: t0 });
    expect(seen).toEqual([1, 2, 3, 4]);
    expect(polls).toBe(2);
  });

  it("retries transient API errors every 1 s and throws FollowUnreachableError after 30 s", async () => {
    let clock = 0;
    let attempts = 0;
    await expect(
      followGoal({
        goalId: G1,
        fetchPage: async () => {
          attempts += 1;
          throw new Error("ECONNREFUSED");
        },
        onEvent: () => undefined,
        pollIntervalMs: 1000,
        unreachableTimeoutMs: 30_000,
        sleep: async (ms) => {
          clock += ms;
        },
        nowMs: () => clock,
      }),
    ).rejects.toMatchObject({ name: "FollowUnreachableError" });
    expect(attempts).toBeGreaterThanOrEqual(30);
  });

  it("C7-API-09a stream-deferred: GET /v1/goals/{id}/stream returns 503 not_ready", async () => {
    const openApiYaml = readFileSync(join(REPO_ROOT, "contracts/openapi/v1.yaml"), "utf8");
    const TV = "viewer-token-0123456789abcdef0123456789";
    const srv = createHttpServer({
      openApiYaml,
      tokens: {
        viewer: TV,
        operator: "operator-token-0123456789abcdef01234567",
        admin: "admin-token-0123456789abcdef01234567890",
      },
      allowNonLoopback: false,
      logger: { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } },
      telemetry: {
        startSpan: () => ({ setAttr() {}, recordError() {}, end() {} }),
        counter: () => ({ inc() {} }),
        histogram: () => ({ observe() {} }),
      },
      goalService: {
        submitGoal: async () => { throw new Error("unused"); },
        getGoal: async () => null,
        getGoalEvents: async () => null,
        killGoal: async () => ({ kill_id: "kill-00000000000000000000000000000000" }),
        killAll: async () => ({ kill_id: "kill-00000000000000000000000000000000", goal_ids: [] }),
      },
      traceService: { getTrace: async () => null },
      readiness: {
        db: async () => true,
        migrations: async () => true,
        events_append_only: async () => true,
        agent_runtime: async () => true,
        flags_preconditions: async () => true,
        sandbox: async () => true,
        sandbox_topology: async () => true,
        scheduler: async () => true,
      },
      auditSink: { recordOperatorAction: async () => undefined },
    });
    try {
      const res = await srv.inject({
        method: "GET",
        url: `/v1/goals/${G1}/stream`,
        headers: { authorization: `Bearer ${TV}` },
      });
      expect(res.status).toBe(503);
      const body = res.json() as { error: { code: string } };
      expect(body.error.code).toBe("not_ready");
    } finally {
      await srv.close();
    }
  });
});
