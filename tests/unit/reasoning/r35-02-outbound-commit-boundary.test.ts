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
const KEY = ["sk", "ant", "r35", "commit", "01"].join("-");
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
function makeTurnReq(suffix: string): TurnRequest {
  const context: BuiltContext = { prompt_version: "p1", system: "SYS", user: "u" };
  return { goal_id: GOAL_A, turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${suffix}`, phase: "dispatch", attempt: 1, awaiting_seq: 1, allowed_tools: ["stop"], context, budget_remaining_tokens: 100000, deadline_ms: 15_000 };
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

// Injected clock that crosses the monotonic deadline at sample #crossAtSample (every later sample returns
// a far-future value) and revokes the credential at the same point. `base` keeps the breaker past its
// open cooldown so the turn claims the unique half-open probe. `disable` clears the crossing for the
// follow-up valid turn. The crossing sample is calibrated to the provider's final-commit t1 boundary.
function crossingClockAndSecrets(crossAtSample: number, base: number): {
  clock: MonotonicClock;
  secrets: SecretProvider;
  samples: () => number;
  disable: () => void;
} {
  let samples = 0;
  let crossed = false;
  let enabled = true;
  let baseNow = base;
  const clock: MonotonicClock = {
    now: () => {
      samples += 1;
      if (enabled && samples >= crossAtSample) crossed = true;
      return crossed ? 1_000_000_000 : baseNow + samples * 10;
    },
  };
  const secrets: SecretProvider = {
    get: (k) => (k === "ANTHROPIC_API_KEY" && !crossed ? KEY : undefined),
    allValues: () => (crossed ? [] : [KEY]),
  };
  return {
    clock,
    secrets,
    samples: () => samples,
    // The crossing sample (1e9) is used by the pre-flush rollback as `now`, so the released probe's
    // openedAt sits near 1e9; jump the follow-up clock past that cooldown so it can re-probe immediately.
    disable: () => { enabled = false; crossed = false; baseNow = 2_000_000_000; },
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

describe("R35-02 (A1 #2 [providers] + A2 #3 + A1 Imp #1 + A2 Imp #4): bracketed outbound final commit boundary", () => {
  it("(a) count: final credential confirmation crosses the deadline -> 0 count requests, 0 raw socket bytes, 0 usage, probe still available for the next turn", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const server = await startRecordingServer((req) =>
      isCountPath(req.path) ? countReply(10) : providerReply(req, { tool: { name: "stop", input: { reason_code: "bad_input", summary: "ok" } }, usage: { input: 10, output: 5 } }),
    );
    openServers.push(server);
    const key = breakerKeyFor(server);
    const breakers = new BreakerRegistry(undefined, 30_000);
    tripToHalfOpen(breakers, key, 1_000);
    // base keeps the turn clock past the 30s cooldown so the half-open probe is claimable.
    const { clock, secrets, samples, disable } = crossingClockAndSecrets(29, 40_000);
    const { telemetry, attrs } = spanCollector();
    const { rt, provHandle } = await makeAnthropicRuntime(server, secrets, clock, breakers, telemetry);
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("352A"), signal: new AbortController().signal, onEvent: async () => {} });
      expect(server.counts.count, `samples=${samples()} kind=${res.kind} detail=${res.kind === "failed" ? res.detail : ""}`).toBe(0);
      expect(server.rawSocketBytes(), "0 raw socket bytes written").toBe(0);
      expect(res.usage.input_tokens + res.usage.output_tokens, "0 usage charged").toBe(0);
      expect(attrs["request_attempts"], "0 transmitted attempts").toBe(0);

      // The unique half-open probe must remain available: a follow-up valid turn probes and succeeds.
      disable();
      const res2 = await rt.runtime.runTurn({ ...makeTurnReq("352B"), signal: new AbortController().signal, onEvent: async () => {} });
      expect(res2.kind, "follow-up turn delivers after the boundary abort").toBe("decision");
      expect(server.counts.count, "follow-up count reached the server").toBe(1);
      expect(server.counts.completion, "follow-up completion reached the server").toBe(1);
      expect(breakers.getState(key), "probe succeeded -> breaker closed").toBe("closed");
    } finally {
      await rt.dispose();
      await provHandle.dispose();
    }
  });

  it("(b) stream: final credential confirmation crosses the deadline -> 0 completion requests, 0 completion bytes, 0 usage, half-open probe released for the next turn", async () => {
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
    const { clock, secrets, samples, disable } = crossingClockAndSecrets(50, 40_000);
    const { telemetry, attrs } = spanCollector();
    const { rt, provHandle } = await makeAnthropicRuntime(server, secrets, clock, breakers, telemetry);
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("352C"), signal: new AbortController().signal, onEvent: async () => {} });
      expect(server.counts.count, "count request still reached the server").toBe(1);
      expect(server.counts.completion, `samples=${samples()} kind=${res.kind} detail=${res.kind === "failed" ? res.detail : ""}`).toBe(0);
      expect(server.requests.length, "only the count request was recorded").toBe(1);
      expect(server.rawSocketBytes(), "no completion bytes beyond the count request").toBe(countBytes);
      expect(res.usage.input_tokens + res.usage.output_tokens, "0 usage charged (pre-charge rolled back)").toBe(0);
      expect(attrs["request_attempts"], "0 transmitted attempts").toBe(0);

      // The claimed half-open probe slot must be RELEASED (not re-opened for 30s): the immediate next
      // valid turn on the SAME registry acquires the probe and succeeds.
      disable();
      const res2 = await rt.runtime.runTurn({ ...makeTurnReq("352D"), signal: new AbortController().signal, onEvent: async () => {} });
      expect(res2.kind, `follow-up turn delivers after probe release: ${JSON.stringify(res2)} state=${breakers.getState(key)} samples=${samples()}`).toBe("decision");
      expect(server.counts.completion, "follow-up completion reached the server").toBe(1);
      expect(breakers.getState(key), "probe succeeded -> breaker closed").toBe("closed");
    } finally {
      await rt.dispose();
      await provHandle.dispose();
    }
  });
});
