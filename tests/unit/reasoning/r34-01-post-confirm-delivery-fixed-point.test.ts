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

function stopProvider(summary = "ok"): LLMProvider {
  return {
    providerId: "anthropic",
    hostKey: "r34-01-fixed-point.local",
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
      tool_calls: [{ id: "s1", name: "stop", raw_arguments: { reason_code: "bad_input", summary } }],
      usage: { input_tokens: 10, output_tokens: 5 },
      usage_present: true,
      stop_reason: "tool_use",
    }),
  };
}

function classifyProvider(): LLMProvider {
  return {
    providerId: "anthropic",
    hostKey: "r34-01-fixed-point.local",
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
      tool_calls: [{ id: "c1", name: "classify", raw_arguments: { size: 42, reason: "bad" } }],
      usage: { input_tokens: 10, output_tokens: 5 },
      usage_present: true,
      stop_reason: "tool_use",
    }),
  };
}

// A clock + sync SecretProvider whose `allValues()` read #crossAtRead crosses the monotonic deadline
// (every later clock.now() returns a far-future value). `opLog` records the exact S(clock)/R(read)
// interleaving so a test can prove the crossing read is the post-delivery-sample confirm read: it must
// be immediately preceded by a clock sample ("S") and be the final read of the turn.
function crossingClockAndSecrets(crossAtRead: number): {
  clock: MonotonicClock;
  secrets: SecretProvider;
  reads: () => number;
  samples: () => number;
  opLog: string[];
  crossPrev: () => string;
} {
  let reads = 0;
  let samples = 0;
  let crossed = false;
  let crossPrev = "";
  const opLog: string[] = [];
  const clock: MonotonicClock = {
    now: () => {
      samples += 1;
      opLog.push("S");
      return crossed ? 1_000_000_000 : samples * 10;
    },
  };
  const secrets: SecretProvider = {
    get: () => undefined,
    allValues: () => {
      reads += 1;
      if (reads === crossAtRead) crossPrev = opLog[opLog.length - 1] ?? "";
      opLog.push("R");
      if (reads >= crossAtRead) crossed = true;
      return [];
    },
  };
  return { clock, secrets, reads: () => reads, samples: () => samples, opLog, crossPrev: () => crossPrev };
}

