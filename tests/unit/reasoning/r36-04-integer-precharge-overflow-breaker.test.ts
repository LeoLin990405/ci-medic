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
  type TurnRequest,
} from "../../../src/reasoning/index.js";
import { createAnthropicProvider, createStepExecutor } from "../../../src/reasoning/testing.js";
import {
  countReply,
  isCountPath,
  providerReply,
  startRecordingServer,
  type RecordingServer,
} from "./raw-recording-server.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
// Each single response usage is a valid safe integer, but two of them sum past MAX_SAFE_INTEGER.
const BIG = Math.floor(Number.MAX_SAFE_INTEGER * 0.6);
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
    async readPointer() { return { source: "ci_log", lines: ["body"] }; },
    async readEvent() { return null; },
    async listEvents() { return []; },
  };
}
function makeTurnReq(suffix: string): TurnRequest {
  const context: BuiltContext = { prompt_version: "p1", system: "SYS", user: "u" };
  return { goal_id: GOAL_A, turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${suffix}`, phase: "dispatch", attempt: 1, awaiting_seq: 1, allowed_tools: ["stop"], context, budget_remaining_tokens: Number.MAX_SAFE_INTEGER, deadline_ms: 15_000 };
}

const HOST = "r36-04-overflow.local";
function breakerKey(): { providerId: string; hostKey: string } {
  return { providerId: "anthropic", hostKey: HOST };
}
function tripToHalfOpen(breakers: BreakerRegistry, key: { providerId: string; hostKey: string }, nowMs: number): void {
  for (let i = 0; i < 5; i += 1) {
    const slot = breakers.tryClaimSendSlot(key, nowMs);
    expect(slot.ok).toBe(true);
    if (slot.ok) breakers.recordFailure(key, slot, "http_5xx", nowMs);
  }
  expect(breakers.getState(key)).toBe("open");
}

// Stub provider whose completion replies are scripted per call; `marginAbs` may be fractional to drive
// an unrepresentable input reserve. Eager send gate (no supportsDeferredSendGate) exercises the same
// authorizeWriteBoundary pre-charge used by the real deferred gate.
function stubProvider(marginAbs: number, reply: (call: number) => ReturnType<LLMProvider["stream"]>, marginPct = 10): { provider: LLMProvider; calls: () => number } {
  let calls = 0;
  const provider: LLMProvider = {
    providerId: "anthropic",
    hostKey: HOST,
    model: "claude-test",
    maxOutputTokens: 2048,
    marginPct,
    marginAbs,
    guardTokens: 2048,
    countTimeoutMs: 5000,
    attemptTimeoutMs: 30000,
    requiresApiKey: false,
    countInputTokens: async () => ({ ok: true, input_tokens: 10 }),
    stream: async () => {
      calls += 1;
      return reply(calls);
    },
  };
  return { provider, calls: () => calls };
}
function makeRuntime(provider: LLMProvider, breakers: BreakerRegistry, clock: MonotonicClock, maxSteps = 2, secrets?: { get: (k: string) => string | undefined; allValues: () => string[] }) {
  return AgentRuntimeFactory.create("pi", { provider, goalView: makeGoalView(), breakers, clock, secrets: secrets ?? { get: () => undefined, allValues: () => [] }, logger: makeLogger(), max_steps: maxSteps });
}
const KEY = ["sk", "ant", "r36", "overflow", "01"].join("-");
function mockClock(base: number): MonotonicClock {
  let samples = 0;
  return { now: () => { samples += 1; return base + samples * 10; } };
}
const stopReply = { ok: true as const, text: "", tool_calls: [{ id: "s1", name: "stop", raw_arguments: { reason_code: "bad_input", summary: "ok" } }], usage: { input_tokens: 10, output_tokens: 5 }, usage_present: true, stop_reason: "tool_use" as const };

describe("R36-04 (A1 #4 + A2 #2): integer token validation, pre-charge gate, unknown_outcome overflow breaker settlement", () => {
  it("(a1) factory rejects fractional discrete token fields (margin_pct may stay fractional)", () => {
    vi.stubEnv("NODE_ENV", "test");
    expect(() => LLMProviderFactory.create("anthropic", { model: "claude-test", margin_abs: 0.5 })).toThrow(/factory_invalid_config.*\/margin_abs/);
    expect(() => LLMProviderFactory.create("anthropic", { model: "claude-test", max_output_tokens: 10.5 })).toThrow(/factory_invalid_config.*\/max_output_tokens/);
    expect(() => LLMProviderFactory.create("anthropic", { model: "claude-test", guard_tokens: 1.5 })).toThrow(/factory_invalid_config.*\/guard_tokens/);
    expect(() => LLMProviderFactory.create("anthropic", { model: "claude-test", margin_pct: 10.5 })).not.toThrow();
  });

  it("(a2) fractional input reserve: pre-charge blocked BEFORE send (0 completion calls, 0 usage), half-open probe immediately reusable", async () => {
    const breakers = new BreakerRegistry(undefined, 30_000);
    const key = breakerKey();
    tripToHalfOpen(breakers, key, 1_000);
    const clock = mockClock(40_000);
    const { provider, calls } = stubProvider(0.5, () => stopReply, 0);
    const rt = makeRuntime(provider, breakers, clock);
    await rt.start();
    let res;
    try {
      res = await rt.runtime.runTurn({ ...makeTurnReq("364A"), signal: new AbortController().signal, onEvent: async () => {} });
    } finally {
      await rt.dispose();
    }
    expect(calls(), "unrepresentable pre-charge blocks the wire write").toBe(0);
    expect(res.kind).toBe("failed");
    if (res.kind === "failed") {
      expect(res.detail).toBe("adapter_internal_error");
    }
    expect(res.usage.input_tokens + res.usage.output_tokens, "0 usage added").toBe(0);

    // The released probe is immediately re-acquirable at the same mock timestamp by a valid turn.
    const valid = stubProvider(512, () => stopReply);
    const rt2 = makeRuntime(valid.provider, breakers, clock);
    await rt2.start();
    try {
      const res2 = await rt2.runtime.runTurn({ ...makeTurnReq("364B"), signal: new AbortController().signal, onEvent: async () => {} });
      expect(res2.kind, "follow-up valid turn probes and succeeds").toBe("decision");
      expect(valid.calls()).toBe(1);
      expect(breakers.getState(key)).toBe("closed");
    } finally {
      await rt2.dispose();
    }
  });

  it("(a3) real HTTP: an unrepresentable (fractional) input reserve blocks the completion before any byte is written", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const server = await startRecordingServer((req) =>
      isCountPath(req.path) ? countReply(10) : providerReply(req, { tool: { name: "stop", input: { reason_code: "bad_input", summary: "ok" } }, usage: { input: 10, output: 5 } }),
    );
    openServers.push(server);
    const breakers = new BreakerRegistry(undefined, 30_000);
    const clock = mockClock(40_000);
    // Construct the REAL anthropic transport directly (bypassing the factory's integer guard, as a
    // non-factory caller could) with a fractional absolute margin: the send-boundary pre-charge
    // validation must block the wire write with 0 completion bytes.
    const provHandle = createAnthropicProvider({ model: "claude-test", base_url: server.url, margin_abs: 0.5, margin_pct: 0, count_timeout_ms: 5000, attempt_timeout_ms: 30000 });
    await provHandle.start();
    const rt = makeRuntime(provHandle.provider, breakers, clock, 1, { get: (k) => (k === "ANTHROPIC_API_KEY" ? KEY : undefined), allValues: () => [KEY] });
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("364C"), signal: new AbortController().signal, onEvent: async () => {} });
      expect(server.counts.count, "count reached the server").toBe(1);
      expect(server.counts.completion, "completion blocked before send (0 bytes)").toBe(0);
      expect(server.requests.length, "only the count request recorded").toBe(1);
      expect(res.kind).toBe("failed");
      if (res.kind === "failed") {
        expect(res.detail).toBe("adapter_internal_error");
      }
      expect(res.usage.input_tokens + res.usage.output_tokens, "0 usage added").toBe(0);
    } finally {
      await rt.dispose();
      await provHandle.dispose();
    }
  });

  // R37-05 (A1 Imp #3 + A2 Imp #1/#2): drive the REAL send-boundary pre-charge PAST the :1437 integer
  // gate with valid safe integers, claim the half-open probe (slot 1), then overflow a reserve component
  // at :1636 via a cross-turn accumulator already near MAX_SAFE_INTEGER. Unlike (a2)/(a3) (fractional
  // reserves rejected before claiming a slot), this enters the two-reserve partial-rollback branch and
  // asserts the per-step usage, the cross-turn cumulative usage, the attempt count, and the probe slot
  // all restore exactly, with 0 raw completion bytes on the recorder.
  async function partialRollbackCase(preloadOutput: boolean): Promise<void> {
    vi.stubEnv("NODE_ENV", "test");
    let countBytes = -1;
    const server = await startRecordingServer((req) => {
      if (isCountPath(req.path)) { const plan = countReply(10); countBytes = server.rawSocketBytes(); return plan; }
      return providerReply(req, { tool: { name: "stop", input: { reason_code: "bad_input", summary: "ok" } }, usage: { input: 10, output: 5 } });
    });
    openServers.push(server);
    const key = { providerId: "anthropic", hostKey: new URL(server.url).host };
    const breakers = new BreakerRegistry(undefined, 30_000);
    tripToHalfOpen(breakers, key, 1_000);
    const clock = mockClock(40_000);
    const NEAR = Number.MAX_SAFE_INTEGER - 100;
    const external = { input_tokens: preloadOutput ? 0 : NEAR, output_tokens: preloadOutput ? NEAR : 0 };
    const prior = { ...external };
    const onUsageDelta = (inD: number, outD: number): boolean => {
      const ni = external.input_tokens + inD; const no = external.output_tokens + outD; let ov = false;
      if (Number.isSafeInteger(ni) && ni >= 0) external.input_tokens = ni; else ov = true;
      if (Number.isSafeInteger(no) && no >= 0) external.output_tokens = no; else ov = true;
      return ov;
    };
    const provHandle = createAnthropicProvider({ model: "claude-test", base_url: server.url, margin_abs: 512, margin_pct: 0, max_output_tokens: 2048, guard_tokens: 0, count_timeout_ms: 5000, attempt_timeout_ms: 30000 });
    await provHandle.start();
    const exec = createStepExecutor({ breakers });
    const baseReq = {
      provider: provHandle.provider,
      payload: { model: "claude-test", system: "SYS", messages: [{ role: "user" as const, content: "u" }], tools: [], tool_choice: "auto" as const },
      logicalStep: 1, isFirstAttemptOfTurn: true, attemptsSoFar: 0, maxAttempts: 16,
      budgetRemainingTokens: Number.MAX_SAFE_INTEGER, tokensUsedSoFar: 0, deadlineAt: 100_000,
      signal: new AbortController().signal,
      secrets: { get: (k: string) => (k === "ANTHROPIC_API_KEY" ? KEY : undefined), allValues: () => [KEY] },
      clock,
    };
    try {
      const outcome = await exec({ ...baseReq, onUsageDelta });
      expect(outcome.terminalFailure?.detail, "overflow rejects pre-send").toBe("adapter_internal_error");
      expect(outcome.usageAdded, "per-step usage fully rolled back to 0/0").toEqual({ input_tokens: 0, output_tokens: 0 });
      expect(outcome.attemptsAdded, "attempt count rolled back").toBe(0);
      expect(external, "cross-turn cumulative usage restored exactly").toEqual(prior);
      expect(server.counts.count, "count reached the server").toBe(1);
      expect(server.counts.completion, "completion blocked before any byte").toBe(0);
      expect(server.rawSocketBytes(), "0 raw completion bytes beyond the count").toBe(countBytes);

      // The released probe is immediately re-acquirable: a follow-up step with a fresh small accumulator
      // claims it, sends, and closes the breaker (proving the probe was rolled back, not consumed).
      const external2 = { input_tokens: 0, output_tokens: 0 };
      const onUsageDelta2 = (inD: number, outD: number): boolean => {
        const ni = external2.input_tokens + inD; const no = external2.output_tokens + outD; let ov = false;
        if (Number.isSafeInteger(ni) && ni >= 0) external2.input_tokens = ni; else ov = true;
        if (Number.isSafeInteger(no) && no >= 0) external2.output_tokens = no; else ov = true;
        return ov;
      };
      const outcome2 = await exec({ ...baseReq, isFirstAttemptOfTurn: false, onUsageDelta: onUsageDelta2 });
      expect(outcome2.response?.ok, `follow-up probes and succeeds: ${JSON.stringify(outcome2.terminalFailure)}`).toBe(true);
      expect(server.counts.completion, "follow-up completion reached the server").toBe(1);
      expect(breakers.getState(key), "probe succeeded -> breaker closed").toBe("closed");
    } finally {
      await provHandle.dispose();
    }
  }

  it("(a4) two-reserve partial rollback: input reserve lands, output reserve overflows the cross-turn accumulator -> exact rollback, 0 raw bytes, probe reusable", async () => {
    await partialRollbackCase(true);
  });

  it("(a5) two-reserve partial rollback: input reserve overflows the cross-turn accumulator -> exact rollback, 0 raw bytes, probe reusable", async () => {
    await partialRollbackCase(false);
  });

  it("(b1) closed breaker: wireSent unknown_outcome overflow IS counted (5th failure trips open), 0 retries, exact representable usage", async () => {
    const breakers = new BreakerRegistry(undefined, 30_000);
    const key = breakerKey();
    const clock = mockClock(40_000);
    // Each turn: attempt0 settles in-bound usage (counted, retryable); attempt1 reports a safe-integer
    // input that exceeds this attempt's reserve and overflows the cumulative input after the prior 10.
    // The trusted wire outcome still counts toward the breaker before stopping, so the 5th opens it.
    const reply = (call: number) =>
      call === 1
        ? { ok: false as const, error_kind: "http_5xx" as const, http_status: 503, wire_sent: true, usage: { input_tokens: 10, output_tokens: 5 } }
        : { ok: false as const, error_kind: "unknown_outcome" as const, wire_sent: true, usage: { input_tokens: Number.MAX_SAFE_INTEGER, output_tokens: 6 } };
    let firstUsage = { input_tokens: 0, output_tokens: 0 };
    let firstDetail = "";
    for (let turn = 0; turn < 3; turn += 1) {
      const { provider, calls } = stubProvider(512, reply);
      const rt = makeRuntime(provider, breakers, clock);
      await rt.start();
      try {
        const res = await rt.runtime.runTurn({ ...makeTurnReq(`364D${turn}`), signal: new AbortController().signal, onEvent: async () => {} });
        expect(res.kind).toBe("failed");
        if (turn === 0) {
          expect(calls(), "0 retries after the overflowing unknown_outcome").toBe(2);
          if (res.kind === "failed") {
            firstDetail = res.detail;
            firstUsage = res.usage;
          }
        }
      } finally {
        await rt.dispose();
      }
    }
    expect(firstDetail).toBe("adapter_internal_error");
    expect(firstUsage.input_tokens, "overflowing input preserves prior confirmed usage").toBe(10);
    expect(firstUsage.output_tokens, "representable output settled exactly (5+6)").toBe(11);
    expect(breakers.getState(key), "unknown_outcome overflow failures counted -> 5th trips open").toBe("open");
  });

  it("(b2) half-open probe: wireSent unknown_outcome overflow re-opens for FULL cooldown (0 retries), probe NOT immediately reusable", async () => {
    const breakers = new BreakerRegistry(undefined, 30_000);
    const key = breakerKey();
    tripToHalfOpen(breakers, key, 1_000);
    const clock = mockClock(40_000);
    // attempt0 pre_send_connection on the probe RELEASES it (immediately re-probeable) and settles
    // in-bound usage; attempt1 claims a fresh probe and reports safe-integer unknown_outcome usage that
    // exceeds its reserve and overflows cumulative input. GREEN recordFailure(probe) re-opens for the
    // full cooldown; RED's early return leaves finally recordProbeAbort (zero remaining wait).
    const reply = (call: number) =>
      call === 1
        ? { ok: false as const, error_kind: "pre_send_connection" as const, wire_sent: true, usage: { input_tokens: 10, output_tokens: 5 } }
        : { ok: false as const, error_kind: "unknown_outcome" as const, wire_sent: true, usage: { input_tokens: Number.MAX_SAFE_INTEGER, output_tokens: 6 } };
    const { provider, calls } = stubProvider(512, reply);
    const rt = makeRuntime(provider, breakers, clock);
    await rt.start();
    let res;
    try {
      res = await rt.runtime.runTurn({ ...makeTurnReq("364E"), signal: new AbortController().signal, onEvent: async () => {} });
    } finally {
      await rt.dispose();
    }
    expect(calls(), "0 retries after the overflowing probe unknown_outcome").toBe(2);
    expect(res.kind).toBe("failed");
    if (res.kind === "failed") {
      expect(res.detail).toBe("adapter_internal_error");
      expect(res.usage.input_tokens).toBe(10);
      expect(res.usage.output_tokens).toBe(11);
    }
    expect(breakers.getState(key)).toBe("open");

    // A follow-up turn at the SAME mock timestamp must NOT acquire the probe (full cooldown active).
    const valid = stubProvider(512, () => stopReply);
    const rt2 = makeRuntime(valid.provider, breakers, clock);
    await rt2.start();
    try {
      const res2 = await rt2.runtime.runTurn({ ...makeTurnReq("364F"), signal: new AbortController().signal, onEvent: async () => {} });
      expect(res2.kind).toBe("failed");
      if (res2.kind === "failed") {
        expect(res2.detail, "probe failure re-opened for cooldown -> circuit_open").toBe("circuit_open");
      }
      expect(valid.calls(), "0 completion requests during cooldown").toBe(0);
    } finally {
      await rt2.dispose();
    }
  });
});
