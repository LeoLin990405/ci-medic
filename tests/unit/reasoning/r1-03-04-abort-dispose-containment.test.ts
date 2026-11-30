import {
  mkdtempSync,
  rmSync,
  writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach,
  describe,
  expect,
  it } from "vitest";
import {
  BreakerRegistry,
  type BuiltContext,
  type GoalView,
  type LLMProvider,
  type Logger,
  type MonotonicClock,
  type TurnEvent,
  type TurnRequest,
  } from "../../../src/reasoning/index.js";
import { createPiAgentRuntime,
  createScriptedAgentRuntime,
} from "../../../src/reasoning/testing.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const TURN_1 = "turn_01ARZ3NDEKTSV4RRFFQ69G5FA1";
const TURN_2 = "turn_01ARZ3NDEKTSV4RRFFQ69G5FA2";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "c5-r1-03-"));
  tempDirs.push(d);
  return d;
}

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
        state: "classify",
        objective: "fix",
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

function makeTurnReq(overrides: Partial<TurnRequest> = {}): TurnRequest {
  const context: BuiltContext = {
    prompt_version: "p1",
    system: "SYS",
    user: "USR",
  };
  return {
    goal_id: GOAL_A,
    turn_id: TURN_1,
    phase: "classify",
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: ["classify", "stop"],
    context,
    budget_remaining_tokens: 100000,
    deadline_ms: 30000,
    ...overrides,
  };
}

function makeFakeClock(initial = 1000): { clock: MonotonicClock; advance(ms: number): void } {
  let now = initial;
  return {
    clock: { now: () => now },
    advance(ms: number) {
      now += ms;
    },
  };
}

