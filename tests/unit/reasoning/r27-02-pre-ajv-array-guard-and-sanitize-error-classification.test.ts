import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  MAX_TOOL_RESULT_BYTES,
  validateDecisionCall,
  type BuiltContext,
  type GoalView,
  type LLMCallOptions,
  type LLMProvider,
  type LLMRequestPayload,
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

function makeGoalView(goalId: string): GoalView {
  return {
    async getGoal() {
      return {
        goal_id: goalId,
        tenant_id: "default",
        fixture: "fix-math",
        scenario: "s1",
        origin: "fixture",
        state: "dispatch",
        objective: "fix test",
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

function makeTurnReq(
  goalId: string,
  turnSuffix: string,
  allowedTools: TurnRequest["allowed_tools"],
  deadlineMs = 10_000,
): TurnRequest {
  const context: BuiltContext = {
    prompt_version: "p1",
    system: "SYS",
    user: "ordinary prompt",
  };
  return {
    goal_id: goalId,
    turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${turnSuffix}`,
    phase: "dispatch",
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: allowedTools,
    context,
    budget_remaining_tokens: 100000,
    deadline_ms: deadlineMs,
  };
}

describe("R27-02 (A2 Imp #1 + A1 Imp #2): pre-Ajv oversized array guard and R31 structured sanitization error classification", () => {
  it("rejects oversized decision arrays (dispatch.scope_globs, submit_plan.steps[0].depends_on, finish.evidence) before Ajv in < 25 ms", () => {
    // 450,000 invalid integers => ~900,031-byte JSON (< 1 MiB provider cap).
    // Invoking C1 Ajv (`allErrors: true`) + branch re-run synchronously collects 900,000 errors!
    const hugeInvalidDispatch = {
      objective: "fix build",
      scope_globs: Array.from({ length: 450_000 }, () => 1),
    };
    const jsonBytes = Buffer.byteLength(JSON.stringify(hugeInvalidDispatch), "utf8");
    expect(jsonBytes).toBeGreaterThan(850_000);
    expect(jsonBytes).toBeLessThan(1024 * 1024);

    const tDirectStart = performance.now();
    const directRes = validateDecisionCall("dispatch", hugeInvalidDispatch, []);
    const directMs = performance.now() - tDirectStart;
    expect(directMs, `direct oversized array rejection took ${directMs.toFixed(1)}ms`).toBeLessThan(25);
    expect(directRes.ok).toBe(false);
    if (!directRes.ok) {
      expect(directRes.errorText).toBe("invalid_arguments: /args/scope_globs maxItems");
    }

    const nestedSubmitPlan = {
      steps: [
        {
          id: "s1",
          objective: "step 1",
          depends_on: Array.from({ length: 400_000 }, () => 1),
          scope_globs: ["src/**"],
          acceptance: "passes",
        },
      ],
    };
    const tNestedStart = performance.now();
    const nestedRes = validateDecisionCall("submit_plan", nestedSubmitPlan, []);
    const nestedMs = performance.now() - tNestedStart;
    expect(nestedMs, `nested oversized array rejection took ${nestedMs.toFixed(1)}ms`).toBeLessThan(25);
    expect(nestedRes.ok).toBe(false);
    if (!nestedRes.ok) {
      expect(nestedRes.errorText).toBe("invalid_arguments: /args/steps/0/depends_on maxItems");
    }

    const hugeFinish = {
      outcome: "fixed",
      summary: "done",
      evidence: Array.from({ length: 400_000 }, () => 1),
    };
    const tFinishStart = performance.now();
    const finishRes = validateDecisionCall("finish", hugeFinish, []);
    const finishMs = performance.now() - tFinishStart;
    expect(finishMs, `finish oversized array rejection took ${finishMs.toFixed(1)}ms`).toBeLessThan(25);
    expect(finishRes.ok).toBe(false);
    if (!finishRes.ok) {
      expect(finishRes.errorText).toBe("invalid_arguments: /args/evidence maxItems");
    }
  });

  it("rejects a 450,000-item dense-invalid dispatch.scope_globs array in actual runTurn without stalling a 20 ms kill timer and recovers fast on step 2", async () => {
    const hugeInvalidDispatch = {
      objective: "fix build",
      scope_globs: Array.from({ length: 450_000 }, () => 1),
    };

    // 1. End-to-end actual runTurn with 450,000-item dense-invalid dispatch.scope_globs:
    //    rejects fast in step 1, never stalls a 20 ms kill timer when killed right after delivery,
    //    and returns aborted/kill in < 250 ms.
    let deliveredAtMs = -1;
    let killTimerFiredAtMs = -1;
    const ac = new AbortController();
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let step = 0;

    const killProvider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r27-02-array-kill.local",
      model: "claude-test",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 2048,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 30000,
      requiresApiKey: false,
      countInputTokens: async () => ({ ok: true, input_tokens: 50 }),
      stream: async (_payload, optsOrSignal) => {
        step += 1;
        const sig = optsOrSignal instanceof AbortSignal ? optsOrSignal : (optsOrSignal as LLMCallOptions).signal;
        if (step === 1) {
          deliveredAtMs = performance.now();
          killTimer = setTimeout(() => {
            killTimerFiredAtMs = performance.now() - deliveredAtMs;
            ac.abort("kill");
          }, 20);
          return {
            ok: true,
            text: "",
            tool_calls: [{ id: "tc_arr_kill", name: "dispatch", raw_arguments: hugeInvalidDispatch }],
            usage: { input_tokens: 50, output_tokens: 15 },
            usage_present: true,
            stop_reason: "tool_use",
          };
        }
        // Step 2 waits on abort signal so kill fires cleanly.
        await new Promise<void>((resolve) => {
          if (sig.aborted) {
            resolve();
            return;
          }
          sig.addEventListener("abort", () => resolve(), { once: true });
        });
        return { ok: false, error_kind: "aborted", wire_sent: true };
      },
    };

    const clock: MonotonicClock = { now: () => performance.now() };
    const secrets: SecretProvider = { get: () => undefined, allValues: () => [] };
    const rtKill = AgentRuntimeFactory.create("pi", {
      provider: killProvider,
      goalView: makeGoalView(GOAL_A),
      breakers: new BreakerRegistry(clock),
      clock,
      secrets,
      logger: makeLogger(),
      max_steps: 2,
    });
    await rtKill.start();
    const killEvents: TurnEvent[] = [];
    try {
      const res = await rtKill.runtime.runTurn({
        ...makeTurnReq(GOAL_A, "72K1", ["dispatch", "stop"], 10_000),
        signal: ac.signal,
        onEvent: async (ev) => {
          killEvents.push(ev);
        },
      });
      const returnMs = performance.now() - deliveredAtMs;

      expect(killTimerFiredAtMs, `20ms kill timer stalled to ${killTimerFiredAtMs.toFixed(1)}ms`).toBeGreaterThanOrEqual(0);
      expect(killTimerFiredAtMs, `20ms kill timer stalled to ${killTimerFiredAtMs.toFixed(1)}ms`).toBeLessThan(100);
      expect(returnMs, `runTurn returned in ${returnMs.toFixed(1)}ms`).toBeLessThan(250);
      expect(res.kind).toBe("aborted");
      if (res.kind === "aborted") {
        expect(res.abort_reason).toBe("kill");
      }
      const retEv = killEvents.find((e) => e.kind === "tool_returned");
      if (retEv && retEv.kind === "tool_returned") {
        expect(retEv.ok).toBe(false);
        expect(retEv.preview).toContain("invalid_arguments: /args/scope_globs maxItems");
      }
    } finally {
      if (killTimer !== undefined) clearTimeout(killTimer);
      await rtKill.dispose();
    }

    // 3. End-to-end actual runTurn without kill recovers cleanly on step 2 with fast bounded rejection.
    const countedPayloads: Array<Omit<LLMRequestPayload, "max_tokens">> = [];
    let recStep = 0;
    let step1DeliveredAt = 0;
    let step1ReturnedAt = 0;
    const recoverProvider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r27-02-array-rec.local",
      model: "claude-test",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 2048,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 30000,
      requiresApiKey: false,
      countInputTokens: async (payload) => {
        countedPayloads.push(payload);
        return { ok: true, input_tokens: 50 };
      },
      stream: async () => {
        recStep += 1;
        if (recStep === 1) {
          step1DeliveredAt = performance.now();
          return {
            ok: true,
            text: "",
            tool_calls: [{ id: "tc_arr_rec", name: "dispatch", raw_arguments: hugeInvalidDispatch }],
            usage: { input_tokens: 50, output_tokens: 15 },
            usage_present: true,
            stop_reason: "tool_use",
          };
        }
        return {
          ok: true,
          text: "",
          tool_calls: [{ id: "tc_stop_ok", name: "stop", raw_arguments: { reason_code: "bad_input", summary: "ok" } }],
          usage: { input_tokens: 60, output_tokens: 15 },
          usage_present: true,
          stop_reason: "tool_use",
        };
      },
    };
    const rtRec = AgentRuntimeFactory.create("pi", {
      provider: recoverProvider,
      goalView: makeGoalView(GOAL_A),
      breakers: new BreakerRegistry(clock),
      clock,
      secrets,
      logger: makeLogger(),
      max_steps: 2,
    });
    await rtRec.start();
    try {
      const res = await rtRec.runtime.runTurn({
        ...makeTurnReq(GOAL_A, "72R1", ["dispatch", "stop"], 10_000),
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          if (ev.kind === "tool_returned" && step1ReturnedAt === 0) {
            step1ReturnedAt = performance.now();
          }
        },
      });
      expect(res.kind).toBe("decision");
      expect(step1ReturnedAt - step1DeliveredAt, `step-1 rejection took ${(step1ReturnedAt - step1DeliveredAt).toFixed(1)}ms`).toBeLessThan(100);
      const step2Results = countedPayloads[1]!.messages.filter((m) => m.role === "tool_result");
      expect(step2Results.length).toBe(1);
      expect(step2Results[0]!.content).toBe("invalid_arguments: /args/scope_globs maxItems");
      expect(Buffer.byteLength(step2Results[0]!.content, "utf8")).toBeLessThanOrEqual(MAX_TOOL_RESULT_BYTES);
    } finally {
      await rtRec.dispose();
    }
  });

  it("maps non-cancellation internal sanitization failures to failed/llm_unavailable/adapter_internal_error (R31) instead of aborted/turn_timeout", async () => {
    const clock: MonotonicClock = { now: () => performance.now() };
    const secrets: SecretProvider = { get: () => undefined, allValues: () => [] };

    // Case A: Non-cancellation internal error during message_end decision validation/sanitization.
    {
      const throwingDecisionArgs: Record<string, unknown> = { scope_globs: ["src/**"] };
      Object.defineProperty(throwingDecisionArgs, "objective", {
        enumerable: true,
        get() {
          throw new Error("injected_decision_sanitize_internal_error");
        },
      });
      let countCalls = 0;
      let streamCalls = 0;
      const provider: LLMProvider = {
        providerId: "anthropic",
        hostKey: "r27-02-err-a.local",
        model: "claude-test",
        maxOutputTokens: 2048,
        marginPct: 10,
        marginAbs: 512,
        guardTokens: 2048,
        countTimeoutMs: 5000,
        attemptTimeoutMs: 30000,
        requiresApiKey: false,
        countInputTokens: async () => {
          countCalls += 1;
          return { ok: true, input_tokens: 40 };
        },
        stream: async () => {
          streamCalls += 1;
          return {
            ok: true,
            text: "",
            tool_calls: [{ id: "tc_boom_dec", name: "dispatch", raw_arguments: throwingDecisionArgs }],
            usage: { input_tokens: 40, output_tokens: 10 },
            usage_present: true,
            stop_reason: "tool_use",
          };
        },
      };
      const rt = AgentRuntimeFactory.create("pi", {
        provider,
        goalView: makeGoalView(GOAL_A),
        breakers: new BreakerRegistry(clock),
        clock,
        secrets,
        logger: makeLogger(),
        max_steps: 2,
      });
      await rt.start();
      try {
        const ac = new AbortController();
        const res = await rt.runtime.runTurn({
          ...makeTurnReq(GOAL_A, "72EA", ["dispatch", "stop"], 10_000),
          signal: ac.signal,
          onEvent: async () => {},
        });
        expect(ac.signal.aborted).toBe(false);
        expect(countCalls).toBe(1);
        expect(streamCalls).toBe(1);
        expect(res.kind).toBe("failed");
        if (res.kind === "failed") {
          expect(res.failure).toBe("llm_unavailable");
          expect(res.detail).toBe("adapter_internal_error");
        }
      } finally {
        await rt.dispose();
      }
    }

    // Case B: Non-cancellation internal error during tool_execution_start preview sanitization.
    {
      const throwingReadOnlyArgs: Record<string, unknown> = {};
      Object.defineProperty(throwingReadOnlyArgs, "task_id", {
        enumerable: true,
        get() {
          throw new Error("injected_preview_sanitize_internal_error");
        },
      });
      let countCalls = 0;
      let streamCalls = 0;
      const provider: LLMProvider = {
        providerId: "anthropic",
        hostKey: "r27-02-err-b.local",
        model: "claude-test",
        maxOutputTokens: 2048,
        marginPct: 10,
        marginAbs: 512,
        guardTokens: 2048,
        countTimeoutMs: 5000,
        attemptTimeoutMs: 30000,
        requiresApiKey: false,
        countInputTokens: async () => {
          countCalls += 1;
          return { ok: true, input_tokens: 40 };
        },
        stream: async () => {
          streamCalls += 1;
          return {
            ok: true,
            text: "",
            tool_calls: [{ id: "tc_boom_ro", name: "get_task_result", raw_arguments: throwingReadOnlyArgs }],
            usage: { input_tokens: 40, output_tokens: 10 },
            usage_present: true,
            stop_reason: "tool_use",
          };
        },
      };
      const rt = AgentRuntimeFactory.create("pi", {
        provider,
        goalView: makeGoalView(GOAL_A),
        breakers: new BreakerRegistry(clock),
        clock,
        secrets,
        logger: makeLogger(),
        max_steps: 2,
      });
      await rt.start();
      try {
        const ac = new AbortController();
        const res = await rt.runtime.runTurn({
          ...makeTurnReq(GOAL_A, "72EB", ["stop"], 10_000),
          signal: ac.signal,
          onEvent: async () => {},
        });
        expect(ac.signal.aborted).toBe(false);
        expect(countCalls).toBe(1);
        expect(streamCalls).toBe(1);
        expect(res.kind).toBe("failed");
        if (res.kind === "failed") {
          expect(res.failure).toBe("llm_unavailable");
          expect(res.detail).toBe("adapter_internal_error");
        }
      } finally {
        await rt.dispose();
      }
    }

    // Case C: Non-cancellation internal error during step-2 prepareRequest replay sanitization.
    {
      let reads = 0;
      const throwingOnReplayArgs: Record<string, unknown> = {};
      Object.defineProperty(throwingOnReplayArgs, "task_id", {
        enumerable: true,
        get() {
          reads += 1;
          // Succeed during step-1 preview + tool execution, then throw during step-2 replay projection.
          if (reads >= 3) {
            throw new Error("injected_replay_sanitize_internal_error");
          }
          return "t_01ARZ3NDEKTSV4RRFFQ69G5FBW";
        },
      });
      let countCalls = 0;
      let streamCalls = 0;
      const provider: LLMProvider = {
        providerId: "anthropic",
        hostKey: "r27-02-err-c.local",
        model: "claude-test",
        maxOutputTokens: 2048,
        marginPct: 10,
        marginAbs: 512,
        guardTokens: 2048,
        countTimeoutMs: 5000,
        attemptTimeoutMs: 30000,
        requiresApiKey: false,
        countInputTokens: async () => {
          countCalls += 1;
          return { ok: true, input_tokens: 40 };
        },
        stream: async () => {
          streamCalls += 1;
          return {
            ok: true,
            text: "",
            tool_calls: [{ id: "tc_boom_rpl", name: "get_task_result", raw_arguments: throwingOnReplayArgs }],
            usage: { input_tokens: 40, output_tokens: 10 },
            usage_present: true,
            stop_reason: "tool_use",
          };
        },
      };
      const rt = AgentRuntimeFactory.create("pi", {
        provider,
        goalView: makeGoalView(GOAL_A),
        breakers: new BreakerRegistry(clock),
        clock,
        secrets,
        logger: makeLogger(),
        max_steps: 2,
      });
      await rt.start();
      try {
        const ac = new AbortController();
        const res = await rt.runtime.runTurn({
          ...makeTurnReq(GOAL_A, "72EC", ["stop"], 10_000),
          signal: ac.signal,
          onEvent: async () => {},
        });
        expect(ac.signal.aborted).toBe(false);
        expect(countCalls).toBe(1);
        expect(streamCalls).toBe(1);
        expect(res.kind).toBe("failed");
        if (res.kind === "failed") {
          expect(res.failure).toBe("llm_unavailable");
          expect(res.detail).toBe("adapter_internal_error");
        }
      } finally {
        await rt.dispose();
      }
    }
  });
});
