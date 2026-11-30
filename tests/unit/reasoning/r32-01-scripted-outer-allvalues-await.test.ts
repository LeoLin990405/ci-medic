import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  type GoalView,
  type Logger,
  type MonotonicClock,
  type SecretProvider,
  type TurnRequest,
} from "../../../src/reasoning/index.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const TURN_OUTER = "turn_01ARZ3NDEKTSV4RRFFQ69G32A";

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

function secretsHangOnOuterFinalize(): { secrets: SecretProvider; armHang: () => void } {
  // R33-06: hang strictly AFTER the inner runtime has returned its Decision. The inner pi runtime
  // performs the first 20 allValues() reads for this single-decision script; the outer finalize reads
  // next, so only reads > 20 hang. This proves the OUTER await/kill/deadline/dispose gates, not the
  // inner ones (arming on tool_returned would hang the inner final verification first).
  let reads = 0;
  const secrets: SecretProvider = {
    get: () => undefined,
    allValues: () => {
      reads += 1;
      if (reads > 20) return new Promise<string[]>(() => {});
      return [];
    },
  };
  return { secrets, armHang: () => {} };
}

function makeScriptedRt(secrets: SecretProvider, clock: MonotonicClock) {
  return AgentRuntimeFactory.create("scripted", {
    script: {
      script_version: 1,
      phases: {
        classify: [
          {
            steps: [{ tool_calls: [{ name: "classify", arguments: { size: "small", reason: "r32" } }] }],
          },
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

const turnBase: TurnRequest = {
  goal_id: GOAL_A,
  turn_id: TURN_OUTER,
  phase: "classify",
  attempt: 1,
  awaiting_seq: 1,
  allowed_tools: ["classify", "stop"],
  context: { prompt_version: "p1", system: "SYS", user: "USR" },
  budget_remaining_tokens: 100000,
  deadline_ms: 15_000,
};

describe("R32-01 (A1 #1 + A2 #1): await outer secret verification inside try/finally", () => {
  it("(a) kill resolves while final outer allValues() hangs; preserves non-zero usage; 0 decision", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const { secrets, armHang } = secretsHangOnOuterFinalize();
    const clock: MonotonicClock = { now: () => performance.now() };
    const rt = makeScriptedRt(secrets, clock);
    await rt.start();
    const ac = new AbortController();
    try {
      const runPromise = rt.runtime.runTurn({
        ...turnBase,
        signal: ac.signal,
        onEvent: async (ev) => {
          if (ev.kind === "tool_returned" && ev.tool === "classify") armHang();
        },
      });
      await new Promise((r) => setTimeout(r, 40));
      ac.abort("kill");
      const res = await Promise.race([
        runPromise,
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), 2500)),
      ]);
      expect(res.kind).toBe("aborted");
      if (res.kind === "aborted") expect(res.abort_reason).toBe("kill");
      if (res.kind !== "decision") {
        expect(res.usage.input_tokens + res.usage.output_tokens).toBeGreaterThan(0);
      }
      expect(JSON.stringify(res)).not.toContain('"kind":"decision"');
    } finally {
      await rt.dispose();
    }
  });

  it("(b) duplicate turn_id rejected while first turn hangs on final outer allValues()", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const { secrets, armHang } = secretsHangOnOuterFinalize();
    const clock: MonotonicClock = { now: () => performance.now() };
    const rt = makeScriptedRt(secrets, clock);
    await rt.start();
    try {
      const first = rt.runtime.runTurn({
        ...turnBase,
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          if (ev.kind === "tool_returned" && ev.tool === "classify") armHang();
        },
      });
      await new Promise((r) => setTimeout(r, 50));
      const second = await rt.runtime.runTurn({
        ...turnBase,
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(second.kind).toBe("aborted");
      first.catch(() => {});
    } finally {
      await rt.dispose();
    }
  });

  it("(c) turn deadline resolves while final outer allValues() hangs", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const { secrets, armHang } = secretsHangOnOuterFinalize();
    let now = 0;
    const clock: MonotonicClock = { now: () => now };
    const rt = makeScriptedRt(secrets, clock);
    await rt.start();
    try {
      const runPromise = rt.runtime.runTurn({
        ...turnBase,
        turn_id: "turn_01ARZ3NDEKTSV4RRFFQ69G32D",
        deadline_ms: 1200,
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          if (ev.kind === "tool_returned" && ev.tool === "classify") {
            armHang();
            now = 5000;
          }
        },
      });
      const res = await Promise.race([
        runPromise,
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), 3000)),
      ]);
      expect(res.kind).toBe("aborted");
      if (res.kind === "aborted") expect(res.abort_reason).toBe("turn_timeout");
    } finally {
      await rt.dispose();
    }
  });

  it("(d) dispose() resolves while final outer allValues() hangs", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const { secrets, armHang } = secretsHangOnOuterFinalize();
    const clock: MonotonicClock = { now: () => performance.now() };
    const rt = makeScriptedRt(secrets, clock);
    await rt.start();
    try {
      const runPromise = rt.runtime.runTurn({
        ...turnBase,
        turn_id: "turn_01ARZ3NDEKTSV4RRFFQ69G32E",
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          if (ev.kind === "tool_returned" && ev.tool === "classify") armHang();
        },
      });
      await new Promise((r) => setTimeout(r, 40));
      await rt.dispose();
      const res = await Promise.race([
        runPromise,
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), 2500)),
      ]);
      expect(res.kind).toBe("aborted");
      if (res.kind === "aborted") expect(res.abort_reason).toBe("shutdown");
    } finally {
      await rt.dispose();
    }
  });

  it("(e) non-abort rejection of final outer allValues() returns failed(adapter_internal_error)", async () => {
    vi.stubEnv("NODE_ENV", "test");
    // R33-06: reject strictly at the outer finalize read (reads > 20), after the inner Decision.
    let reads = 0;
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => {
        reads += 1;
        if (reads > 20) return Promise.reject(new Error("outer_allvalues_reject"));
        return [];
      },
    };
    const clock: MonotonicClock = { now: () => performance.now() };
    const rt = makeScriptedRt(secrets, clock);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...turnBase,
        turn_id: "turn_01ARZ3NDEKTSV4RRFFQ69G32C",
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(res.kind).toBe("failed");
      if (res.kind === "failed") {
        expect(res.failure).toBe("llm_unavailable");
        expect(res.detail).toBe("adapter_internal_error");
        expect(res.usage.input_tokens + res.usage.output_tokens).toBeGreaterThan(0);
      }
    } finally {
      await rt.dispose();
    }
  });
});