describe("R1-03 (A1#3/A2-C4): fast abort/kill/dispose racing and scripted lookup cancellation", () => {
  it("resolves kill within C5-TURN-04 < 1000ms (< 900ms) even when an in-flight provider ignores AbortSignal for 1500ms", async () => {
    const events: TurnEvent[] = [];
    const ignoringProvider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "slow-ignore",
      model: "claude",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 2048,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 60000,
      requiresApiKey: false,
      async countInputTokens() {
        return { ok: true, input_tokens: 50 };
      },
      async stream() {
        // Deliberately ignores opts.signal for 1500ms (reproduces auditor 1,352ms probe!)
        await new Promise((r) => setTimeout(r, 1500));
        return {
          ok: true,
          text: "",
          tool_calls: [{ id: "late", name: "classify", raw_arguments: { size: "small", reason: "late" } }],
          usage: { input_tokens: 50, output_tokens: 10 },
          stop_reason: "tool_use",
        };
      },
    };

    const rt = createPiAgentRuntime({
      provider: ignoringProvider,
      goalView: makeGoalView(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
    });

    const ac = new AbortController();
    const t0 = performance.now();
    setTimeout(() => ac.abort("kill"), 30);
    const res = await rt.runTurn({
      ...makeTurnReq(),
      signal: ac.signal,
      onEvent: async (e) => {
        events.push(e);
      },
    });
    const elapsedMs = performance.now() - t0;

    expect(res).toEqual({
      kind: "aborted",
      abort_reason: "kill",
      usage: { input_tokens: 562, output_tokens: 2048 },
    });
    expect(elapsedMs).toBeLessThan(900);
    expect(events).toHaveLength(0);
  });

  it("preserves abort_reason='shutdown' when dispose() cancels a pending onEvent sink (never misclassified as event_sink_failed)", async () => {
    const provider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "dispose-sink",
      model: "claude",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 2048,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 60000,
      requiresApiKey: false,
      async countInputTokens() {
        return { ok: true, input_tokens: 50 };
      },
      async stream() {
        return {
          ok: true,
          text: "",
          tool_calls: [{ id: "p1", name: "classify", raw_arguments: { size: "small", reason: "ok" } }],
          usage: { input_tokens: 50, output_tokens: 5 },
          stop_reason: "tool_use",
        };
      },
    };

    const rt = createPiAgentRuntime({
      provider,
      goalView: makeGoalView(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      event_timeout_ms: 5000,
    });

    let sinkAborted = false;
    const pending = rt.runTurn({
      ...makeTurnReq(),
      signal: new AbortController().signal,
      onEvent: async (_ev, sinkSignal) => {
        setTimeout(() => void rt.dispose(), 20);
        await new Promise<void>((_resolve, reject) => {
          sinkSignal.addEventListener("abort", () => {
            sinkAborted = true;
            reject(new Error("sink aborted"));
          });
        });
      },
    });

    const res = await pending;
    expect(sinkAborted).toBe(true);
    expect(res.kind).toBe("aborted");
    if (res.kind === "aborted") {
      expect(res.abort_reason).toBe("shutdown");
    }
  });

  it("aborts scripted runtime immediately during hanging turnIndex lookup on kill, deadline_ms, and dispose (never script_exhausted)", async () => {
    const dir = makeTempDir();
    const scriptPath = join(dir, "s.json");
    writeFileSync(
      scriptPath,
      JSON.stringify({
        script_version: 1,
        phases: {
          classify: [{ steps: [{ tool_calls: [{ name: "classify", arguments: { size: "small", reason: "ok" } }] }] }],
        },
      }),
    );

    const makeSlowScripted = () =>
      createScriptedAgentRuntime({
        script_path: scriptPath,
        turnIndex: {
          async countTurnsStartedBefore() {
            // Deliberately ignores signal for 1500ms
            await new Promise((r) => setTimeout(r, 1500));
            return 0;
          },
          async targetOf() {
            await new Promise((r) => setTimeout(r, 1500));
            return { origin: "fixture", fixture: "f", scenario: "s" };
          },
        },
        goalView: makeGoalView(),
        breakers: new BreakerRegistry(),
        secrets: { get: () => undefined, allValues: () => [] },
        logger: makeLogger(),
      });

    // 1. kill during index lookup -> aborted(kill) well within C5-TURN-04 (< 900ms vs 1500ms blocking mock)
    {
      const created = makeSlowScripted();
      await created.start();
      const ac = new AbortController();
      const t0 = performance.now();
      setTimeout(() => ac.abort("kill"), 30);
      const res = await created.runtime.runTurn({
        ...makeTurnReq(),
        signal: ac.signal,
        onEvent: async () => {},
      });
      expect(res).toEqual({ kind: "aborted", abort_reason: "kill", usage: { input_tokens: 0, output_tokens: 0 } });
      expect(performance.now() - t0).toBeLessThan(900);
      await created.dispose();
    }

    // 2. dispose() during index lookup -> aborted(shutdown) well within C5-TURN-04 (< 900ms vs 1500ms blocking mock)
    {
      const created = makeSlowScripted();
      await created.start();
      const t0 = performance.now();
      setTimeout(() => void created.dispose(), 30);
      const res = await created.runtime.runTurn({
        ...makeTurnReq(),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(res).toEqual({ kind: "aborted", abort_reason: "shutdown", usage: { input_tokens: 0, output_tokens: 0 } });
      expect(performance.now() - t0).toBeLessThan(900);
    }

    // 3. deadline_ms during index lookup -> aborted(turn_timeout) well within C5-TURN-04 (< 900ms vs 1500ms blocking mock)
    {
      const created = makeSlowScripted();
      await created.start();
      const t0 = performance.now();
      const res = await created.runtime.runTurn({
        ...makeTurnReq({ deadline_ms: 80 }),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(res).toEqual({
        kind: "aborted",
        abort_reason: "turn_timeout",
        usage: { input_tokens: 0, output_tokens: 0 },
      });
      expect(performance.now() - t0).toBeLessThan(900);
      await created.dispose();
    }
  });
});

describe("R1-04 (A1#4/A2-C3): provider/telemetry/secret exceptions resolve cleanly without unhandledRejection, hang, or leaks", () => {
  it("catches rejecting provider.stream() and countInputTokens(), produces 0 unhandledRejections, frees ACTIVE_TURN_IDS and half-open probe slot", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      const { clock, advance } = makeFakeClock(0);
      const breakers = new BreakerRegistry(clock);
      const key = { providerId: "anthropic", hostKey: "reject-probe" };

      // Open breaker, advance 30s so next send claims the half-open probe slot!
      for (let i = 0; i < 5; i += 1) {
        const s = breakers.tryClaimSendSlot(key);
        if (s.ok) breakers.recordFailure(key, s, "http_5xx");
      }
      advance(30_000);
      expect(breakers.getState(key)).toBe("open");

      let throwStream = true;
      const rejectingProvider: LLMProvider = {
        providerId: "anthropic",
        hostKey: "reject-probe",
        model: "claude",
        maxOutputTokens: 2048,
        marginPct: 10,
        marginAbs: 512,
        guardTokens: 2048,
        countTimeoutMs: 5000,
        attemptTimeoutMs: 60000,
        requiresApiKey: false,
        async countInputTokens() {
          return { ok: true, input_tokens: 50 };
        },
        async stream() {
          if (throwStream) {
            throw new Error("unexpected transport crash");
          }
          return {
            ok: true,
            text: "",
            tool_calls: [{ id: "ok1", name: "classify", raw_arguments: { size: "small", reason: "recovered" } }],
            usage: { input_tokens: 50, output_tokens: 5 },
            stop_reason: "tool_use",
          };
        },
      };

      const rt = createPiAgentRuntime({
        provider: rejectingProvider,
        goalView: makeGoalView(),
        breakers,
        secrets: { get: () => undefined, allValues: () => [] },
        logger: makeLogger(),
        clock,
      });

      const res1 = await rt.runTurn({
        ...makeTurnReq({ turn_id: TURN_1, deadline_ms: 2000 }),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(res1).toEqual({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "adapter_internal_error",
        invalid_args_preview: null,
        usage: { input_tokens: 562, output_tokens: 2048 },
      });

      // Half-open probe slot AND ACTIVE_TURN_IDS must BOTH have been released!
      throwStream = false;
      const res2 = await rt.runTurn({
        ...makeTurnReq({ turn_id: TURN_1, deadline_ms: 2000 }),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(res2.kind).toBe("decision");

      // Also test countInputTokens throwing + secrets.allValues() throwing -> clean adapter_internal_error & no ACTIVE_TURN_IDS leak
      const throwingCountProvider: LLMProvider = {
        ...rejectingProvider,
        async countInputTokens() {
          throw new Error("count exploded");
        },
      };
      const rtCount = createPiAgentRuntime({
        provider: throwingCountProvider,
        goalView: makeGoalView(),
        breakers: new BreakerRegistry(clock),
        secrets: { get: () => undefined, allValues: () => [] },
        logger: makeLogger(),
        clock,
      });
      const resCount = await rtCount.runTurn({
        ...makeTurnReq({ turn_id: TURN_2, deadline_ms: 2000 }),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(resCount).toMatchObject({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "adapter_internal_error",
      });

      const rtBadSecrets = createPiAgentRuntime({
        provider: rejectingProvider,
        goalView: makeGoalView(),
        breakers: new BreakerRegistry(clock),
        secrets: {
          get: () => undefined,
          allValues: () => {
            throw new Error("secrets store crashed");
          },
        },
        logger: makeLogger(),
        clock,
      });
      const resSec = await rtBadSecrets.runTurn({
        ...makeTurnReq({ turn_id: TURN_2, deadline_ms: 2000 }),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(resSec).toMatchObject({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "adapter_internal_error",
      });

      // Same TURN_2 must be free (not leaked in ACTIVE_TURN_IDS!)
      const resAfterSec = await rt.runTurn({
        ...makeTurnReq({ turn_id: TURN_2, deadline_ms: 2000 }),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(resAfterSec.kind).toBe("decision");

      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  }, 5000);
});
