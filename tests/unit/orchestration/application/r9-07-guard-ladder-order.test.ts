// R9c-02: awaited guard ladder ordering and tool detectRunaway.
import { expect, it, vi } from "vitest";
import { importAllOrFail } from "../../../helpers/importOrFail.js";
import { flushTicks, wireTestRegistry, formalDetectRunaway, formalAllowedTools } from "./r6-helpers.js";
import { GOAL, TURN } from "./r7-ids.js";
import { r7EventId, r7Store, type R7Event } from "./r7-store.js";

const event = (goalSeq: number, type: string, payload: Record<string, unknown> = {}): R7Event => ({
  goal_seq: goalSeq,
  type,
  id: r7EventId(goalSeq),
  causation_id: goalSeq === 1 ? null : r7EventId(goalSeq - 1),
  payload,
});

const RECEIVED = event(1, "goal.received", {
  objective: "fix",
  budget: { max_tokens: 100_000, max_agent_turns: 4, max_worker_runs: 2, max_wall_clock_s: 600 },
  limits_snapshot: { turn_timeout_ms: 5_000, guard_silent_s: 2, guard_hung_turn_s: 1 },
});

it("records abort but not terminate while a turn stays open", async () => {
  const store = r7Store({
    events: [RECEIVED, event(2, "agent.turn.started", { turn_id: TURN })],
    cursor: 1,
    goalsToAdvance: [GOAL],
  });
  const domain = {
    EventStoreFactory: { create: () => store },
    Goal: { rehydrate() { return { open_turn_id: TURN }; } },
    step() { return { state: {}, effects: [] }; },
    projection() { return { state: "working", needs_turn: true, tasks: [] }; },
    allowedTools: formalAllowedTools,
    emergencyStop() { return []; },
    detectRunaway() {
      return { level: "terminate", detector: "hung_turn", observed: 2, threshold: 1, turn_id: TURN };
    },
    Policy: { check() { return { allow: true }; } },
    AgentRuntime: { async runTurn() { return new Promise(() => undefined); } },
    ContextBuilder: { build() { return { prompt_version: "p", system: "s", user: "u" }; } },
  };
  const { wireLiveHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireLiveHost"]);
  const wired = wireLiveHost({
    domain,
    registry: wireTestRegistry(),
    faults: { hit() {}, async pause() {} },
    holder: "host-r9-07",
    storeKind: "fake",
    storeConfig: {},
    timeScale: 0.001,
  });
  expect(wired.ok).toBe(true);
  if (!wired.ok) return;
  await wired.started;
  wired.host.doorbell();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  try {
    vi.setSystemTime(new Date("2026-11-28T12:00:00.000Z"));
    await flushTicks(30);
    vi.advanceTimersByTime(2_500);
    await flushTicks(30);
    const levels = store.state.events
      .filter((row) => row.type === "guard.escalated")
      .map((row) => (row.payload as { level?: string }).level);
    expect(levels).toContain("abort");
    expect(levels).not.toContain("terminate");
  } finally {
    vi.useRealTimers();
    expect(await wired.host.shutdown()).toMatchObject({ exitCode: 0 });
  }
});

it("noteTool awaits async detectRunaway", async () => {
  const order: string[] = [];
  const { createOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", ["createOrchestrationHost"]);
  const host = createOrchestrationHost({
    claim() { return undefined; },
    renewLease() {},
    advanceGoal() {},
    execute() {},
    recover() {},
    listGoalsToAdvance() { return []; },
    writeHeartbeat() {},
    listKillPending() { return []; },
    tryLock() { return true; },
    takeOverForKill() {},
    advance() {},
    listIncompleteKills() { return []; },
    resumeKill() {},
    async detectRunaway() {
      order.push("detect");
      await new Promise((resolve) => setTimeout(resolve, 5));
      return undefined;
    },
  });
  await host.noteTool();
  expect(order).toEqual(["detect"]);
});