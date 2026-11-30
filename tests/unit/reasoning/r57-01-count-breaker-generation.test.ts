import { expect, it } from "vitest";
import { BreakerRegistry } from "../../../src/reasoning/application/breaker.js";
import { AgentRuntimeFactory, type GoalView, type Logger, type MonotonicClock, type TurnRequest } from "../../../src/reasoning/index.js";

const key = { providerId: "anthropic", hostKey: "test-host" } as const;

it("counts retryable count failures in the shared breaker without a completion slot", () => {
  let now = 0;
  const breakers = new BreakerRegistry({ now: () => now });
  const generation = breakers.getGeneration(key);
  for (let i = 0; i < 4; i += 1) breakers.recordCountFailure(key, generation, "http_5xx", now);
  expect(breakers.getState(key)).toBe("closed");
  breakers.recordCountFailure(key, generation, "http_429", now);
  expect(breakers.getState(key)).toBe("open");
  expect(breakers.isOpenOrProbeBusy(key, now + 29_999)).toBe(true);
  expect(breakers.isOpenOrProbeBusy(key, now + 30_000)).toBe(false);
});

it("renews one expired open generation from a count failure without claiming a half-open probe", () => {
  let now = 0;
  const breakers = new BreakerRegistry({ now: () => now });
  const closedGeneration = breakers.getGeneration(key);
  for (let i = 0; i < 5; i += 1) breakers.recordCountFailure(key, closedGeneration, "http_5xx", now);
  const expiredGeneration = breakers.getGeneration(key);
  now = 30_000;
  expect(breakers.isOpenOrProbeBusy(key, now)).toBe(false);

  breakers.recordCountFailure(key, expiredGeneration, "unknown_outcome", now);
  expect(breakers.getState(key)).toBe("open");
  expect(breakers.isOpenOrProbeBusy(key, now + 29_999)).toBe(true);
  expect(breakers.isOpenOrProbeBusy(key, now + 30_000)).toBe(false);
  // A second failure from the expired generation is stale and cannot extend the renewed window.
  breakers.recordCountFailure(key, expiredGeneration, "http_5xx", now + 30_001);
  expect(breakers.isOpenOrProbeBusy(key, now + 30_000)).toBe(false);
});

it("ignores a stale count failure while a real completion probe owns the newer generation", () => {
  let now = 0;
  const breakers = new BreakerRegistry({ now: () => now });
  const closedGeneration = breakers.getGeneration(key);
  for (let i = 0; i < 5; i += 1) breakers.recordCountFailure(key, closedGeneration, "http_5xx", now);
  now = 30_000;
  const countGeneration = breakers.getGeneration(key);
  const probe = breakers.tryClaimSendSlot(key, now);
  expect(probe).toMatchObject({ ok: true, isProbe: true });

  breakers.recordCountFailure(key, countGeneration, "http_5xx", now + 1);
  expect(breakers.getState(key)).toBe("half_open");
  expect(breakers.isOpenOrProbeBusy(key, now + 1)).toBe(true);
  if (probe.ok) breakers.recordSuccess(key, probe);
  expect(breakers.getState(key)).toBe("closed");
});

it("does not count a malformed HTTP 200 count response as a provider breaker failure", async () => {
  let countCalls = 0;
  let streamCalls = 0;
  const now = 10_000;
  const clock: MonotonicClock = { now: () => now };
  const breakers = new BreakerRegistry(clock);
  const generation = breakers.getGeneration(key);
  breakers.recordCountFailure(key, generation, "http_5xx", now);
  breakers.recordCountFailure(key, generation, "http_5xx", now);
  const logger: Logger = { debug() {}, info() {}, warn() {}, error() {}, child() { return logger; }, flush: async () => {} };
  const goalView: GoalView = {
    async getGoal() {
      return {
        goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV", tenant_id: "default", fixture: "fix-math", scenario: "s1",
        origin: "fixture", state: "dispatch", objective: "o", allowed_scope: ["src/**"], evidence: [],
        budget: { max_tokens: 100000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 600 },
        spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
      };
    },
    async listTasks() { return []; },
    async getTaskResult() { return null; },
    async readPointer() { return null; },
    async readEvent() { return null; },
    async listEvents() { return []; },
  };
  const runtime = AgentRuntimeFactory.create("pi", {
    provider: {
      providerId: key.providerId,
      hostKey: key.hostKey,
      model: "test-model",
      maxOutputTokens: 2048,
      marginPct: 0,
      marginAbs: 0,
      guardTokens: 0,
      countTimeoutMs: 1000,
      attemptTimeoutMs: 5000,
      requiresApiKey: false,
      async countInputTokens() {
        countCalls += 1;
        return { ok: false, error_kind: "http_5xx", http_status: 200 };
      },
      async stream() {
        streamCalls += 1;
        return { ok: false, error_kind: "unknown_outcome" };
      },
    },
    goalView,
    breakers,
    clock,
    secrets: { get: () => undefined, allValues: () => [] },
    logger,
    max_steps: 1,
  });
  await runtime.start();
  let result;
  try {
    const request: TurnRequest = {
      goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV", turn_id: "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV", phase: "dispatch",
      attempt: 1, awaiting_seq: 1, allowed_tools: ["stop"],
      context: { prompt_version: "p1", system: "SYS", user: "u" }, budget_remaining_tokens: 100000, deadline_ms: 30_000,
    };
    result = await runtime.runtime.runTurn({ ...request, signal: new AbortController().signal, onEvent: async () => {} });
  } finally {
    await runtime.dispose();
  }
  expect(countCalls).toBe(3);
  expect(streamCalls).toBe(0);
  expect(result.kind).toBe("failed");
  if (result.kind === "failed") expect(result.detail).toBe("retries_exhausted");
  expect(breakers.getState(key)).toBe("closed");
});
