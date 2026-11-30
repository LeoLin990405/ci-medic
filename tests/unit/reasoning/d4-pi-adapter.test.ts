import { describe, expect, it } from "vitest";
import { validator } from "../../../src/shared-kernel/index.js";
import {
  type BuiltContext,
  type GoalSnapshot,
  type GoalView,
  type LLMProvider,
  type LLMRequestPayload,
  type LLMStreamResult,
  type Logger,
  type TurnEvent,
  type TurnRequest,
} from "../../../src/reasoning/index.js";
import { createPiAgentRuntime, injectFault } from "../../../src/reasoning/testing.js";

const checkTurnResult = validator("ports/agent-runtime.v1.schema.json#/$defs/TurnResult");
const checkTurnEvent = validator("ports/agent-runtime.v1.schema.json#/$defs/TurnEvent");

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const TURN_1 = "turn_01ARZ3NDEKTSV4RRFFQ69G5FA1";
const TURN_2 = "turn_01ARZ3NDEKTSV4RRFFQ69G5FA2";
const SHA_A = "a".repeat(64);
const PTR_A = `artifact:${SHA_A}`;

function makeLogger(): { logger: Logger; errors: Array<{ msg?: string; obj: unknown }> } {
  const errors: Array<{ msg?: string; obj: unknown }> = [];
  const logger: Logger = {
    debug() {},
    info() {},
    warn() {},
    error(obj, msg) {
      errors.push(msg === undefined ? { obj } : { obj, msg });
    },
    child() {
      return logger;
    },
    flush: async () => {},
  };
  return { logger, errors };
}

function makeGoalView(opts: { delayMs?: number; throwOnGetGoal?: boolean } = {}): {
  goalView: GoalView;
  calls: { count: number };
} {
  const calls = { count: 0 };
  const goal: GoalSnapshot = {
    goal_id: GOAL_A,
    tenant_id: "default",
    fixture: "fix-math",
    scenario: "s1",
    origin: "fixture",
    state: "classify",
    objective: "fix test",
    allowed_scope: ["src/**"],
    evidence: [PTR_A],
    budget: { max_tokens: 100000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 600 },
    spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
  };
  const goalView: GoalView = {
    async getGoal(_id, signal) {
      calls.count += 1;
      if (opts.delayMs) {
        await new Promise<void>((resolve) => setTimeout(resolve, opts.delayMs));
      }
      signal.throwIfAborted();
      if (opts.throwOnGetGoal) throw new Error("raw-db-secret /etc/shadow");
      return goal;
    },
    async listTasks() {
      calls.count += 1;
      return [];
    },
    async getTaskResult() {
      calls.count += 1;
      return null;
    },
    async readPointer() {
      calls.count += 1;
      return { source: "ci_log", lines: ["line 1", "line 2"] };
    },
    async readEvent() {
      return null;
    },
    async listEvents() {
      return [];
    },
  };
  return { goalView, calls };
}

function makeMockProvider(
  responses: Array<(payload: LLMRequestPayload, signal: AbortSignal) => Promise<LLMStreamResult> | LLMStreamResult>,
): { provider: LLMProvider; payloads: LLMRequestPayload[] } {
  const payloads: LLMRequestPayload[] = [];
  let idx = 0;
  const provider: LLMProvider = {
    providerId: "scripted",
    hostKey: "local",
    model: "faux-1",
    maxOutputTokens: 2048,
    marginPct: 10,
    marginAbs: 512,
    guardTokens: 2048,
    countTimeoutMs: 5000,
    attemptTimeoutMs: 60000,
    requiresApiKey: false,
    countsLocally: true,
    async countInputTokens() {
      return { ok: true, input_tokens: 100 };
    },
    async stream(payload, opts) {
      payloads.push(structuredClone(payload));
      const fn = responses[idx];
      idx += 1;
      if (!fn) {
        return {
          ok: true,
          text: "no more responses",
          tool_calls: [],
          usage: { input_tokens: 10, output_tokens: 5 },
          stop_reason: "stop",
        };
      }
      return fn(payload, opts.signal);
    },
  };
  return { provider, payloads };
}

