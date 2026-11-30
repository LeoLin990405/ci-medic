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
const PTR = `artifact:${"u".repeat(64)}`;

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
      return { source: "ci_log", lines: ["body"] };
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
    budget_remaining_tokens: Number.MAX_SAFE_INTEGER,
    deadline_ms: 15_000,
  };
}

function stopProvider(): LLMProvider {
  return {
    providerId: "anthropic",
    hostKey: "r34-05-matrix.local",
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

function crossingClockAndSecrets(crossAtRead: number): {
  clock: MonotonicClock;
  secrets: SecretProvider;
  reads: () => number;
} {
  let reads = 0;
  let samples = 0;
  let crossed = false;
  const clock: MonotonicClock = {
    now: () => {
      samples += 1;
      return crossed ? 1_000_000_000 : samples * 10;
    },
  };
  const secrets: SecretProvider = {
    get: () => undefined,
    allValues: () => {
      reads += 1;
      if (reads >= crossAtRead) crossed = true;
      return [];
    },
  };
  return { clock, secrets, reads: () => reads };
}

describe("R34-05 (A1/A2 Imp): complete delivery + settlement RED->GREEN matrix", () => {
  it("(a) pi tool_returned: confirm read AFTER the delivery clock sample crosses deadline -> aborted(turn_timeout), tool_returned not delivered", async () => {
    // Read #16 is the tool_returned post-sample confirm read (tool_called was emitted at read #10).
    const { clock, secrets, reads } = crossingClockAndSecrets(16);
    const rt = AgentRuntimeFactory.create("pi", {
      provider: stopProvider(),
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(clock),
      clock,
      secrets,
      logger: makeLogger(),
      max_steps: 1,
    });
    await rt.start();
    const events: TurnEvent[] = [];
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("345A", ["stop"]),
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          events.push(ev);
        },
      });
      expect(res.kind, `reads=${reads()}`).toBe("aborted");
      if (res.kind === "aborted") {
        expect(res.abort_reason).toBe("turn_timeout");
      }
      expect(events.some((ev) => ev.kind === "tool_called"), "tool_called delivered before crossing").toBe(true);
      expect(events.some((ev) => ev.kind === "tool_returned"), "0 late tool_returned deliveries").toBe(false);
    } finally {
      await rt.dispose();
    }
  });

  it("(b) output overflow on step 2 keeps exact prior output AND commits the representable input per component", async () => {
    let step = 0;
    const provider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r34-05-matrix.local",
      model: "claude-test",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 2048,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 30000,
      requiresApiKey: false,
      countInputTokens: async () => ({ ok: true, input_tokens: 10 }),
      stream: async () => {
        step += 1;
        if (step === 1) {
          return {
            ok: true,
            text: "",
            tool_calls: [{ id: "re", name: "read_evidence", raw_arguments: { pointer: PTR } }],
            usage: { input_tokens: 10, output_tokens: 5 },
            usage_present: true,
            stop_reason: "tool_use",
          };
        }
        return {
          ok: true,
          text: "",
          tool_calls: [{ id: "s1", name: "stop", raw_arguments: { reason_code: "bad_input", summary: "done" } }],
          usage: { input_tokens: 10, output_tokens: Number.MAX_SAFE_INTEGER },
          usage_present: true,
          stop_reason: "tool_use",
        };
      },
    };
    const clock: MonotonicClock = { now: () => performance.now() };
    const rt = AgentRuntimeFactory.create("pi", {
      provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(clock),
      clock,
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      max_steps: 2,
    });
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("345B", ["classify", "stop"]), signal: new AbortController().signal, onEvent: async () => {} });
      expect(res.kind).toBe("failed");
      if (res.kind === "failed") {
        expect(res.detail).toBe("adapter_internal_error");
      }
      // The second individually safe output overflows the cumulative component; preserve prior 5.
      expect(res.usage.output_tokens).toBe(5);
      expect(res.usage.input_tokens).toBe(20);
    } finally {
      await rt.dispose();
    }
  });

});
