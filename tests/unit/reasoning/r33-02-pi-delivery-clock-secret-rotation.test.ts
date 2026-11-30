import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  type BuiltContext,
  type GoalView,
  type LLMProvider,
  type Logger,
  type MonotonicClock,
  type SecretProvider,
  type TurnEvent,
  type TurnRequest,
} from "../../../src/reasoning/index.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const LEAK = "R33_FINAL_CLOCK_LEAK_7";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function makeLogger(): Logger {
  const logger: Logger = {
    debug() {},
    info() {},
    warn() {},
    error() {},
    child() {
      return logger;
    },
    flush: async () => {},
  };
  return logger;
}

function makeGoalView(): GoalView {
  return {
    async getGoal() {
      return {
        goal_id: GOAL_A,
        tenant_id: "default",
        fixture: "fix-math",
        scenario: "s1",
        origin: "fixture",
        state: "dispatch",
        objective: "o",
        allowed_scope: ["src/**"],
        evidence: [],
        budget: { max_tokens: 100000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 600 },
        spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
      };
    },
    async listTasks() {
      return [];
    },
    async getTaskResult() {
      return null;
    },
    async readPointer() {
      return null;
    },
    async readEvent() {
      return null;
    },
    async listEvents() {
      return [];
    },
  };
}

