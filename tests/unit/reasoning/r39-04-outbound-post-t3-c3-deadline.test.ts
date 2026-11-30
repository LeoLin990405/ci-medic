import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  LLMProviderFactory,
  type BuiltContext,
  type GoalView,
  type Logger,
  type MonotonicClock,
  type SecretProvider,
  type TurnRequest,
} from "../../../src/reasoning/index.js";
import {
  countReply,
  isCountPath,
  providerReply,
  startRecordingServer,
  type RecordingServer,
} from "./raw-recording-server.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const KEY = ["sk", "ant", "r39", "out", "04"].join("-");
const openServers: RecordingServer[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (openServers.length > 0) await openServers.pop()!.close();
});

function makeLogger(): Logger {
  const logger: Logger = { debug() {}, info() {}, warn() {}, error() {}, child() { return logger; }, flush: async () => {} };
  return logger;
}
function makeGoalView(): GoalView {
  return {
    async getGoal() {
      return { goal_id: GOAL_A, tenant_id: "default", fixture: "fix-math", scenario: "s1", origin: "fixture", state: "dispatch", objective: "o", allowed_scope: ["src/**"], evidence: [], budget: { max_tokens: 100000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 600 }, spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 } };
    },
    async listTasks() { return []; },
    async getTaskResult() { return null; },
    async readPointer() { return null; },
    async readEvent() { return null; },
    async listEvents() { return []; },
  };
}
function makeTurnReq(suffix: string, deadlineMs: number): TurnRequest {
  const context: BuiltContext = { prompt_version: "p1", system: "SYS", user: "u" };
  return { goal_id: GOAL_A, turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${suffix}`, phase: "dispatch", attempt: 1, awaiting_seq: 1, allowed_tools: ["stop"], context, budget_remaining_tokens: 100000, deadline_ms: deadlineMs };
}
function busyWaitMs(ms: number): void {
  const shared = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(shared, 0, 0, ms);
}
function stopResponder(req: Parameters<Parameters<typeof startRecordingServer>[0]>[0]) {
  return isCountPath(req.path)
    ? countReply(10)
    : providerReply(req, { tool: { name: "stop", input: { reason_code: "bad_input", summary: "ok" } }, usage: { input: 10, output: 5 } });
}
function breakerKeyFor(server: RecordingServer): { providerId: string; hostKey: string } {
  return { providerId: "anthropic", hostKey: new URL(server.url).host };
}
function tripToHalfOpen(breakers: BreakerRegistry, key: { providerId: string; hostKey: string }, nowMs: number): void {
  for (let i = 0; i < 5; i += 1) {
    const slot = breakers.tryClaimSendSlot(key, nowMs);
    expect(slot.ok).toBe(true);
    if (slot.ok) breakers.recordFailure(key, slot, "http_5xx", nowMs);
  }
  expect(breakers.getState(key)).toBe("open");
}

// t3 lands INSIDE budget (<= latestSendAtMs) via a one-shot injected jump during c2; the final
// credential confirmation c3 then busy-waits past the deadline. The legacy t1-anchored envelope stays
// under budget (t1 << t3), so only the paired t3 + (monoAfterC3 - monoAtT3) projection catches it.
function makeFaultClockAndSecrets(jump: number, armGets: number, waitMs: number) {
  let samples = 0;
  let armed = false;
  let consumed = false;
  let slowC3 = false;
  let waited = false;
  let gets = 0;
  const clock: MonotonicClock = {
    now: () => {
      samples += 1;
      if (armed && !consumed) { consumed = true; slowC3 = true; return 40_000 + samples * 10 + jump; }
      return 40_000 + samples * 10;
    },
  };
  const secrets: SecretProvider = {
    get: (k) => {
      gets += 1;
      if (gets >= armGets) armed = true;
      if (slowC3 && !waited) { waited = true; busyWaitMs(waitMs); }
      return k === "ANTHROPIC_API_KEY" ? KEY : undefined;
    },
    allValues: () => [KEY],
  };
  return { clock, secrets, consumed: () => consumed, waited: () => waited, samples: () => samples, gets: () => gets };
}

describe("R39-04 (A1 #1 + A2 #4): outbound paired post-t3 projection charges c3 wall time (count + complete)", () => {
  it("(a) count: t3 in budget, c3 burns past deadline -> 0 bytes, 0 usage, probe released", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const server = await startRecordingServer(stopResponder);
    openServers.push(server);
    const key = breakerKeyFor(server);
    const breakers = new BreakerRegistry(undefined, 30_000);
    tripToHalfOpen(breakers, key, 1_000);
    const { clock, secrets, consumed, waited, samples, gets } = makeFaultClockAndSecrets(1050, 8, 1080);
    const prov = LLMProviderFactory.create("anthropic", { model: "claude-test", base_url: server.url, count_timeout_ms: 5000, attempt_timeout_ms: 30000 });
    await prov.start();
    const rt = AgentRuntimeFactory.create("pi", { provider: prov.provider, goalView: makeGoalView(), breakers, clock, secrets, logger: makeLogger(), max_steps: 1 });
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("394A", 2400), signal: new AbortController().signal, onEvent: async () => {} });
      expect(consumed(), `gets=${gets()} samples=${samples()} jump consumed at t3`).toBe(true);
      expect(waited(), `gets=${gets()} c3 busy-wait ran`).toBe(true);
      expect(server.counts.count, `samples=${samples()} kind=${res.kind} 0 count requests`).toBe(0);
      expect(server.rawSocketBytes(), "0 raw socket bytes").toBe(0);
      expect(res.usage.input_tokens + res.usage.output_tokens, "0 usage charged").toBe(0);
      const res2 = await rt.runtime.runTurn({ ...makeTurnReq("394B", 15_000), signal: new AbortController().signal, onEvent: async () => {} });
      expect(res2.kind, `follow-up delivers after probe release: ${JSON.stringify(res2)} state=${breakers.getState(key)}`).toBe("decision");
      expect(server.counts.count, "follow-up count reached server").toBe(1);
      expect(breakers.getState(key), "probe succeeded -> closed").toBe("closed");
    } finally {
      await rt.dispose();
      await prov.dispose();
    }
  });

  it("(b) complete: count delivers, stream t3 in budget, c3 burns past deadline -> 0 stream bytes, 0 usage, probe released", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const server = await startRecordingServer(stopResponder);
    openServers.push(server);
    const key = breakerKeyFor(server);
    const breakers = new BreakerRegistry(undefined, 30_000);
    tripToHalfOpen(breakers, key, 1_000);
    let samples = 0;
    let armed = false;
    let consumed = false;
    let slowC3 = false;
    let waited = false;
    let gets = 0;
    let bytesAtC3 = -1;
    let t3val = -1;
    const clock: MonotonicClock = {
      now: () => {
        samples += 1;
        if (armed && !consumed) { consumed = true; slowC3 = true; t3val = 40_000 + samples * 10 + 2420; return t3val; }
        return 40_000 + samples * 10;
      },
    };
    const secrets: SecretProvider = {
      get: (k) => {
        gets += 1;
        if (gets >= 16) armed = true;
        if (slowC3 && !waited) { waited = true; busyWaitMs(1150); bytesAtC3 = server.rawSocketBytes(); }
        return k === "ANTHROPIC_API_KEY" ? KEY : undefined;
      },
      allValues: () => [KEY],
    };
    const prov = LLMProviderFactory.create("anthropic", { model: "claude-test", base_url: server.url, count_timeout_ms: 5000, attempt_timeout_ms: 30000 });
    await prov.start();
    const rt = AgentRuntimeFactory.create("pi", { provider: prov.provider, goalView: makeGoalView(), breakers, clock, secrets, logger: makeLogger(), max_steps: 1 });
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("394C", 4000), signal: new AbortController().signal, onEvent: async () => {} });
      expect(consumed, `gets=${gets} samples=${samples} jump consumed at stream t3`).toBe(true);
      expect(waited, `gets=${gets} stream c3 busy-wait ran`).toBe(true);
      expect(server.counts.count, "count delivered").toBe(1);
      expect(server.counts.completion, `samples=${samples} 0 stream requests`).toBe(0);
      expect(server.rawSocketBytes(), "no stream bytes after c3").toBe(bytesAtC3);
      expect(res.usage.input_tokens + res.usage.output_tokens, "0 usage charged").toBe(0);
      const res2 = await rt.runtime.runTurn({ ...makeTurnReq("394D", 15_000), signal: new AbortController().signal, onEvent: async () => {} });
      expect(res2.kind, `follow-up delivers after probe release: ${JSON.stringify(res2)} state=${breakers.getState(key)}`).toBe("decision");
      expect(breakers.getState(key), "probe succeeded -> closed").toBe("closed");
    } finally {
      await rt.dispose();
      await prov.dispose();
    }
  });
});
