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
// Synthetic credentials are assembled at runtime so no secret-like literal enters the git object scan.
const LEAK = ["sk", "ant", "r35", "rot", "01"].join("-");
const REDACTED = "[REDACTED:known_secret]";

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

function makeTurnReq(suffix: string, tools: TurnRequest["allowed_tools"], deadlineMs = 15_000): TurnRequest {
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
    deadline_ms: deadlineMs,
  };
}

function stopProvider(summary = "ok"): LLMProvider {
  return {
    providerId: "anthropic",
    hostKey: "r35-01-bracket.local",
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

function makePiRuntime(provider: LLMProvider, secrets: SecretProvider, clock: MonotonicClock, maxSteps: number) {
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

function makeScriptedRuntime(secrets: SecretProvider, clock: MonotonicClock) {
  return AgentRuntimeFactory.create("scripted", {
    script: {
      script_version: 1,
      phases: {
        classify: [
          { steps: [{ tool_calls: [{ name: "classify", arguments: { size: "small", reason: `saw ${LEAK}` } }] }] },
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
}

// Synchronous busy-wait that blocks the event loop so the deadline timer CANNOT fire during the read.
function busyWaitMs(ms: number): void {
  const shared = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(shared, 0, 0, ms);
}

describe("R35-01 (A1 #1 + A2 #1 + A1 #2 + A2 #2): bracketed fixed-point delivery gate", () => {
  it("(a) pi sync: a busy-wait inside the FINAL sync confirm read crosses the deadline (timer blocked) -> 0 events, aborted(turn_timeout)", async () => {
    // Real monotonic clock + short turn deadline. The final tool_called confirm read (read #11 in the
    // stable sync interleaving) busy-waits past deadlineAt while the setTimeout cannot run. A gate that
    // only re-checks the abort flag after that read still delivers the event; the trusted monotonic
    // elapsed check across the final snapshot must stop with 0 deliveries.
    const FINAL_READ = 11;
    let reads = 0;
    const clock: MonotonicClock = { now: () => performance.now() };
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => {
        reads += 1;
        if (reads === FINAL_READ) busyWaitMs(1300);
        return [];
      },
    };
    const rt = makePiRuntime(stopProvider(), secrets, clock, 1);
    await rt.start();
    const events: TurnEvent[] = [];
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("351A", ["stop"], 1200),
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          events.push(ev);
        },
      });
      expect(reads, "the crossing final confirm read executed").toBeGreaterThanOrEqual(FINAL_READ);
      expect(events.length, `reads=${reads} kind=${res.kind} 0 late events`).toBe(0);
      expect(res.kind, `reads=${reads}`).toBe("aborted");
      if (res.kind === "aborted") {
        expect(res.abort_reason).toBe("turn_timeout");
      }
    } finally {
      await rt.dispose();
    }
  });

  it("(b) pi sync: injected clock advance on snap0 (the first bracket confirm read) -> aborted(turn_timeout), 0 events", async () => {
    // The first bracket snapshot read (read #10) advances the injected clock past deadlineAt; the t1
    // sample immediately after snap0 must close the gate (0 deliveries). Regression guard for the
    // bracket's post-snap0 deadline sample.
    const CROSS_READ = 10;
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
        if (reads === CROSS_READ) crossPrev = opLog[opLog.length - 1] ?? "";
        opLog.push("R");
        if (reads >= CROSS_READ) crossed = true;
        return [];
      },
    };
    const rt = makePiRuntime(stopProvider(), secrets, clock, 1);
    await rt.start();
    const events: TurnEvent[] = [];
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("351B", ["stop"]),
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          events.push(ev);
        },
      });
      expect(res.kind, `reads=${reads} samples=${samples} log=${opLog.join("")}`).toBe("aborted");
      if (res.kind === "aborted") {
        expect(res.abort_reason).toBe("turn_timeout");
      }
      expect(events.length, "0 late events").toBe(0);
      expect(crossPrev, "crossing snap0 read follows a clock sample").toBe("S");
    } finally {
      await rt.dispose();
    }
  });

  it("(c) pi async: a secret rotated during the FINAL delivery clock sample is never delivered unredacted", async () => {
    // Always-async SecretProvider; the injected clock arms a rotation at the final decision delivery
    // sample (#55 in the stable async interleaving). A gate that delivers right after that sample
    // without re-reading the snapshot leaks the stale Decision; the bracket re-reads snap1 AFTER t1
    // (zero clock calls after snap1) so the rotation re-sanitizes or fails closed.
    const ROTATE_SAMPLE = 55;
    let samples = 0;
    let reads = 0;
    let armed = false;
    const clock: MonotonicClock = {
      now: () => {
        samples += 1;
        if (samples >= ROTATE_SAMPLE) armed = true;
        return samples * 10;
      },
    };
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => {
        reads += 1;
        const snapshot = armed ? [LEAK] : [];
        return Promise.resolve(snapshot);
      },
    };
    const rt = makePiRuntime(stopProvider(`saw ${LEAK}`), secrets, clock, 1);
    await rt.start();
    const events: TurnEvent[] = [];
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("351C", ["stop"]),
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          events.push(ev);
        },
      });
      expect(samples, "the rotation sample was reached").toBeGreaterThanOrEqual(ROTATE_SAMPLE);
      // The rotation lands on the FINAL delivery sample; events emitted earlier legitimately predate the
      // secret. The delivery fixed point must never deliver the final Decision/preview unredacted.
      expect(JSON.stringify(res).includes(LEAK), `samples=${samples} reads=${reads} kind=${res.kind}`).toBe(false);
      // Non-vacuous: the turn reached a sanitized Decision or a fail-closed terminal, never a raw leak.
      if (res.kind === "decision") {
        expect(JSON.stringify(res)).toContain(REDACTED);
      } else {
        expect(["failed", "aborted"]).toContain(res.kind);
      }
    } finally {
      await rt.dispose();
    }
  });

  it("(d) scripted: a secret rotated during the outer finalGate clock sample is never delivered unredacted", async () => {
    vi.stubEnv("NODE_ENV", "test");
    // The outer scripted gate samples its final clock (#64 in the stable interleaving) AFTER the last
    // recheck read and then returns the inner result. A rotation during that final sample must be
    // re-verified (zero clock calls afterwards) so a tainted Decision/preview fails closed.
    const ROTATE_SAMPLE = 64;
    let samples = 0;
    let reads = 0;
    let armed = false;
    const clock: MonotonicClock = {
      now: () => {
        samples += 1;
        if (samples >= ROTATE_SAMPLE) armed = true;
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
    const rt = makeScriptedRuntime(secrets, clock);
    await rt.start();
    const events: TurnEvent[] = [];
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("351D", ["classify", "stop"]),
        phase: "classify",
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          events.push(ev);
        },
      });
      expect(samples, "the outer finalGate sample was reached").toBeGreaterThanOrEqual(ROTATE_SAMPLE);
      // Inner events emitted before the outer finalGate rotation legitimately predate the secret; the
      // outer gate must never return the inner Decision/preview unredacted after the final sample.
      expect(JSON.stringify(res).includes(LEAK), `samples=${samples} reads=${reads} kind=${res.kind}`).toBe(false);
      if (res.kind === "decision") {
        expect(JSON.stringify(res)).toContain(REDACTED);
      } else {
        expect(["failed", "aborted"]).toContain(res.kind);
      }
    } finally {
      await rt.dispose();
    }
  });

  it("(e) regression: a stable sync SecretProvider delivers a clean Decision", async () => {
    const clock: MonotonicClock = { now: () => performance.now() };
    const secrets: SecretProvider = { get: () => undefined, allValues: () => [] };
    const rt = makePiRuntime(stopProvider(), secrets, clock, 1);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("351E", ["stop"]),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(res.kind).toBe("decision");
    } finally {
      await rt.dispose();
    }
  });

  it("(f) regression: a stable always-async SecretProvider under an advancing clock delivers a Decision", async () => {
    const clock: MonotonicClock = { now: () => performance.now() };
    const secrets: SecretProvider = { get: () => undefined, allValues: () => Promise.resolve([]) };
    const rt = makePiRuntime(stopProvider(), secrets, clock, 1);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("351F", ["stop"]),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(res.kind).toBe("decision");
    } finally {
      await rt.dispose();
    }
  });
});
