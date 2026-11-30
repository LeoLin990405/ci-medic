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
  type Telemetry,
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
const KEY = ["sk", "ant", "r36", "commit", "01"].join("-");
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
function makeTurnReq(suffix: string, deadlineMs = 15_000): TurnRequest {
  const context: BuiltContext = { prompt_version: "p1", system: "SYS", user: "u" };
  return { goal_id: GOAL_A, turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${suffix}`, phase: "dispatch", attempt: 1, awaiting_seq: 1, allowed_tools: ["stop"], context, budget_remaining_tokens: 100000, deadline_ms: deadlineMs };
}
function spanCollector(): { telemetry: Telemetry; attrs: Record<string, unknown> } {
  const attrs: Record<string, unknown> = {};
  const telemetry: Telemetry = {
    startSpan(name) {
      return { setAttr(k, v) { if (name === "reasoning.turn") attrs[k] = v; }, recordError() {}, end() {} };
    },
    counter() { return { inc() {} }; },
    histogram() { return { observe() {} }; },
    flush: async () => {},
  };
  return { telemetry, attrs };
}

// Synchronous busy-wait that blocks the event loop so the deadline timer CANNOT fire during the read.
function busyWaitMs(ms: number): void {
  const shared = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(shared, 0, 0, ms);
}

// Injected clock with a ONE-SHOT crossing at `crossAtSample` (every other sample stays near `base`).
// The one-shot design means the pre-flush rollback samples a near-base `now`, so the released probe's
// openedAt sits near `base - cooldown` and the follow-up valid turn re-probes at the SAME mock
// timestamp (no +1e9 ms jump). `busyWaitAtSample` blocks the loop inside that clock sample so the
// trusted monotonic elapsed budget (not the injected value) must catch the crossing.
function commitClock(crossAtSample: number, base: number, busyWaitAtSample?: number, stepMs = 10): {
  clock: MonotonicClock;
  samples: () => number;
  maxNow: () => number;
  armed: () => boolean;
  disable: () => void;
} {
  let samples = 0;
  let enabled = true;
  let maxNow = 0;
  const clock: MonotonicClock = {
    now: () => {
      samples += 1;
      if (busyWaitAtSample === samples) busyWaitMs(1300);
      const value = enabled && samples === crossAtSample ? 1_000_000_000 : base + samples * stepMs;
      if (value > maxNow) maxNow = value;
      return value;
    },
  };
  return { clock, samples: () => samples, maxNow: () => maxNow, armed: () => enabled, disable: () => { enabled = false; maxNow = 0; } };
}

// Credential stays 100% valid unless `revokeAtSample` is reached WHILE armed (isolated revocation,
// clock stays well before the deadline). `disable()` clears `armed` so the follow-up turn is valid.
function validOrRevokingSecrets(revokeAtSample: number | null, samples: () => number, armed: () => boolean): SecretProvider {
  const revoked = () => armed() && revokeAtSample !== null && samples() >= revokeAtSample;
  return {
    get: (k) => (k === "ANTHROPIC_API_KEY" && !revoked() ? KEY : undefined),
    allValues: () => (revoked() ? [] : [KEY]),
  };
}

function breakerKeyFor(server: RecordingServer): { providerId: string; hostKey: string } {
  return { providerId: "anthropic", hostKey: new URL(server.url).host };
}

// Trip ONE shared registry open with 5 genuine http_5xx failures, then leave it past cooldown so the
// next attempt claims the single half-open probe slot.
function tripToHalfOpen(breakers: BreakerRegistry, key: { providerId: string; hostKey: string }, nowMs: number): void {
  for (let i = 0; i < 5; i += 1) {
    const slot = breakers.tryClaimSendSlot(key, nowMs);
    expect(slot.ok).toBe(true);
    if (slot.ok) breakers.recordFailure(key, slot, "http_5xx", nowMs);
  }
  expect(breakers.getState(key)).toBe("open");
}

async function makeAnthropicRuntime(
  server: RecordingServer,
  secrets: SecretProvider,
  clock: MonotonicClock,
  breakers: BreakerRegistry,
  telemetry: Telemetry,
) {
  const provHandle = LLMProviderFactory.create("anthropic", { model: "claude-test", base_url: server.url, count_timeout_ms: 5000, attempt_timeout_ms: 30000 });
  await provHandle.start();
  const rt = AgentRuntimeFactory.create("pi", { provider: provHandle.provider, goalView: makeGoalView(), breakers, clock, secrets, logger: makeLogger(), telemetry, max_steps: 1 });
  await rt.start();
  return { rt, provHandle };
}

function stopResponder(req: Parameters<Parameters<typeof startRecordingServer>[0]>[0]) {
  return isCountPath(req.path)
    ? countReply(10)
    : providerReply(req, { tool: { name: "stop", input: { reason_code: "bad_input", summary: "ok" } }, usage: { input: 10, output: 5 } });
}

describe("R36-01 (A1 #1 + A2 #3 + A1 Imp #1/#4 + A2 Imp #1/#2): outbound final commit monotonic + injected-clock gap", () => {

  it("(a1) count: injected clock crosses the deadline INSIDE the final commit (credential 100% valid) -> 0 requests, 0 raw bytes, 0 usage, probe reusable at the same timestamp", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const server = await startRecordingServer(stopResponder);
    openServers.push(server);
    const key = breakerKeyFor(server);
    const breakers = new BreakerRegistry(undefined, 30_000);
    tripToHalfOpen(breakers, key, 1_000);
    // t1 is sample 29; the GREEN t2 sample (immediately after cred1) is sample 30. The one-shot
    // crossing lands on t2, AFTER the last credential confirmation, with zero clock reads after it.
    const { clock, samples, maxNow, armed, disable } = commitClock(30, 40_000);
    const secrets = validOrRevokingSecrets(null, samples, armed);
    const { telemetry, attrs } = spanCollector();
    const { rt, provHandle } = await makeAnthropicRuntime(server, secrets, clock, breakers, telemetry);
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("361A"), signal: new AbortController().signal, onEvent: async () => {} });
      expect(server.counts.count, `samples=${samples()} kind=${res.kind} detail=${res.kind === "failed" ? res.detail : ""}`).toBe(0);
      expect(server.rawSocketBytes(), "0 raw socket bytes written").toBe(0);
      expect(res.usage.input_tokens + res.usage.output_tokens, "0 usage charged").toBe(0);
      expect(attrs["request_attempts"], "0 transmitted attempts").toBe(0);

      // Follow-up valid turn on the SAME registry at the SAME mock timestamp (no +1e9 jump).
      disable();
      const res2 = await rt.runtime.runTurn({ ...makeTurnReq("361B"), signal: new AbortController().signal, onEvent: async () => {} });
      expect(res2.kind, "follow-up turn delivers after the boundary abort").toBe("decision");
      expect(maxNow(), "follow-up clock never jumped to the crossing value").toBeLessThan(1_000_000);
      expect(server.counts.count, "follow-up count reached the server").toBe(1);
      expect(server.counts.completion, "follow-up completion reached the server").toBe(1);
      expect(breakers.getState(key), "probe succeeded -> breaker closed").toBe("closed");
    } finally {
      await rt.dispose();
      await provHandle.dispose();
    }
  });

  it("(a1) stream: injected clock crosses the deadline INSIDE the final completion commit (credential 100% valid) -> 0 completion bytes, 0 usage, probe reusable at the same timestamp", async () => {
    vi.stubEnv("NODE_ENV", "test");
    let countBytes = -1;
    const server = await startRecordingServer((req) => {
      if (isCountPath(req.path)) {
        const plan = countReply(10);
        countBytes = server.rawSocketBytes();
        return plan;
      }
      return providerReply(req, { tool: { name: "stop", input: { reason_code: "bad_input", summary: "ok" } }, usage: { input: 10, output: 5 } });
    });
    openServers.push(server);
    const key = breakerKeyFor(server);
    const breakers = new BreakerRegistry(undefined, 30_000);
    tripToHalfOpen(breakers, key, 1_000);
    // The count commit consumes one extra GREEN t2 sample, shifting the completion t1 to 51 and t2 to
    // 52. The one-shot crossing lands on the completion t2 (after cred1), credential valid throughout.
    const { clock, samples, maxNow, armed, disable } = commitClock(52, 40_000);
    const secrets = validOrRevokingSecrets(null, samples, armed);
    const { telemetry, attrs } = spanCollector();
    const { rt, provHandle } = await makeAnthropicRuntime(server, secrets, clock, breakers, telemetry);
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("361C"), signal: new AbortController().signal, onEvent: async () => {} });
      expect(server.counts.count, "count request still reached the server").toBe(1);
      expect(server.counts.completion, `samples=${samples()} kind=${res.kind} detail=${res.kind === "failed" ? res.detail : ""}`).toBe(0);
      expect(server.requests.length, "only the count request was recorded").toBe(1);
      expect(server.rawSocketBytes(), "no completion bytes beyond the count request").toBe(countBytes);
      expect(res.usage.input_tokens + res.usage.output_tokens, "0 usage charged (pre-charge rolled back)").toBe(0);
      expect(attrs["request_attempts"], "0 transmitted attempts").toBe(0);

      disable();
      const res2 = await rt.runtime.runTurn({ ...makeTurnReq("361D"), signal: new AbortController().signal, onEvent: async () => {} });
      expect(res2.kind, `follow-up turn delivers after probe release: ${JSON.stringify(res2)} state=${breakers.getState(key)} samples=${samples()}`).toBe("decision");
      expect(maxNow(), "follow-up clock never jumped to the crossing value").toBeLessThan(1_000_000);
      expect(server.counts.completion, "follow-up completion reached the server").toBe(1);
      expect(breakers.getState(key), "probe succeeded -> breaker closed").toBe("closed");
    } finally {
      await rt.dispose();
      await provHandle.dispose();
    }
  });

  it("(a2) count: a busy-wait INSIDE the t1 deadline sample crosses the monotonic budget (timer blocked, credential valid) -> 0 requests, 0 raw bytes, 0 usage, probe reusable", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const server = await startRecordingServer(stopResponder);
    openServers.push(server);
    const key = breakerKeyFor(server);
    const breakers = new BreakerRegistry(undefined, 30_000);
    tripToHalfOpen(breakers, key, 1_000);
    // The t1 sample (29) busy-waits 1300ms while the deadline timer cannot run. The clock advances
    // +200ms/sample so the mono budget at t1 (~1100ms) is crossed by the busy-wait while the real
    // 6700ms timer stays far out of the synchronous flush frame. The trusted monotonic anchor
    // captured BEFORE t1 must charge the busy-wait elapsed time against the budget.
    const { clock, samples, armed, disable } = commitClock(Number.POSITIVE_INFINITY, 40_000, 29, 200);
    const secrets = validOrRevokingSecrets(null, samples, armed);
    const { telemetry, attrs } = spanCollector();
    const { rt, provHandle } = await makeAnthropicRuntime(server, secrets, clock, breakers, telemetry);
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("361E", 6700), signal: new AbortController().signal, onEvent: async () => {} });
      expect(server.counts.count, `samples=${samples()} kind=${res.kind}`).toBe(0);
      expect(server.rawSocketBytes(), "0 raw socket bytes written").toBe(0);
      expect(res.usage.input_tokens + res.usage.output_tokens, "0 usage charged").toBe(0);
      expect(attrs["request_attempts"], "0 transmitted attempts").toBe(0);

      disable();
      const res2 = await rt.runtime.runTurn({ ...makeTurnReq("361F", 60_000), signal: new AbortController().signal, onEvent: async () => {} });
      expect(res2.kind, "follow-up turn delivers after the monotonic boundary abort").toBe("decision");
      expect(server.counts.count, "follow-up count reached the server").toBe(1);
      expect(breakers.getState(key), "probe succeeded -> breaker closed").toBe("closed");
    } finally {
      await rt.dispose();
      await provHandle.dispose();
    }
  });

  it("(a2) stream: a busy-wait INSIDE the completion t1 deadline sample crosses the monotonic budget (timer blocked, credential valid) -> 0 completion bytes, 0 usage, probe reusable", async () => {
    vi.stubEnv("NODE_ENV", "test");
    let countBytes = -1;
    const server = await startRecordingServer((req) => {
      if (isCountPath(req.path)) {
        const plan = countReply(10);
        countBytes = server.rawSocketBytes();
        return plan;
      }
      return providerReply(req, { tool: { name: "stop", input: { reason_code: "bad_input", summary: "ok" } }, usage: { input: 10, output: 5 } });
    });
    openServers.push(server);
    const key = breakerKeyFor(server);
    const breakers = new BreakerRegistry(undefined, 30_000);
    tripToHalfOpen(breakers, key, 1_000);
    // GREEN completion t1 is sample 51 (count commit added one t2 sample). Busy-wait there; +200ms/sample
    // keeps the mono budget (~1100ms) below the 1300ms busy-wait while the real 11100ms timer stays idle.
    const { clock, samples, armed, disable } = commitClock(Number.POSITIVE_INFINITY, 40_000, 51, 200);
    const secrets = validOrRevokingSecrets(null, samples, armed);
    const { telemetry, attrs } = spanCollector();
    const { rt, provHandle } = await makeAnthropicRuntime(server, secrets, clock, breakers, telemetry);
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("361G", 11_100), signal: new AbortController().signal, onEvent: async () => {} });
      expect(server.counts.count, "count request still reached the server").toBe(1);
      expect(server.counts.completion, `samples=${samples()} kind=${res.kind}`).toBe(0);
      expect(server.rawSocketBytes(), "no completion bytes beyond the count request").toBe(countBytes);
      expect(res.usage.input_tokens + res.usage.output_tokens, "0 usage charged").toBe(0);
      expect(attrs["request_attempts"], "0 transmitted attempts").toBe(0);

      disable();
      const res2 = await rt.runtime.runTurn({ ...makeTurnReq("361H", 60_000), signal: new AbortController().signal, onEvent: async () => {} });
      expect(res2.kind, "follow-up turn delivers after the monotonic boundary abort").toBe("decision");
      expect(server.counts.completion, "follow-up completion reached the server").toBe(1);
      expect(breakers.getState(key), "probe succeeded -> breaker closed").toBe("closed");
    } finally {
      await rt.dispose();
      await provHandle.dispose();
    }
  });

  it("(b) count: isolated credential revocation well before the deadline -> 0 requests, 0 raw bytes, 0 usage, probe available at the same timestamp", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const server = await startRecordingServer(stopResponder);
    openServers.push(server);
    const key = breakerKeyFor(server);
    const breakers = new BreakerRegistry(undefined, 30_000);
    tripToHalfOpen(breakers, key, 1_000);
    // Clock stays near base (well before the 15s deadline); the final credential check revokes.
    const { clock, samples, maxNow, armed, disable } = commitClock(Number.POSITIVE_INFINITY, 40_000);
    const secrets = validOrRevokingSecrets(29, samples, armed);
    const { telemetry, attrs } = spanCollector();
    const { rt, provHandle } = await makeAnthropicRuntime(server, secrets, clock, breakers, telemetry);
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("361I"), signal: new AbortController().signal, onEvent: async () => {} });
      expect(server.counts.count, `samples=${samples()} kind=${res.kind}`).toBe(0);
      expect(server.rawSocketBytes(), "0 raw socket bytes written").toBe(0);
      expect(res.usage.input_tokens + res.usage.output_tokens, "0 usage charged").toBe(0);
      expect(attrs["request_attempts"], "0 transmitted attempts").toBe(0);

      disable();
      const res2 = await rt.runtime.runTurn({ ...makeTurnReq("361J"), signal: new AbortController().signal, onEvent: async () => {} });
      expect(res2.kind, "follow-up valid turn delivers").toBe("decision");
      expect(maxNow(), "clock never jumped").toBeLessThan(1_000_000);
      expect(server.counts.count, "follow-up count reached the server").toBe(1);
      expect(breakers.getState(key), "probe succeeded -> breaker closed").toBe("closed");
    } finally {
      await rt.dispose();
      await provHandle.dispose();
    }
  });

  it("(b) stream: isolated credential revocation well before the deadline -> 0 completion bytes, 0 usage, probe available at the same timestamp", async () => {
    vi.stubEnv("NODE_ENV", "test");
    let countBytes = -1;
    const server = await startRecordingServer((req) => {
      if (isCountPath(req.path)) {
        const plan = countReply(10);
        countBytes = server.rawSocketBytes();
        return plan;
      }
      return providerReply(req, { tool: { name: "stop", input: { reason_code: "bad_input", summary: "ok" } }, usage: { input: 10, output: 5 } });
    });
    openServers.push(server);
    const key = breakerKeyFor(server);
    const breakers = new BreakerRegistry(undefined, 30_000);
    tripToHalfOpen(breakers, key, 1_000);
    const { clock, samples, maxNow, armed, disable } = commitClock(Number.POSITIVE_INFINITY, 40_000);
    const secrets = validOrRevokingSecrets(50, samples, armed);
    const { telemetry, attrs } = spanCollector();
    const { rt, provHandle } = await makeAnthropicRuntime(server, secrets, clock, breakers, telemetry);
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("361K"), signal: new AbortController().signal, onEvent: async () => {} });
      expect(server.counts.completion, `samples=${samples()} kind=${res.kind}`).toBe(0);
      expect(server.rawSocketBytes(), "no completion bytes beyond the count request").toBe(countBytes);
      expect(res.usage.input_tokens + res.usage.output_tokens, "0 usage charged").toBe(0);
      expect(attrs["request_attempts"], "0 transmitted attempts").toBe(0);

      disable();
      const res2 = await rt.runtime.runTurn({ ...makeTurnReq("361L"), signal: new AbortController().signal, onEvent: async () => {} });
      expect(res2.kind, "follow-up valid turn delivers").toBe("decision");
      expect(maxNow(), "clock never jumped").toBeLessThan(1_000_000);
      expect(server.counts.completion, "follow-up completion reached the server").toBe(1);
      expect(breakers.getState(key), "probe succeeded -> breaker closed").toBe("closed");
    } finally {
      await rt.dispose();
      await provHandle.dispose();
    }
  });
});
