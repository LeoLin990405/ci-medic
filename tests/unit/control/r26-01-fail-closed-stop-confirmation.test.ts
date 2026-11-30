// R26-01 Canon TDD (A1 #1 + A2 #1, Imp #1): kill confirmation MUST fail closed on:
//  1. a Goal view with missing/invalid `last_seq` (no authoritative chain head);
//  2. a short page carrying a non-null OpenAPI `next_after` (stalled/truncated page);
//  3. a malformed task-event payload inside `deriveKillReport` (never silently drop a task);
//  4. a Goal view whose terminal state conflicts with the derived terminal verdict;
// and MUST re-read the missing tail when `last_seq` advances between the events read and the Goal
// view read (normal concurrent advancement within the 15s confirmation deadline), instead of
// failing closed as "corrupt".
// All pages use the formal OpenAPI EventPage shape `{ events, next_after }` (NO `has_more`).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ApiClientFactory,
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
const API_URL = "http://127.0.0.1:19963";
const OP_TOKEN = ["tok", "op", "r26", "01"].join("-");

const [GOAL_RECEIVED, GOAL_STOPPED] = sealKillStream([
  { goal_id: G1, goal_seq: 1, type: "goal.received", task_id: null, payload: {} },
  {
    goal_id: G1,
    goal_seq: 2,
    type: "goal.stopped",
    task_id: null,
    payload: { reason: "kill_switch", summary: "killed", side_effects: [] },
  },
]);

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
  return {
    accepted: true as const,
    request_id: "r_r2601",
    kill_id: "kill-0123456789abcdef0123456789abcdef",
  };
}

describe("R26-01 fail-closed stop confirmation (last_seq, EventPage next_after, task payload, terminal view, tail catch-up)", () => {
  it("A1 #1 / A2 #1: deriveKillReport refuses a malformed task-event payload instead of dropping the task", () => {
    // An outbox.enqueued start_worker intent with NO usable task_id must fail closed, so a terminal
    // event + empty table can never confirm cleanup.
    const report = deriveKillReport(G1, [
      { goal_id: G1, goal_seq: 1, type: "outbox.enqueued", task_id: null, payload: { kind: "start_worker" } },
      { goal_id: G1, goal_seq: 2, type: "goal.stopped", task_id: null, payload: { reason: "kill_switch", summary: "killed", side_effects: [] } },
    ]);
    expect(report.confirmed).toBe(false);
    expect(report.terminal).toBeNull();

    // Sanity: a well-formed stream still confirms.
    const ok = deriveKillReport(G1, [GOAL_RECEIVED, GOAL_STOPPED]);
    expect(ok.confirmed).toBe(true);
    expect(ok.terminal?.state).toBe("stopped");
  });

  const badGoalViews: Array<{ name: string; goal: Record<string, unknown>; pageNextAfter: number | null }> = [
    { name: "missing last_seq", goal: { id: G1, state: "stopped" }, pageNextAfter: null },
    { name: "invalid last_seq type", goal: { id: G1, state: "stopped", last_seq: "2" }, pageNextAfter: null },
    { name: "non-terminal view conflict", goal: { id: G1, state: "working", last_seq: 2 }, pageNextAfter: null },
    { name: "terminal view mismatch", goal: { id: G1, state: "finished", last_seq: 2 }, pageNextAfter: null },
    {
      name: "short page with non-null next_after",
      goal: { id: G1, state: "stopped", last_seq: 2 },
      pageNextAfter: 2,
    },
  ];

  for (const bad of badGoalViews) {
    it(`A1 #1 / A2 #1: CLI kill with ${bad.name} fails closed (UNEXPECTED) and retains pending-kill`, async () => {
      const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r26-01-bad-"));
      try {
        const api = fakeApi({
          killGoal: async () => killReceipt(),
          getGoal: async (gid: string) => ({ ...bad.goal, id: gid }),
          getGoalEvents: async () => ({
            events: [GOAL_RECEIVED, GOAL_STOPPED],
            next_after: bad.pageNextAfter,
          }),
        });
        const { io, err } = makeIo();
        const code = await runCli(["kill", G1], {
          env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_API_URL: API_URL, CIMEDIC_TOKEN_OPERATOR: OP_TOKEN },
          cwd: dataDir,
          io,
          apiClient: api,
          killConfirmTimeoutMs: 200,
          pollIntervalMs: 5,
        });
        expect(code, `${bad.name} stderr=${err()}`).not.toBe(EXIT_CODES.SUCCESS);
        expect(code, `${bad.name} must fail closed with UNEXPECTED`).toBe(EXIT_CODES.UNEXPECTED);
        expect(listPendingKills(dataDir), `${bad.name} pending-kill MUST be retained`).toHaveLength(1);
      } finally {
        rmSync(dataDir, { recursive: true, force: true });
      }
    });
  }

  it("A1 Imp #1: CLI kill re-reads the tail within the 15s deadline when Goal.last_seq advances between the events read and the Goal read", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r26-01-tail-"));
    try {
      let eventsPoll = 0;
      const api = fakeApi({
        killGoal: async () => killReceipt(),
        getGoal: async () => ({ id: G1, state: "stopped", last_seq: 2 }),
        getGoalEvents: async () => {
          eventsPoll += 1;
          if (eventsPoll === 1) {
            // First poll: events reader only sees the genesis event (final page), but the Goal view
            // has already advanced to seq 2 — a normal concurrent append, NOT corruption.
            return { events: [GOAL_RECEIVED], next_after: null };
          }
          return { events: [GOAL_RECEIVED, GOAL_STOPPED], next_after: null };
        },
      });
      const { io, err } = makeIo();
      const code = await runCli(["kill", G1], {
        env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_API_URL: API_URL, CIMEDIC_TOKEN_OPERATOR: OP_TOKEN },
        cwd: dataDir,
        io,
        apiClient: api,
        killConfirmTimeoutMs: 15_000,
        pollIntervalMs: 5,
      });
      expect(code, `concurrent tail advancement must confirm; stderr=${err()}`).toBe(EXIT_CODES.SUCCESS);
      expect(eventsPoll, "must re-read the missing tail page").toBeGreaterThanOrEqual(2);
      expect(listPendingKills(dataDir), "confirmed kill must clear pending-kill").toHaveLength(0);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