function makePiRuntime(
  provider: LLMProvider,
  secrets: SecretProvider,
  clock: MonotonicClock,
  maxSteps: number,
) {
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

describe("R34-01 (A1 #1 + A2 #1): post-confirm monotonic deadline + secret-epoch fixed point", () => {

  it("(a) pi event: confirm read AFTER the delivery clock sample crosses deadline -> aborted(turn_timeout), 0 events", async () => {
    // crossAtRead calibrated to the tool_called post-sample confirm read (the first delivery).
    // Read #10 is the tool_called post-sample confirm read (the event is emitted right after it).
    const { clock, secrets, reads, samples, opLog, crossPrev } = crossingClockAndSecrets(10);
    const rt = makePiRuntime(stopProvider(), secrets, clock, 1);
    await rt.start();
    const events: TurnEvent[] = [];
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("341A", ["stop"]),
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          events.push(ev);
        },
      });
      expect(res.kind, `reads=${reads()} samples=${samples()} log=${opLog.join("")}`).toBe("aborted");
      if (res.kind === "aborted") {
        expect(res.abort_reason).toBe("turn_timeout");
        expect(res.usage.input_tokens + res.usage.output_tokens).toBeGreaterThan(0);
      }
      expect(events.length, "0 late events delivered").toBe(0);
      // The crossing read must be a post-sample confirm read: immediately preceded by a clock sample.
      expect(crossPrev(), "crossing read follows the delivery clock sample").toBe("S");
    } finally {
      await rt.dispose();
    }
  });

  it("(b) pi final Decision: confirm read AFTER the delivery clock sample crosses deadline -> aborted(turn_timeout), no decision", async () => {
    // R36-02 added a zero-yield final sync read after each delivery fixed point, shifting the decision
    // fp snap0 (the post-t0 confirm read whose following t1 sample detects the cross) from 20 to 24.
    // R39-01 emitEvent final secret commit adds one read per prior event (tool_called + tool_returned),
    // shifting the decision fp snap0 from 24 to 26.
    const { clock, secrets, reads, samples, opLog, crossPrev } = crossingClockAndSecrets(26);
    const rt = makePiRuntime(stopProvider(), secrets, clock, 1);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("341B", ["stop"]),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(res.kind, `reads=${reads()} samples=${samples()} log=${opLog.join("")}`).toBe("aborted");
      if (res.kind === "aborted") {
        expect(res.abort_reason).toBe("turn_timeout");
        expect(res.usage.input_tokens + res.usage.output_tokens).toBeGreaterThan(0);
      }
      expect(crossPrev(), "crossing read follows the delivery clock sample").toBe("S");
    } finally {
      await rt.dispose();
    }
  });

  it("(c) pi invalid_args_preview: confirm read AFTER the delivery clock sample crosses deadline -> aborted(turn_timeout)", async () => {
    // R36-02 final sync reads shift the preview fp snap0 from read 18 to read 22.
    // R39-01 emitEvent final secret commit adds one read per prior event (tool_called + tool_returned),
    // shifting the preview fp snap0 from 22 to 24.
    const { clock, secrets, reads, samples, opLog, crossPrev } = crossingClockAndSecrets(24);
    const rt = makePiRuntime(classifyProvider(), secrets, clock, 1);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("341C", ["classify"]),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(res.kind, `reads=${reads()} samples=${samples()} log=${opLog.join("")}`).toBe("aborted");
      if (res.kind === "aborted") {
        expect(res.abort_reason).toBe("turn_timeout");
      }
      expect(crossPrev(), "crossing read follows the delivery clock sample").toBe("S");
    } finally {
      await rt.dispose();
    }
  });

  it("(d) scripted Decision: outer confirm read AFTER the delivery gate crosses deadline -> aborted(turn_timeout), usage kept", async () => {
    vi.stubEnv("NODE_ENV", "test");
    // R38-01 outer public-boundary sync commit adds one allValues() after the inner final commit.
    // R39-01 emitEvent final secret commit adds one read per inner event (tool_called + tool_returned),
    // shifting the inner post-delivery-sample confirm read from 23 to 25.
    const { clock, secrets, reads, samples, opLog, crossPrev } = crossingClockAndSecrets(25);
    const rt = AgentRuntimeFactory.create("scripted", {
      script: {
        script_version: 1,
        phases: {
          classify: [
            { steps: [{ tool_calls: [{ name: "classify", arguments: { size: "small", reason: "r34" } }] }] },
          ],
        },
      },
      turnIndex: {
        async targetOf() {
          return { origin: "fixture", fixture: "fix-math", scenario: "s1" };
        },
        async countTurnsStartedBefore() {
          return 0;
        },
      },
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(clock),
      secrets,
      logger: makeLogger(),
      clock,
    });
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("341D", ["classify", "stop"]),
        phase: "classify",
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(res.kind, `reads=${reads()} samples=${samples()} log=${opLog.join("")}`).toBe("aborted");
      if (res.kind === "aborted") {
        expect(res.abort_reason).toBe("turn_timeout");
        expect(res.usage.input_tokens + res.usage.output_tokens).toBeGreaterThan(0);
      }
      expect(crossPrev(), "crossing read follows the delivery gate sample").toBe("S");
    } finally {
      await rt.dispose();
    }
  });

  it("(e) 2s sink budget starts AFTER the secret confirm (t2), not before it (t1)", async () => {
    // The tool_called post-sample confirm read is async and its resolution advances the monotonic
    // clock by 2100ms (> the 2000ms sink budget) while the sink itself completes immediately. If the
    // sink window is measured from the pre-confirm sample t1, the turn wrongly aborts event_sink_timeout;
    // measured from the post-confirm sample t2 it delivers normally.
    let reads = 0;
    let samples = 0;
    const CONFIRM_READ = 10;
    const clock: MonotonicClock = {
      now: () => {
        samples += 1;
        return samples * 10;
      },
    };
    let jump = 0;
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => {
        reads += 1;
        if (reads === CONFIRM_READ) {
          return Promise.resolve([]).then(() => {
            jump = 2100;
            return [];
          });
        }
        return [];
      },
    };
    const baseClockNow = clock.now;
    clock.now = () => baseClockNow() + jump;
    const rt = makePiRuntime(stopProvider(), secrets, clock, 1);
    await rt.start();
    const events: TurnEvent[] = [];
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("341E", ["stop"]),
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          events.push(ev);
        },
      });
      expect(res.kind, `reads=${reads} samples=${samples} kind=${res.kind}`).toBe("decision");
      expect(events.some((ev) => ev.kind === "tool_called"), "tool_called delivered").toBe(true);
    } finally {
      await rt.dispose();
    }
  });

  it("(f) pi: a stable always-async SecretProvider under an advancing clock still delivers a Decision", async () => {
    const clock: MonotonicClock = { now: () => performance.now() };
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => Promise.resolve([]),
    };
    const rt = makePiRuntime(stopProvider(), secrets, clock, 1);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("341F", ["stop"]),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(res.kind).toBe("decision");
    } finally {
      await rt.dispose();
    }
  });
});