function makeTurnReq(overrides: Partial<TurnRequest> = {}): TurnRequest {
  const context: BuiltContext = {
    prompt_version: "p1",
    system: "SYSTEM PROMPT VERBATIM",
    user: "USER CONTEXT VERBATIM",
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

describe("D4: pi ACL adapter and turn loop (C5-RT, C5-TURN, C5-GRD, INV-R1/R2/R5/R8)", () => {
  it("sends context verbatim, runs read-only then decision on step 3, and validates TurnResult & TurnEvents (C5-RT-02a, C5-TURN-01a)", async () => {
    const { logger } = makeLogger();
    const { goalView, calls } = makeGoalView();
    const { provider, payloads } = makeMockProvider([
      () => ({
        ok: true,
        text: "",
        tool_calls: [{ id: "prov_1", name: "get_goal", raw_arguments: {} }],
        usage: { input_tokens: 100, output_tokens: 20 },
        stop_reason: "tool_use",
      }),
      () => ({
        ok: true,
        text: "",
        tool_calls: [{ id: "prov_2", name: "read_evidence", raw_arguments: { pointer: PTR_A } }],
        usage: { input_tokens: 50, output_tokens: 5 },
        stop_reason: "tool_use",
      }),
      () => ({
        ok: true,
        text: "",
        tool_calls: [{ id: "prov_3", name: "classify", raw_arguments: { size: "small", reason: "simple fix" } }],
        usage: { input_tokens: 30, output_tokens: 3 },
        stop_reason: "tool_use",
      }),
    ]);

    const runtime = createPiAgentRuntime({
      provider,
      goalView,
      secrets: { get: () => undefined, allValues: () => [] },
      logger,
    });
    const events: TurnEvent[] = [];
    const res = await runtime.runTurn({
      ...makeTurnReq(),
      signal: new AbortController().signal,
      onEvent: async (e) => {
        expect(checkTurnEvent(e)).toEqual({ ok: true, value: e });
        events.push(e);
      },
    });

    expect(checkTurnResult(res)).toEqual({ ok: true, value: res });
    expect(res).toEqual({
      kind: "decision",
      decision: { tool: "classify", args: { size: "small", reason: "simple fix" } },
      usage: { input_tokens: 180, output_tokens: 28 },
      prompt_version: "p1",
    });
    expect(payloads).toHaveLength(3);
    expect(payloads[0]!.system).toBe("SYSTEM PROMPT VERBATIM");
    expect(payloads[0]!.messages[0]).toEqual({ role: "user", content: "USER CONTEXT VERBATIM" });
    expect(calls.count).toBe(2);
    expect(events).toHaveLength(6);
    // Outbound replay uses host-assigned ids c1_0, c2_0 (not prov_1, prov_2)
    const msg2Json = JSON.stringify(payloads[2]!.messages);
    expect(msg2Json).toContain("c1_0");
    expect(msg2Json).toContain("c2_0");
    expect(msg2Json).not.toContain("prov_1");
    expect(msg2Json).not.toContain("prov_2");
  });

  it("enforces 8 logical step cap, narrows step 8 to decision tools only, and refuses read tool on step 8 (C5-TURN-01b/c)", async () => {
    const { logger } = makeLogger();
    const { goalView, calls } = makeGoalView();
    const { provider, payloads } = makeMockProvider(
      Array.from({ length: 10 }, () => () => ({
        ok: true,
        text: "",
        tool_calls: [{ id: "p", name: "get_goal", raw_arguments: {} }],
        usage: { input_tokens: 10, output_tokens: 1 },
        stop_reason: "tool_use" as const,
      })),
    );
    const runtime = createPiAgentRuntime({
      provider,
      goalView,
      secrets: { get: () => undefined, allValues: () => [] },
      logger,
    });
    const events: TurnEvent[] = [];
    const res = await runtime.runTurn({
      ...makeTurnReq({ phase: "dispatch", allowed_tools: ["dispatch", "stop"] }),
      signal: new AbortController().signal,
      onEvent: async (e) => {
        events.push(e);
      },
    });

    expect(res).toEqual({
      kind: "failed",
      failure: "agent_step_limit",
      detail: "step_limit",
      invalid_args_preview: null,
      usage: { input_tokens: 80, output_tokens: 8 },
    });
    expect(payloads).toHaveLength(8);
    expect(calls.count).toBe(7);
    // Steps 1..7 advertise 4 read-only + 2 decision = 6 tools; step 8 advertises ONLY dispatch & stop
    expect(payloads[0]!.tools.map((t) => t.name).sort()).toEqual([
      "dispatch",
      "get_goal",
      "get_task_result",
      "list_tasks",
      "read_evidence",
      "stop",
    ]);
    expect(payloads[7]!.tools.map((t) => t.name).sort()).toEqual(["dispatch", "stop"]);
    const step8Returned = events.find((e) => e.step === 8 && e.kind === "tool_returned");
    expect(step8Returned?.ok).toBe(false);
    expect(step8Returned?.preview.startsWith("tool_not_allowed")).toBe(true);
  });

  it("blocks entire batch on multiple decisions, supports read-plus-one, text reminder, not-allowed, and raw-args rejection (C5-TURN-02a/b, INV-R1)", async () => {
    const { logger } = makeLogger();

    // 1. read-plus-two -> 0 GoalView calls, 3 tool_returned(multiple_decisions), failed(invalid_decision, multiple_decisions)
    {
      const { goalView, calls } = makeGoalView();
      const { provider, payloads } = makeMockProvider([
        () => ({
          ok: true,
          text: "",
          tool_calls: [
            { id: "p1", name: "get_goal", raw_arguments: {} },
            { id: "p2", name: "classify", raw_arguments: { size: "small", reason: "a" } },
            { id: "p3", name: "stop", raw_arguments: { reason_code: "bad_input", summary: "b" } },
          ],
          usage: { input_tokens: 10, output_tokens: 5 },
          stop_reason: "tool_use",
        }),
      ]);
      const runtime = createPiAgentRuntime({
        provider,
        goalView,
        secrets: { get: () => undefined, allValues: () => [] },
        logger,
      });
      const returned: TurnEvent[] = [];
      const res = await runtime.runTurn({
        ...makeTurnReq(),
        signal: new AbortController().signal,
        onEvent: async (e) => {
          if (e.kind === "tool_returned") returned.push(e);
        },
      });
      expect(res.kind).toBe("failed");
      if (res.kind === "failed") {
        expect(res.failure).toBe("invalid_decision");
        expect(res.detail).toBe("multiple_decisions");
        expect(res.invalid_args_preview).toBeNull();
      }
      expect(calls.count).toBe(0);
      expect(payloads).toHaveLength(1);
      expect(returned).toHaveLength(3);
      expect(returned.every((e) => e.ok === false && e.preview.startsWith("multiple_decisions"))).toBe(true);
    }

    // 2. read-plus-one -> GoalView called once, decision returned
    {
      const { goalView, calls } = makeGoalView();
      const { provider } = makeMockProvider([
        () => ({
          ok: true,
          text: "",
          tool_calls: [
            { id: "p1", name: "get_goal", raw_arguments: {} },
            { id: "p2", name: "classify", raw_arguments: { size: "large", reason: "multi-module" } },
          ],
          usage: { input_tokens: 10, output_tokens: 5 },
          stop_reason: "tool_use",
        }),
      ]);
      const runtime = createPiAgentRuntime({
        provider,
        goalView,
        secrets: { get: () => undefined, allValues: () => [] },
        logger,
      });
      const res = await runtime.runTurn({
        ...makeTurnReq(),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(calls.count).toBe(1);
      expect(res.kind).toBe("decision");
      if (res.kind === "decision") {
        expect(res.decision).toEqual({ tool: "classify", args: { size: "large", reason: "multi-module" } });
      }
    }

    // 3. text-then-decision -> reminder with "exactly one decision tool"
    {
      const { goalView } = makeGoalView();
      const { provider, payloads } = makeMockProvider([
        () => ({
          ok: true,
          text: "I am thinking about it.",
          tool_calls: [],
          usage: { input_tokens: 10, output_tokens: 5 },
          stop_reason: "stop",
        }),
        () => ({
          ok: true,
          text: "",
          tool_calls: [{ id: "p1", name: "classify", raw_arguments: { size: "small", reason: "ok" } }],
          usage: { input_tokens: 10, output_tokens: 5 },
          stop_reason: "tool_use",
        }),
      ]);
      const runtime = createPiAgentRuntime({
        provider,
        goalView,
        secrets: { get: () => undefined, allValues: () => [] },
        logger,
      });
      const res = await runtime.runTurn({
        ...makeTurnReq(),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(res.kind).toBe("decision");
      expect(payloads).toHaveLength(2);
      const lastMsg = payloads[1]!.messages[payloads[1]!.messages.length - 1];
      expect(lastMsg?.role).toBe("user");
      if (lastMsg?.role === "user") {
        expect(lastMsg.content).toContain("exactly one decision tool");
      }
    }

    // 4. 8 steps of invalid args (size: 42) -> invalid_decision/invalid_arguments with "<type:number>"
    {
      const { goalView } = makeGoalView();
      const { provider } = makeMockProvider(
        Array.from({ length: 8 }, () => () => ({
          ok: true,
          text: "",
          tool_calls: [{ id: "p", name: "classify", raw_arguments: { size: 42, reason: "bad" } }],
          usage: { input_tokens: 5, output_tokens: 2 },
          stop_reason: "tool_use" as const,
        })),
      );
      const runtime = createPiAgentRuntime({
        provider,
        goalView,
        secrets: { get: () => undefined, allValues: () => [] },
        logger,
      });
      const res = await runtime.runTurn({
        ...makeTurnReq(),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(res.kind).toBe("failed");
      if (res.kind === "failed") {
        expect(res.failure).toBe("invalid_decision");
        expect(res.detail).toBe("invalid_arguments");
        expect(res.invalid_args_preview).toContain('"size":"<type:number>"');
        expect(res.invalid_args_preview).not.toContain("42");
      }
    }
  });

  it("supports narrowed tool_mode, duplicate turn_id isolation, onEvent failure/timeout, abort priority, and fault hooks (C5-GRD-01a, C5-RT-01b/02b, C5-TURN-04a/b)", async () => {
    const { logger, errors } = makeLogger();

    // 1. tool_mode: narrowed -> only stop advertised when allowed_tools: [dispatch, stop]
    {
      const { goalView, calls } = makeGoalView();
      const { provider, payloads } = makeMockProvider([
        () => ({
          ok: true,
          text: "",
          tool_calls: [{ id: "p1", name: "get_goal", raw_arguments: {} }],
          usage: { input_tokens: 10, output_tokens: 2 },
          stop_reason: "tool_use",
        }),
        () => ({
          ok: true,
          text: "",
          tool_calls: [{ id: "p2", name: "stop", raw_arguments: { reason_code: "bad_input", summary: "stop" } }],
          usage: { input_tokens: 10, output_tokens: 2 },
          stop_reason: "tool_use",
        }),
      ]);
      const runtime = createPiAgentRuntime({
        provider,
        goalView,
        secrets: { get: () => undefined, allValues: () => [] },
        logger,
      });
      const res = await runtime.runTurn({
        ...makeTurnReq({ phase: "dispatch", allowed_tools: ["dispatch", "stop"], tool_mode: "narrowed" }),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(res.kind).toBe("decision");
      expect(calls.count).toBe(0);
      expect(payloads[0]!.tools.map((t) => t.name)).toEqual(["stop"]);
      expect(payloads[1]!.tools.map((t) => t.name)).toEqual(["stop"]);
    }

    // 2. duplicate turn_id -> second immediately aborted(shutdown) + error log duplicate_turn_id
    {
      const { goalView } = makeGoalView();
      const { provider, payloads } = makeMockProvider([
        async () => {
          await new Promise((r) => setTimeout(r, 80));
          return {
            ok: true,
            text: "",
            tool_calls: [{ id: "p1", name: "classify", raw_arguments: { size: "small", reason: "ok" } }],
            usage: { input_tokens: 10, output_tokens: 2 },
            stop_reason: "tool_use",
          };
        },
      ]);
      const runtime = createPiAgentRuntime({
        provider,
        goalView,
        secrets: { get: () => undefined, allValues: () => [] },
        logger,
      });
      const p1 = runtime.runTurn({
        ...makeTurnReq({ turn_id: TURN_2 }),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      const r2 = await runtime.runTurn({
        ...makeTurnReq({ turn_id: TURN_2 }),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      const r1 = await p1;
      expect(r2).toEqual({ kind: "aborted", abort_reason: "shutdown", usage: { input_tokens: 0, output_tokens: 0 } });
      expect(r1.kind).toBe("decision");
      expect(payloads).toHaveLength(1);
      expect(errors.some((e) => e.msg === "duplicate_turn_id")).toBe(true);
    }

    // 3. onEvent rejected & onEvent timeout -> aborted(event_sink_failed / event_sink_timeout)
    {
      const { goalView } = makeGoalView();
      const { provider } = makeMockProvider([
        () => ({
          ok: true,
          text: "",
          tool_calls: [{ id: "p1", name: "classify", raw_arguments: { size: "small", reason: "ok" } }],
          usage: { input_tokens: 10, output_tokens: 2 },
          stop_reason: "tool_use",
        }),
      ]);
      const runtime = createPiAgentRuntime({
        provider,
        goalView,
        secrets: { get: () => undefined, allValues: () => [] },
        logger,
        event_timeout_ms: 80,
      });
      const rFail = await runtime.runTurn({
        ...makeTurnReq(),
        signal: new AbortController().signal,
        onEvent: async () => {
          throw new Error("db down");
        },
      });
      expect(rFail.kind).toBe("aborted");
      if (rFail.kind === "aborted") expect(rFail.abort_reason).toBe("event_sink_failed");

      const { provider: provider2 } = makeMockProvider([
        () => ({
          ok: true,
          text: "",
          tool_calls: [{ id: "p1", name: "classify", raw_arguments: { size: "small", reason: "ok" } }],
          usage: { input_tokens: 10, output_tokens: 2 },
          stop_reason: "tool_use",
        }),
      ]);
      const runtime2 = createPiAgentRuntime({
        provider: provider2,
        goalView,
        secrets: { get: () => undefined, allValues: () => [] },
        logger,
        event_timeout_ms: 60,
      });
      let sinkAborted = false;
      const rSlow = await runtime2.runTurn({
        ...makeTurnReq(),
        signal: new AbortController().signal,
        onEvent: async (_e, sinkSig) => {
          await new Promise<void>((resolve) => {
            sinkSig.addEventListener("abort", () => {
              sinkAborted = true;
              resolve();
            });
          });
        },
      });
      expect(rSlow.kind).toBe("aborted");
      if (rSlow.kind === "aborted") expect(rSlow.abort_reason).toBe("event_sink_timeout");
      expect(sinkAborted).toBe(true);
    }

    // 4. Fault hooks: finish_turn_throws, raw_args_unavailable, pi_reject_after_prescan, abort_after_capture
    {
      const { goalView } = makeGoalView();
      const { provider } = makeMockProvider([
        () => ({
          ok: true,
          text: "",
          tool_calls: [{ id: "p1", name: "classify", raw_arguments: { size: "small", reason: "ok" } }],
          usage: { input_tokens: 10, output_tokens: 2 },
          stop_reason: "tool_use",
        }),
      ]);
      const rtFinish = createPiAgentRuntime({
        provider,
        goalView,
        secrets: { get: () => undefined, allValues: () => [] },
        logger,
      });
      injectFault(rtFinish, "finish_turn_throws");
      const rFinish = await rtFinish.runTurn({
        ...makeTurnReq(),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(rFinish).toMatchObject({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "adapter_internal_error",
      });

      const { provider: pRaw } = makeMockProvider([
        () => ({
          ok: true,
          text: "",
          tool_calls: [{ id: "p1", name: "classify", raw_arguments: { size: "small", reason: "ok" } }],
          usage: { input_tokens: 10, output_tokens: 2 },
          stop_reason: "tool_use",
        }),
      ]);
      const rtRaw = createPiAgentRuntime({
        provider: pRaw,
        goalView,
        secrets: { get: () => undefined, allValues: () => [] },
        logger,
      });
      injectFault(rtRaw, "raw_args_unavailable");
      const rRaw = await rtRaw.runTurn({
        ...makeTurnReq(),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(rRaw).toMatchObject({
        kind: "failed",
        failure: "invalid_decision",
        detail: "raw_args_unavailable",
      });

      const { provider: pRej } = makeMockProvider([
        () => ({
          ok: true,
          text: "",
          tool_calls: [{ id: "p1", name: "classify", raw_arguments: { size: "small", reason: "ok" } }],
          usage: { input_tokens: 10, output_tokens: 2 },
          stop_reason: "tool_use",
        }),
        () => ({
          ok: true,
          text: "",
          tool_calls: [{ id: "p2", name: "classify", raw_arguments: { size: "large", reason: "step2" } }],
          usage: { input_tokens: 10, output_tokens: 2 },
          stop_reason: "tool_use",
        }),
      ]);
      const rtRej = createPiAgentRuntime({
        provider: pRej,
        goalView,
        secrets: { get: () => undefined, allValues: () => [] },
        logger,
      });
      injectFault(rtRej, "pi_reject_after_prescan");
      const rRej = await rtRej.runTurn({
        ...makeTurnReq(),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(rRej.kind).toBe("decision");
      if (rRej.kind === "decision") {
        expect(rRej.decision).toEqual({ tool: "classify", args: { size: "large", reason: "step2" } });
      }

      const { provider: pCap } = makeMockProvider([
        () => ({
          ok: true,
          text: "",
          tool_calls: [{ id: "p1", name: "classify", raw_arguments: { size: "small", reason: "ok" } }],
          usage: { input_tokens: 10, output_tokens: 2 },
          stop_reason: "tool_use",
        }),
      ]);
      const rtCap = createPiAgentRuntime({
        provider: pCap,
        goalView,
        secrets: { get: () => undefined, allValues: () => [] },
        logger,
      });
      injectFault(rtCap, "abort_after_capture");
      const rCap = await rtCap.runTurn({
        ...makeTurnReq(),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(rCap).toMatchObject({ kind: "aborted", abort_reason: "kill" });
    }

    // 5. pre-aborted & runaway & unknown abort reason
    {
      const { goalView } = makeGoalView();
      const { provider, payloads } = makeMockProvider([]);
      const rt = createPiAgentRuntime({
        provider,
        goalView,
        secrets: { get: () => undefined, allValues: () => [] },
        logger,
      });
      const ac = new AbortController();
      ac.abort("runaway");
      const res = await rt.runTurn({
        ...makeTurnReq(),
        signal: ac.signal,
        onEvent: async () => {},
      });
      expect(res).toEqual({ kind: "aborted", abort_reason: "runaway", usage: { input_tokens: 0, output_tokens: 0 } });
      expect(payloads).toHaveLength(0);
    }
  });
});
