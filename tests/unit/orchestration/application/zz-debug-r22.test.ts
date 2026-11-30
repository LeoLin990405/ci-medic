// R22-04b: the prebuilt `{ build }` ContextBuilder object shape (the pre-C5-class export) is still
// accepted by the composition root after the constructible-class seam was added (backward compat).
import { formalAllowedTools, formalDetectRunaway, fakeExecutorFactoryEntries, flushTicks } from "./r6-helpers.js";
import { expect, it } from "vitest";
import { importAllOrFail } from "../../../helpers/importOrFail.js";
import { GOAL } from "./r7-ids.js";
import { r7EventId, r7Store } from "./r7-store.js";

it("R22-04b a prebuilt {build} ContextBuilder object still wires and runs a turn", async () => {
  const { resolveUpstreamPorts } = await importAllOrFail("src/orchestration/application/upstream.ts", ["resolveUpstreamPorts"]);
  const { wireLiveHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireLiveHost"]);
  const calls: string[] = [];
  const base = r7Store({
    events: [{ goal_seq: 1, type: "goal.received", id: r7EventId(1), causation_id: null, payload: { objective: "x", budget: { max_tokens: 100_000, max_agent_turns: 4, max_worker_runs: 2, max_wall_clock_s: 600 }, limits_snapshot: { turn_timeout_ms: 5_000, turn_token_reserve: 60_000 } } }],
    cursor: 0,
    goalsToAdvance: [GOAL],
  });
  const reasoning = {
    ContextBuilder: { build: () => { calls.push("build"); return { prompt_version: "p5", system: "s", user: "u" }; } },
    AgentRuntimeFactory: { create: () => ({ port: { runTurn: async () => { calls.push("runTurn"); return {}; }, start: () => { calls.push("start"); }, dispose: () => { calls.push("dispose"); } } }) },
  };
  const domain = {
    Goal: { rehydrate: () => ({}) },
    step: () => ({ state: {}, effects: [] }),
    projection: () => ({ state: "working", needs_turn: true, phase: "classify", attempt: 1, awaiting_seq: 1, max_tokens: 100_000, spent_tokens: 0, max_agent_turns: 4, spent_agent_turns: 0, turn_token_reserve: 60_000, turn_timeout_ms: 5_000 }),
    detectRunaway: formalDetectRunaway,
    allowedTools: formalAllowedTools,
    emergencyStop: () => [],
    check: () => ({ allow: true, flags: [] }),
  };
  const ports = resolveUpstreamPorts({ store: { EventStoreFactory: { create: () => base } }, domain, reasoning, execution: {}, review: {} });
  const wired = wireLiveHost({
    domain: ports.domain,
    executorFactories: fakeExecutorFactoryEntries(),
    executor: { implementation: "fake", config: {} },
    runtime: { kind: "fake", config: {} },
    faults: { hit() {}, async pause() {} },
    holder: "host-r22",
    storeKind: "fake",
    storeConfig: {},
    knownSecrets: [],
    timeScale: 1,
  });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) return;
  await wired.started;
  expect(calls).toContain("start");
  for (let i = 0; i < 6; i += 1) {
    wired.host.tick(Date.now());
    await flushTicks(30);
  }
  expect(calls, "the prebuilt object's build() is used").toContain("build");
  expect(calls, "the port-shaped runtime.runTurn() is used").toContain("runTurn");
  await wired.host.shutdown();
  await flushTicks(20);
  expect(calls).toContain("dispose");
}, 12_000);
