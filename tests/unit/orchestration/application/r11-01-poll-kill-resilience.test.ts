// R11-01: live wireLiveHost in-turn kill poll survives StoreUnavailable then aborts on kill.
import { formalAllowedTools, formalDetectRunaway, emitTaskCreatedDraft, flushTicks, wireTestRegistry } from "./r6-helpers.js";
import { afterEach, beforeEach, expect, it } from "vitest";
import { importAllOrFail } from "../../../helpers/importOrFail.js";
import { GOAL, REVIEW_TASK, TASK } from "./r7-ids.js";
import { r7EventId, r7Store, type R7Event } from "./r7-store.js";

const unhandled: unknown[] = [];
process.on("unhandledRejection", (reason) => {
  unhandled.push(reason);
});

beforeEach(() => {
  unhandled.length = 0;
});

afterEach(async () => {
  await flushTicks(8);
  expect(unhandled).toEqual([]);
});

const event = (goalSeq: number, type: string, payload: unknown = {}): R7Event => ({
  goal_seq: goalSeq,
  type,
  id: r7EventId(goalSeq),
  causation_id: goalSeq === 1 ? null : r7EventId(goalSeq - 1),
  payload,
});

const RECEIVED = event(1, "goal.received", {
  objective: "fix the off-by-one",
  budget: { max_tokens: 100_000, max_agent_turns: 4, max_worker_runs: 2, max_wall_clock_s: 600 },
  limits_snapshot: { turn_timeout_ms: 2_000, turn_token_reserve: 60_000, worker_timeout_ms: 1000, review_timeout_ms: 1000 },
});

it("wireLiveHost in-turn kill poll notes getGoal rejection then aborts on kill without unhandledRejection", async () => {
  let pollReadFailures = 0;
  let runTurnCalled = false;
  const executorErrors: string[] = [];
  const store = r7Store({ events: [RECEIVED, event(2, "task.evidence", { scope_ok: true })], cursor: 0, goalsToAdvance: [GOAL] });
  const realGetGoal = store.getGoal.bind(store);
  store.getGoal = async (goalId?: string) => {
    if (!runTurnCalled) return realGetGoal(goalId);
    pollReadFailures += 1;
    if (pollReadFailures === 1) {
      throw Object.assign(new Error("pg down"), { code: "StoreUnavailable" });
    }
    const row = await realGetGoal(goalId);
    return { ...(row as Record<string, unknown>), kill_requested: true };
  };

  const { wireLiveHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireLiveHost"]);
  let runtimeSignal: { aborted: boolean; reason?: string } = { aborted: false };
  const live = {
    state: "reviewing",
    size: "small",
    outcome: null,
    stop_reason: null,
    spent: { tokens: 40_000, agent_turns: 1, worker_runs: 1, wall_clock_s: 3 },
    awaiting: { phase: "finalize", attempt: 1, awaiting_seq: 3 },
    needs_turn: true,
    guard_narrowed: true,
    tasks: [{ task_id: TASK, role: "worker", state: "succeeded" }, { task_id: REVIEW_TASK, role: "reviewer", state: "pending" }],
  };
  const idle = {
    state: "working",
    size: "small",
    outcome: null,
    stop_reason: null,
    spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
    awaiting: null,
    needs_turn: false,
    guard_narrowed: false,
    tasks: [],
  };
  const domain = {
    EventStoreFactory: { create: () => store },
    Goal: { rehydrate: () => ({ reviewRegistered: false }) },
    step(state: { reviewRegistered: boolean }, seen: R7Event) {
      if (seen.type === "task.evidence") {
        return {
          state: { reviewRegistered: true },
          effects: [
            { kind: "emit", type: "task.created", draft: emitTaskCreatedDraft(REVIEW_TASK, "reviewer") },
            { effect: "enqueue", kind: "run_review", task_id: REVIEW_TASK, idem_key: `run_review:${REVIEW_TASK}` },
          ],
        };
      }
      return { state, effects: [] };
    },
    projection(state: { reviewRegistered: boolean }) {
      return state.reviewRegistered ? live : idle;
    },
    detectRunaway: formalDetectRunaway,
    allowedTools: formalAllowedTools,
    emergencyStop: () => [],
    Policy: { check: () => ({ allow: true, flags: [] }) },
    AgentRuntime: {
      runTurn(request: { signal?: { aborted: boolean; reason?: string } }) {
        runTurnCalled = true;
        runtimeSignal = request.signal ?? { aborted: false };
        return new Promise<{ kind: "aborted"; reason: string }>((resolve) => {
          const check = (): void => {
            if (runtimeSignal.aborted) {
              resolve({ kind: "aborted", reason: runtimeSignal.reason ?? "kill" });
              return;
            }
            setTimeout(check, 20);
          };
          check();
        });
      },
    },
    ContextBuilder: { build: () => ({ prompt_version: "p7", system: "s", user: "u" }) },
  };

  const wired = wireLiveHost({
    domain,
    registry: wireTestRegistry(),
    faults: { hit() {}, async pause() {} },
    holder: "host-r11-01",
    storeKind: "fake",
    storeConfig: {},
    onExecutorError(line: string) {
      executorErrors.push(line);
    },
  });
  expect(wired.ok).toBe(true);
  if (!wired.ok) return;
  await wired.started;
  wired.host.doorbell();
  await flushTicks(40);
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 200);
  });
  await flushTicks(20);
  expect(runTurnCalled).toBe(true);
  expect(pollReadFailures).toBeGreaterThanOrEqual(2);
  expect(executorErrors.some((line) => line.includes("pg down") || line.includes("StoreUnavailable"))).toBe(true);
  expect(runtimeSignal.aborted).toBe(true);
  expect(runtimeSignal.reason).toBe("kill");
  await wired.host.shutdown();
});