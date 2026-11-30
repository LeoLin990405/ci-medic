import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  LLMProviderFactory,
  type BuiltContext,
  type GoalView,
  type LLMProvider,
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
const KEY = ["sk", "ant", "r37", "commit", "03"].join("-");
const openServers: RecordingServer[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (openServers.length > 0) {
    const s = openServers.pop()!;
    await s.close();
  }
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
function makeTurnReq(suffix: string, tools: TurnRequest["allowed_tools"], deadlineMs: number, phase: TurnRequest["phase"] = "dispatch"): TurnRequest {
  const context: BuiltContext = { prompt_version: "p1", system: "SYS", user: "u" };
  return { goal_id: GOAL_A, turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${suffix}`, phase, attempt: 1, awaiting_seq: 1, allowed_tools: tools, context, budget_remaining_tokens: 100000, deadline_ms: deadlineMs };
}
function stopProvider(): LLMProvider {
  return {
    providerId: "anthropic",
    hostKey: "r37-03-deadline.local",
    model: "claude-test",
    maxOutputTokens: 2048,
    marginPct: 10,
    marginAbs: 512,
    guardTokens: 2048,
    countTimeoutMs: 5000,
    attemptTimeoutMs: 30000,
    requiresApiKey: false,
    countInputTokens: async () => ({ ok: true, input_tokens: 10 }),
    stream: async () => ({
      ok: true,
      text: "",
      tool_calls: [{ id: "s1", name: "stop", raw_arguments: { reason_code: "bad_input", summary: "ok" } }],
      usage: { input_tokens: 10, output_tokens: 5 },
      usage_present: true,
      stop_reason: "tool_use",
    }),
  };
}
function busyWaitMs(ms: number): void {
  const shared = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(shared, 0, 0, ms);
}
function makePiRuntime(provider: LLMProvider, secrets: SecretProvider, clock: MonotonicClock) {
  return AgentRuntimeFactory.create("pi", { provider, goalView: makeGoalView(), breakers: new BreakerRegistry(clock), clock, secrets, logger: makeLogger(), max_steps: 1 });
}
function makeScriptedRuntime(secrets: SecretProvider, clock: MonotonicClock) {
  return AgentRuntimeFactory.create("scripted", {
    script: { script_version: 1, phases: { classify: [{ steps: [{ tool_calls: [{ name: "classify", arguments: { size: "small", reason: "ok" } }] }] }] } },
    turnIndex: { async targetOf() { return { origin: "fixture", fixture: "fix-math", scenario: "s1" }; }, async countTurnsStartedBefore() { return 0; } },
    goalView: makeGoalView(), breakers: new BreakerRegistry(clock), secrets, logger: makeLogger(), clock,
  });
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

describe("R37-03 (A1 #3 + A2 #2 + A1 Imp #2): post-secret monotonic deadline + non-double-counted outbound commit clock", () => {
  it("(a) pi: a blocking final allValues() read crossing the deadline (timer blocked) -> aborted(turn_timeout), 0 Decision, exact usage", async () => {
    // Slow-step injected clock (1ms/sample) keeps the injected deadline far ahead of the sample count
    // so the 1000ms first-attempt minimum passes; the trusted monotonic guard must catch the busy-wait.
    const slowClock = (): MonotonicClock => { let s = 0; return { now: () => { s += 1; return 40_000 + s; } }; };
    const baselineRt = makePiRuntime(stopProvider(), { get: () => undefined, allValues: () => [] }, slowClock());
    await baselineRt.start();
    const baseline = await baselineRt.runtime.runTurn({ ...makeTurnReq("373B", ["stop"], 15_000), signal: new AbortController().signal, onEvent: async () => {} });
    await baselineRt.dispose();
    expect(baseline.kind).toBe("decision");
    const expectedUsage = baseline.usage;

    let reads = 0;
    // Read 26 is the decision delivery's final commit allValues() read; the 1500ms busy-wait there
    // blocks the 1200ms deadline timer while the trusted monotonic elapsed crosses the budget.
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => { reads += 1; if (reads === 26) busyWaitMs(1500); return []; },
    };
    const rt = makePiRuntime(stopProvider(), secrets, slowClock());
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("373A", ["stop"], 1200), signal: new AbortController().signal, onEvent: async () => {} });
      expect(reads).toBeGreaterThanOrEqual(26);
      expect(res.kind, `reads=${reads} kind=${res.kind}`).toBe("aborted");
      if (res.kind === "aborted") {
        expect(res.abort_reason).toBe("turn_timeout");
        expect(res.usage, "exact settled usage preserved").toEqual(expectedUsage);
      }
    } finally {
      await rt.dispose();
    }
  });

  it("(b) scripted: a blocking final allValues() read crossing the deadline (timer blocked) -> aborted(turn_timeout), 0 Decision", async () => {
    vi.stubEnv("NODE_ENV", "test");
    let s = 0;
    const clock: MonotonicClock = { now: () => { s += 1; return 40_000 + s; } };
    let reads = 0;
    // R38-01: outer public-boundary sync commit + deferred outer await adds reads.
    // R39-01: emitEvent final secret commit adds one read per inner event.
    // R39-03: consuming the probe removes the inner decision commit re-read (calibrated to 34).
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => { reads += 1; if (reads === 34) busyWaitMs(1500); return []; },
    };
    const rt = makeScriptedRuntime(secrets, clock);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("373C", ["classify", "stop"], 1200, "classify"), signal: new AbortController().signal, onEvent: async () => {} });
      expect(reads).toBeGreaterThanOrEqual(33);
      expect(res.kind, `reads=${reads} kind=${res.kind}`).toBe("aborted");
      if (res.kind === "aborted") {
        expect(res.abort_reason).toBe("turn_timeout");
      }
    } finally {
      await rt.dispose();
    }
  });

  it("(c) outbound count: a near-deadline in-budget request is NOT falsely rejected by t2-t1 double-counting", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const server = await startRecordingServer(stopResponder);
    openServers.push(server);
    const key = breakerKeyFor(server);
    const breakers = new BreakerRegistry(undefined, 30_000);
    tripToHalfOpen(breakers, key, 1_000);
    // Monotonic injected clock with a +1050ms jump starting at sample 30 (the count t2). The jump
    // persists (monotonic). t2-t1 ~= 1060ms, so the OLD t2 + max(t2-t1, elapsed) projection double-counts
    // the jump and falsely rejects; the corrected envelope projects the actual last sample (t3 ~= t2+10)
    // which stays under budget -> the count delivers. The double-count is the sole cause of the OLD
    // rejection. R41-03: the jump is calibrated so t3 (41360) sits comfortably BELOW latestSendAtMs
    // (41410), because the reserve gate now uses the exact un-rounded projection (t3 + real sub-ms c3
    // elapsed > latestSendAtMs rejects). Landing t3 exactly on latestSendAtMs would rightly reject once
    // c3 burns any real time, so the in-budget double-count regression keeps a 50ms reserve margin.
    let samples = 0;
    const clock: MonotonicClock = {
      now: () => { samples += 1; return 40_000 + samples * 10 + (samples >= 30 ? 1050 : 0); },
    };
    const secrets: SecretProvider = { get: (k) => (k === "ANTHROPIC_API_KEY" ? KEY : undefined), allValues: () => [KEY] };
    const provHandle = LLMProviderFactory.create("anthropic", { model: "claude-test", base_url: server.url, count_timeout_ms: 5000, attempt_timeout_ms: 30000 });
    await provHandle.start();
    const rt = AgentRuntimeFactory.create("pi", { provider: provHandle.provider, goalView: makeGoalView(), breakers, clock, secrets, logger: makeLogger(), max_steps: 1 });
    await rt.start();
    try {
      await rt.runtime.runTurn({ ...makeTurnReq("373D", ["stop"], 2400), signal: new AbortController().signal, onEvent: async () => {} });
      // The count request itself must NOT be falsely rejected by the t2-t1 double-count: the corrected
      // envelope projects the actual last sample (under budget) so the count reaches the server.
      expect(server.counts.count, `samples=${samples} count must deliver (no double-count false reject)`).toBe(1);
      expect(server.rawSocketBytes(), "count bytes written").toBeGreaterThan(0);
    } finally {
      await rt.dispose();
      await provHandle.dispose();
    }
  });

  it("(d) outbound count: an injected clock advance across c2 past the deadline (credential valid) rolls back the pre-charge + half-open probe, 0 raw bytes", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const server = await startRecordingServer(stopResponder);
    openServers.push(server);
    const key = breakerKeyFor(server);
    const breakers = new BreakerRegistry(undefined, 30_000);
    tripToHalfOpen(breakers, key, 1_000);
    // ONE-SHOT crossing: the count credential confirmation c2 reads secrets; get #8 arms the crossing
    // DURING c2 (after the count t2 sample). The post-c2 t3 clock sample consumes the crossing to 1e9
    // and must reject before req.end (0 bytes); the rollback then samples near-base so the half-open
    // probe stays re-acquirable at the same mock timestamp. Without a post-c2 sample the OLD bracket
    // projects only t2 + real elapsed and fires req.end (the count bytes leave the process).
    let samples = 0;
    let armed = false;
    let consumed = false;
    let gets = 0;
    const clock: MonotonicClock = {
      now: () => {
        samples += 1;
        if (armed && !consumed) { consumed = true; return 1_000_000_000; }
        return 40_000 + samples * 10;
      },
    };
    const secrets: SecretProvider = {
      get: (k) => { gets += 1; if (gets >= 8) armed = true; return k === "ANTHROPIC_API_KEY" ? KEY : undefined; },
      allValues: () => [KEY],
    };
    const provHandle = LLMProviderFactory.create("anthropic", { model: "claude-test", base_url: server.url, count_timeout_ms: 5000, attempt_timeout_ms: 30000 });
    await provHandle.start();
    const rt = AgentRuntimeFactory.create("pi", { provider: provHandle.provider, goalView: makeGoalView(), breakers, clock, secrets, logger: makeLogger(), max_steps: 1 });
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("373E", ["stop"], 15_000), signal: new AbortController().signal, onEvent: async () => {} });
      expect(consumed, `gets=${gets} samples=${samples} the clock advanced during c2`).toBe(true);
      expect(server.counts.count, `samples=${samples} kind=${res.kind} 0 count requests (pre-send rollback)`).toBe(0);
      expect(server.rawSocketBytes(), "0 raw socket bytes written").toBe(0);
      expect(res.usage.input_tokens + res.usage.output_tokens, "0 usage charged").toBe(0);

      // Follow-up valid turn on the SAME registry at the SAME mock timestamp: the released probe is
      // immediately re-acquirable and succeeds (proving the probe was rolled back, not consumed).
      const res2 = await rt.runtime.runTurn({ ...makeTurnReq("373F", ["stop"], 15_000), signal: new AbortController().signal, onEvent: async () => {} });
      expect(res2.kind, `follow-up turn delivers after probe release: ${JSON.stringify(res2)} state=${breakers.getState(key)}`).toBe("decision");
      expect(server.counts.count, "follow-up count reached the server").toBe(1);
      expect(breakers.getState(key), "probe succeeded -> breaker closed").toBe("closed");
    } finally {
      await rt.dispose();
      await provHandle.dispose();
    }
  });
});