function makeTurnReq(suffix: string, tools: TurnRequest["allowed_tools"]): TurnRequest {
  const context: BuiltContext = { prompt_version: "p1", system: "SYS", user: "u" };
  return {
    goal_id: GOAL_A,
    turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${suffix}`,
    phase: "dispatch",
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: tools,
    context,
    budget_remaining_tokens: 100000,
    deadline_ms: 15_000,
  };
}

function baseProvider(toolCalls: () => Array<{ id: string; name: string; raw_arguments: unknown }>): LLMProvider {
  return {
    providerId: "anthropic",
    hostKey: "r33-02-delivery-clock.local",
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
      tool_calls: toolCalls(),
      usage: { input_tokens: 10, output_tokens: 5 },
      usage_present: true,
      stop_reason: "tool_use",
    }),
  };
}

// The injected clock arms a secret rotation at monotonic sample #rotateAtSample. Choosing that sample
// to be a delivery `deliveryNow` sample means the credential rotates DURING the delivery clock call:
// code that verifies secrets only BEFORE the sample delivers the stale (leaking) payload, while code
// that re-confirms the snapshot AFTER the sample (the R33-02 fix) re-sanitizes / fails closed.
function rotationClockAndSecrets(rotateAtSample: number): {
  clock: MonotonicClock;
  secrets: SecretProvider;
  samples: () => number;
  reads: () => number;
} {
  let samples = 0;
  let reads = 0;
  let armed = false;
  const clock: MonotonicClock = {
    now: () => {
      samples += 1;
      if (samples >= rotateAtSample) armed = true;
      return samples * 10;
    },
  };
  const secrets: SecretProvider = {
    get: () => undefined,
    allValues: () => {
      reads += 1;
      return armed ? [LEAK] : [];
    },
  };
  return { clock, secrets, samples: () => samples, reads: () => reads };
}

function makeRuntime(provider: LLMProvider, secrets: SecretProvider, clock: MonotonicClock, maxSteps: number) {
  return AgentRuntimeFactory.create("pi", {
    provider,
    goalView: makeGoalView(),
    breakers: new BreakerRegistry(clock),
    clock,
    secrets,
    logger: makeLogger(),
    max_steps: maxSteps,
  });
}

describe("R33-02 (A1 #1 + A2 #1): delivery clock sampled before final secret verification", () => {
  it("(a) final Decision: secret rotated at the delivery clock sample is never delivered", async () => {
    const { clock, secrets, samples } = rotationClockAndSecrets(42);
    const rt = makeRuntime(
      baseProvider(() => [{ id: "s1", name: "stop", raw_arguments: { reason_code: "bad_input", summary: `saw ${LEAK}` } }]),
      secrets,
      clock,
      1,
    );
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("332A", ["stop"]), signal: new AbortController().signal, onEvent: async () => {} });
      expect(JSON.stringify(res).includes(LEAK), `samples=${samples()} kind=${res.kind}`).toBe(false);
      // R34-05: positively prove the final Decision branch was reached AND sanitized (not vacuous).
      expect(res.kind, `samples=${samples()} kind=${res.kind}`).toBe("decision");
      expect(JSON.stringify(res)).toContain("[REDACTED:known_secret]");
    } finally {
      await rt.dispose();
    }
  });

  it("(b) ordinary tool_called emit: secret rotated at the delivery clock sample is never emitted", async () => {
    const { clock, secrets, samples } = rotationClockAndSecrets(23);
    const rt = makeRuntime(
      baseProvider(() => [{ id: "s1", name: "stop", raw_arguments: { reason_code: "bad_input", summary: `saw ${LEAK}` } }]),
      secrets,
      clock,
      1,
    );
    await rt.start();
    const events: TurnEvent[] = [];
    try {
      await rt.runtime.runTurn({ ...makeTurnReq("332B", ["stop"]), signal: new AbortController().signal, onEvent: async (ev) => { events.push(ev); } });
      expect(JSON.stringify(events).includes(LEAK), `samples=${samples()}`).toBe(false);
      // R34-05: positively prove the tool_called event was emitted AND sanitized (never an empty array).
      expect(events.length, `samples=${samples()}`).toBeGreaterThan(0);
      expect(events.some((ev) => ev.kind === "tool_called")).toBe(true);
      expect(JSON.stringify(events)).toContain("[REDACTED:known_secret]");
    } finally {
      await rt.dispose();
    }
  });

  it("(c) multiple_decisions tool_called preview: secret rotated at the delivery clock sample is never emitted", async () => {
    const { clock, secrets, samples } = rotationClockAndSecrets(22);
    const rt = makeRuntime(
      baseProvider(() => [
        { id: "s1", name: "stop", raw_arguments: { reason_code: "bad_input", summary: `saw ${LEAK}` } },
        { id: "s2", name: "stop", raw_arguments: { reason_code: "bad_input", summary: "b" } },
      ]),
      secrets,
      clock,
      1,
    );
    await rt.start();
    const events: TurnEvent[] = [];
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("332C", ["stop"]), signal: new AbortController().signal, onEvent: async (ev) => { events.push(ev); } });
      expect(JSON.stringify(events).includes(LEAK) || JSON.stringify(res).includes(LEAK), `samples=${samples()} kind=${res.kind}`).toBe(false);
      // R34-05: positively prove the multiple_decisions batch branch was reached (events + detail).
      expect(events.some((ev) => ev.kind === "tool_called"), `samples=${samples()}`).toBe(true);
      expect(events.some((ev) => ev.kind === "tool_returned" && ev.preview === "multiple_decisions")).toBe(true);
      expect(res.kind).toBe("failed");
      if (res.kind === "failed") {
        expect(res.detail).toBe("multiple_decisions");
      }
    } finally {
      await rt.dispose();
    }
  });

  it("(d) final invalid_args_preview: secret rotated at the delivery clock sample is never delivered", async () => {
    const { clock, secrets, samples } = rotationClockAndSecrets(39);
    const rt = makeRuntime(
      baseProvider(() => [{ id: "c1", name: "classify", raw_arguments: { size: 42, reason: `saw ${LEAK}` } }]),
      secrets,
      clock,
      1,
    );
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("332D", ["classify"]), signal: new AbortController().signal, onEvent: async () => {} });
      expect(JSON.stringify(res).includes(LEAK), `samples=${samples()} kind=${res.kind}`).toBe(false);
      // R34-05: positively prove the invalid_args_preview branch was reached AND sanitized.
      expect(res.kind, `samples=${samples()} kind=${res.kind}`).toBe("failed");
      if (res.kind === "failed") {
        expect(res.detail).toBe("invalid_arguments");
        expect(res.invalid_args_preview).not.toBeNull();
        expect(res.invalid_args_preview ?? "").toContain("[REDACTED:known_secret]");
      }
    } finally {
      await rt.dispose();
    }
  });
});
