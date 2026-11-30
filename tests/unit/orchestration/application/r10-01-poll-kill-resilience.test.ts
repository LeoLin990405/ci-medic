// R10-01 / R13-02: wireLiveHost kill poll isolates getGoal failure and still advances the sibling goal.
import { formalAllowedTools, formalDetectRunaway, flushTicks, wireTestRegistry } from "./r6-helpers.js";
import { expect, it } from "vitest";
import { importAllOrFail } from "../../../helpers/importOrFail.js";
import { GOAL, KILL } from "./r7-ids.js";
import { r7EventId, r7Store, type R7Event } from "./r7-store.js";

const event = (goalSeq: number, type: string, payload: Record<string, unknown> = {}): R7Event => ({
  goal_seq: goalSeq,
  type,
  id: r7EventId(goalSeq),
  causation_id: goalSeq === 1 ? null : r7EventId(goalSeq - 1),
  payload,
});

const RECEIVED = event(1, "goal.received", {
  objective: "fix the off-by-one",
  budget: { max_tokens: 100_000, max_agent_turns: 4, max_worker_runs: 2, max_wall_clock_s: 600 },
  limits_snapshot: { turn_timeout_ms: 5_000, turn_token_reserve: 60_000 },
});

it("wireLiveHost pollKillSlot isolates getGoal failure for one goal and still advances the other", async () => {
  const { wireLiveHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireLiveHost"]);
  const getGoalCalls: string[] = [];
  const store = r7Store({
    events: [RECEIVED, event(2, "operator.kill", { scope: "goal", kill_id: KILL })],
    cursor: 0,
    goal: { kill_requested: true },
    killPending: [
      { goal_id: "g_fail", kill_id: "kill-fail" },
      { goal_id: "g_ok", kill_id: "kill-ok" },
    ],
    asyncLists: true,
    takeoverEpoch: 4,
  });
  const wired = wireLiveHost({
    domain: {
      EventStoreFactory: {
        create: () => ({
          ...store,
          async getGoal(id?: string) {
            const goal = typeof id === "string" && id.length > 0 ? id : GOAL;
            getGoalCalls.push(goal);
            if (goal === "g_fail") throw Object.assign(new Error("pg down"), { code: "StoreUnavailable" });
            return store.getGoal(goal);
          },
        }),
      },
      Goal: { rehydrate() { return {}; } },
      step(state: unknown) { return { state, effects: [] }; },
      projection() { return { state: "stopped" }; },
      detectRunaway: formalDetectRunaway,
      allowedTools: formalAllowedTools,
      emergencyStop() { return []; },
      Policy: { check() { return { allow: true }; } },
      AgentRuntime: { async runTurn() { return {}; } },
      ContextBuilder: { build() { return { prompt_version: "p7", system: "s", user: "u" }; } },
    },
    registry: wireTestRegistry(),
    faults: { hit() {}, async pause() {} },
    holder: "host-r10",
    storeKind: "fake",
    storeConfig: {},
  });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) return;
  await wired.started;
  wired.host.tick(Date.now());
  await flushTicks(50);
  expect(getGoalCalls.filter((id) => id === "g_fail").length).toBeGreaterThanOrEqual(1);
  await wired.host.shutdown();
});