// R1-2 Canon TDD regression tests for CLI kill --resume, confirmation deadline, and follow.ts drain order:
// - Auditor 2 C3: kill --resume processes every pending record and summarizes errors instead of aborting on first 404/missing-token.
// - Auditor 1 #4 / Auditor 2 C3: confirmKillMembers bounds paginated event fetches to remaining killConfirmTimeoutMs.
// - Auditor 1 Imp #1 / Auditor 2 Imp #2: followGoal exhausts full pages before checking 5 s drain timeout and does not let client clock skew drop late worker.exited.
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { sealKillStream } from "../../helpers/c1-kill-envelope.js";
import {
  ApiClientFactory,
  ApiHttpError,
  followGoal,
  runCli,
  type ApiClient,
} from "../../../src/control/index.js";

const G1 = "g_01JD00000000000000000000G1";
const G_STALE = "g_01JD0000000000000000000099";
const T1 = "t_01JD00000000000000000000T1";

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

function makeFakeApi(overrides: Partial<ApiClient> = {}): ApiClient {
  return ApiClientFactory.create("fake", { handler: overrides }).port;
}

describe("R1-2 CLI kill --resume, confirmation deadline, and follow drain", () => {
  it("kill --resume attempts every pending kill record even when an earlier record returns 404 or lacks admin token", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "c7-r1-resume-"));
    const pendingDir = join(dataDir, "cli/pending-kill");
    mkdirSync(pendingDir, { recursive: true });

    // Record 1: stale 404 goal
    writeFileSync(
      join(pendingDir, "01-stale.json"),
      JSON.stringify({ idempotency_key: "01-stale", scope: "goal", goal_id: G_STALE, api_url: "http://127.0.0.1:8787" }),
    );
    // Record 2: global kill without admin token available
    writeFileSync(
      join(pendingDir, "02-global.json"),
      JSON.stringify({ idempotency_key: "02-global", scope: "global", api_url: "http://127.0.0.1:8787" }),
    );
    // Record 3: valid goal that should still be resent and confirmed!
    writeFileSync(
      join(pendingDir, "03-valid.json"),
      JSON.stringify({ idempotency_key: "03-valid", scope: "goal", goal_id: G1, api_url: "http://127.0.0.1:8787" }),
    );

    const attemptedKeys: string[] = [];
    const api = makeFakeApi({
      killGoal: async (goalId, key) => {
        attemptedKeys.push(key);
        if (goalId === G_STALE) {
          throw new ApiHttpError(404, "not_found", "not found", "r_404");
        }
        return { accepted: true, request_id: "r_ok", kill_id: "kill-11111111111111111111111111111111" };
      },
      getGoal: async () => ({ id: G1, state: "stopped", last_seq: 3 }),
      getGoalEvents: async () => ({
        events: sealKillStream([
          { goal_id: G1, goal_seq: 1, type: "outbox.enqueued", task_id: T1, payload: { kind: "start_worker", task_id: T1, outbox_id: "o_01JD00000000000000000000C1", idem_key: `start_worker:${T1}` } },
          { goal_id: G1, goal_seq: 2, type: "worker.exited", task_id: T1, payload: { task_id: T1, outbox_id: "o_01JD00000000000000000000C1", exit_code: null, signal: "SIGKILL", reason: "killed", duration_ms: 10, detail: "stopped" } },
          { goal_id: G1, goal_seq: 3, type: "goal.stopped", payload: { reason: "kill_switch", summary: "killed", side_effects: [] } },
        ]),
        next_after: null,
      }),
    });

    const { io, out, err } = makeIo();
    // Only operator token set (no admin token -> record 2 fails auth, record 3 MUST still execute!)
    const code = await runCli(["kill", "--resume"], {
      env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_TOKEN_OPERATOR: "op-tok" },
      cwd: dataDir,
      io,
      apiClient: api,
      killConfirmTimeoutMs: 100,
      pollIntervalMs: 5,
    });

    expect(attemptedKeys).toEqual(["01-stale", "03-valid"]);
    expect(out()).toContain("gone (killed)");
    expect(err()).toContain("not_found");
    expect(err()).toContain("CIMEDIC_TOKEN_ADMIN required");
    expect(existsSync(join(pendingDir, "03-valid.json"))).toBe(false);
    expect(existsSync(join(pendingDir, "01-stale.json"))).toBe(true);
    expect(existsSync(join(pendingDir, "02-global.json"))).toBe(true);
    expect(code).not.toBe(0);
  });

  it("confirmKillMembers aborts hung event pagination at killConfirmTimeoutMs instead of waiting past deadline", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "c7-r1-confirm-deadline-"));
    const api = makeFakeApi({
      killGoal: async () => ({ accepted: true, request_id: "r_1", kill_id: "kill-22222222222222222222222222222222" }),
      // Simulates a hung event-page fetch that never resolves
      getGoalEvents: () => new Promise(() => undefined),
    });

    const { io } = makeIo();
    const start = Date.now();
    const code = await runCli(["kill", G1], {
      env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_TOKEN_OPERATOR: "op-tok" },
      cwd: dataDir,
      io,
      apiClient: api,
      killConfirmTimeoutMs: 60,
      pollIntervalMs: 10,
    });
    expect(code).toBe(11);
    expect(Date.now() - start).toBeLessThan(1000);
  }, 2000);

  it("followGoal exhausts full pages before checking 5 s drain timeout and resists client wall-clock skew", async () => {
    const t0 = "2026-11-28T00:00:00.000Z";
    const t1 = "2026-11-28T00:00:01.000Z";
    // Page 1 (full page of 4) ends with goal.stopped at t0; Page 2 has late worker.exited at t1.
    const allEvents = [
      { goal_id: G1, goal_seq: 1, type: "goal.received", ts: t0, task_id: null, payload: {} },
      { goal_id: G1, goal_seq: 2, type: "outbox.enqueued", ts: t0, task_id: T1, payload: { kind: "start_worker", task_id: T1 } },
      { goal_id: G1, goal_seq: 3, type: "worker.started", ts: t0, task_id: T1, payload: { task_id: T1 } },
      { goal_id: G1, goal_seq: 4, type: "goal.stopped", ts: t0, task_id: null, payload: { reason: "kill_switch", summary: "killed", side_effects: [] } },
      { goal_id: G1, goal_seq: 5, type: "worker.exited", ts: t1, task_id: T1, payload: { task_id: T1, reason: "killed" } },
    ];
    const seen: number[] = [];
    // Client local clock is 60 seconds AHEAD of DB timestamps!
    const skewedNow = Date.parse(t0) + 60_000;

    const res = await followGoal({
      goalId: G1,
      pageLimit: 4,
      fetchPage: async (after, limit) => {
        const slice = allEvents.filter((e) => e.goal_seq > after).slice(0, limit);
        const next_after = slice.length === limit ? slice[slice.length - 1]!.goal_seq : null;
        return { events: slice, next_after };
      },
      onEvent: (ev) => void seen.push(Number(ev["goal_seq"])),
      sleep: async () => undefined,
      nowMs: () => skewedNow,
    });

    // Must read BOTH pages including seq 5 (worker.exited), NOT stop after page 1!
    expect(seen).toEqual([1, 2, 3, 4, 5]);
    expect(res.lastSeq).toBe(5);

    // Also: on live tail with skewed client clock (+60 s ahead of DB t0), must NOT immediately drain on poll 1
    // before worker.exited arrives on poll 2!
    const liveEvents = allEvents.slice(0, 4);
    const liveSeen: number[] = [];
    let polls = 0;
    let localClock = skewedNow;
    await followGoal({
      goalId: G1,
      pageLimit: 500,
      fetchPage: async (after, limit) => {
        polls += 1;
        if (polls === 2) {
          liveEvents.push(allEvents[4]!);
        }
        const slice = liveEvents.filter((e) => e.goal_seq > after).slice(0, limit);
        return { events: slice, next_after: slice.length === limit ? slice[slice.length - 1]!.goal_seq : null };
      },
      onEvent: (ev) => void liveSeen.push(Number(ev["goal_seq"])),
      sleep: async (ms) => {
        localClock += ms;
      },
      nowMs: () => localClock,
    });
    expect(liveSeen).toEqual([1, 2, 3, 4, 5]);
  });
});
