// R8c-03: serialized, awaited runaway guard ladder with strict preconditions.
import { expect, it, vi } from "vitest";
import { importAllOrFail } from "../../../helpers/importOrFail.js";
import { flushTicks, wireTestRegistry, formalDetectRunaway, formalAllowedTools } from "./r6-helpers.js";
import { GOAL, OUTBOX, TASK, TURN } from "./r7-ids.js";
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
  limits_snapshot: {
    turn_timeout_ms: 5_000,
    turn_token_reserve: 60_000,
    guard_silent_s: 2,
    guard_hung_turn_s: 1,
  },
});

it("failed guard.escalated(abort) commit does not abort the open turn", async () => {
  const store = r7Store({
    events: [RECEIVED, event(2, "agent.turn.started", { turn_id: TURN })],
    cursor: 1,
    goalsToAdvance: [GOAL],
    // The batch guard and the post-advance check each try to record the ladder. Both must fail
    // or a later retry would persist abort and abort the turn this test holds open.
    fail: [
      { method: "appendEvents", code: "StoreUnavailable" },
      { method: "appendEvents", code: "StoreUnavailable" },
      { method: "appendEvents", code: "StoreUnavailable" },
      { method: "appendEvents", code: "StoreUnavailable" },
    ],
  });
  let detectCalls = 0;
  const domain = {
    EventStoreFactory: { create: () => store },
    Goal: { rehydrate() { return { open_turn_id: TURN }; } },
    step() { return { state: {}, effects: [] }; },
    projection() { return { state: "working", needs_turn: true, tasks: [] }; },
    allowedTools: formalAllowedTools,
    emergencyStop() { return []; },
    detectRunaway() {
      detectCalls += 1;
      return { level: "abort", detector: "hung_turn", observed: 2, threshold: 1, turn_id: TURN };
    },
    Policy: { check() { return { allow: true }; } },
    AgentRuntime: {
      async runTurn() {
        return new Promise(() => undefined);
      },
    },
    ContextBuilder: { build() { return { prompt_version: "p", system: "s", user: "u" }; } },
  };
  const { wireLiveHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireLiveHost"]);
  const wired = wireLiveHost({
    domain,
    registry: wireTestRegistry(),
    faults: { hit() {}, async pause() {} },
    holder: "host-r8-07",
    storeKind: "fake",
    storeConfig: {},
    timeScale: 0.001,
  });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) return;
  await wired.started;
  wired.host.doorbell();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    vi.setSystemTime(new Date("2026-11-28T12:00:00.000Z"));
    await flushTicks(20);
    vi.advanceTimersByTime(2_000);
    await flushTicks(20);
    expect(detectCalls).toBeGreaterThan(0);
    const started = store.state.events.filter((row) => row.type === "agent.turn.started");
    expect(started).toHaveLength(1);
    expect(store.state.events.some((row) => row.type === "guard.escalated" && (row.payload as { level?: string }).level === "abort")).toBe(false);
  } finally {
    vi.useRealTimers();
    expect(await wired.host.shutdown()).toMatchObject({ exitCode: 0 });
  }
});

it("renewAllHeldLeases runs on the periodic guard tick", async () => {
  const store = r7Store({ events: [RECEIVED], goalsToAdvance: [GOAL] });
  const renews: string[] = [];
  const domain = {
    EventStoreFactory: { create: () => store },
    Goal: { rehydrate() { return {}; } },
    step() { return { state: {}, effects: [] }; },
    projection() { return { state: "working", needs_turn: false, tasks: [] }; },
    allowedTools: formalAllowedTools,
    emergencyStop() { return []; },
    detectRunaway() { return undefined; },
    Policy: { check() { return { allow: true }; } },
    AgentRuntime: { async runTurn() { return {}; } },
    ContextBuilder: { build() { return { prompt_version: "p", system: "s", user: "u" }; } },
  };
  const { wireLiveHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireLiveHost"]);
  const wired = wireLiveHost({
    domain,
    registry: wireTestRegistry(),
    faults: { hit() {}, async pause() {} },
    holder: "host-r8-07",
    storeKind: "fake",
    storeConfig: {},
    timeScale: 0.001,
  });
  expect(wired.ok).toBe(true);
  if (!wired.ok) return;
  await wired.started;
  wired.host.doorbell();
  await flushTicks(40);
  const before = store.calls.leases.filter((row) => row.op === "renew").length;
  wired.host.tick(20_000);
  await flushTicks(8);
  wired.host.tick(20_010);
  await flushTicks(8);
  const after = store.calls.leases.filter((row) => row.op === "renew").length;
  expect(after).toBeGreaterThan(before);
  renews.push("ok");
  expect(renews).toEqual(["ok"]);
  expect(await wired.host.shutdown()).toMatchObject({ exitCode: 0 });
});

it("revoke_lease is not recorded while a Worker lacks worker.exited", async () => {
  const store = r7Store({
    events: [
      RECEIVED,
      event(2, "task.created", { task_id: TASK, role: "worker" }),
      event(3, "worker.started", { task_id: TASK, outbox_id: OUTBOX, handle: "h-1" }),
    ],
    cursor: 2,
    goalsToAdvance: [GOAL],
  });
  const domain = {
    EventStoreFactory: { create: () => store },
    Goal: { rehydrate() { return {}; } },
    step() { return { state: {}, effects: [] }; },
    projection() { return { state: "working", needs_turn: false, tasks: [{ task_id: TASK, state: "running" }] }; },
    allowedTools: formalAllowedTools,
    emergencyStop() { return []; },
    detectRunaway() {
      return { level: "revoke_lease", detector: "silent_worker", observed: 2, threshold: 1, task_id: TASK };
    },
    Policy: { check() { return { allow: true }; } },
    AgentRuntime: { async runTurn() { return {}; } },
    ContextBuilder: { build() { return { prompt_version: "p", system: "s", user: "u" }; } },
  };
  const { wireLiveHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireLiveHost"]);
  const wired = wireLiveHost({
    domain,
    registry: wireTestRegistry(),
    faults: { hit() {}, async pause() {} },
    holder: "host-r8-07",
    storeKind: "fake",
    storeConfig: {},
  });
  expect(wired.ok).toBe(true);
  if (!wired.ok) return;
  await wired.started;
  wired.host.doorbell();
  await flushTicks(60);
  const levels = store.state.events
    .filter((row) => row.type === "guard.escalated")
    .map((row) => (row.payload as { level?: string }).level);
  expect(levels.includes("revoke_lease")).toBe(false);
  expect(await wired.host.shutdown()).toMatchObject({ exitCode: 0 });
});