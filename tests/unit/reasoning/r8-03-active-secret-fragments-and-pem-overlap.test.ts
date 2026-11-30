import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  LLMProviderFactory,
  type BuiltContext,
  type GoalView,
  type Logger,
  type Telemetry,
  type TurnEvent,
  type TurnRequest,
} from "../../../src/reasoning/index.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";

function turnId(n: number): string {
  return `turn_01ARZ3NDEKTSV4RRFFQ69GD${String(n).padStart(2, "0")}`;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function makeCapturingLogger(): { logger: Logger; entries: unknown[] } {
  const entries: unknown[] = [];
  const logger: Logger = {
    debug(obj, msg) {
      entries.push({ level: "debug", obj, msg });
    },
    info(obj, msg) {
      entries.push({ level: "info", obj, msg });
    },
    warn(obj, msg) {
      entries.push({ level: "warn", obj, msg });
    },
    error(obj, msg) {
      entries.push({ level: "error", obj, msg });
    },
    child() {
      return logger;
    },
    flush: async () => {},
  };
  return { logger, entries };
}

function makeCapturingTelemetry(): { telemetry: Telemetry; spans: unknown[] } {
  const spans: unknown[] = [];
  const telemetry: Telemetry = {
    startSpan(name, attrs) {
      const rec = { name, attrs: { ...(attrs as Record<string, unknown> | undefined) }, sets: {} as Record<string, unknown> };
      spans.push(rec);
      return {
        setAttr(k, v) {
          rec.sets[k] = v;
        },
        recordError(err) {
          rec.sets["error"] = String(err);
        },
        end() {},
      };
    },
    counter() {
      return { inc() {} };
    },
    histogram() {
      return { observe() {} };
    },
    flush: async () => {},
  };
  return { telemetry, spans };
}

function makeGoalView(pointerLines: string[] = ["ok line"]): GoalView {
  return {
    async getGoal(goal_id) {
      return {
        goal_id,
        tenant_id: "default",
        fixture: "fix-math",
        scenario: "s1",
        origin: "fixture",
        state: "classify",
        objective: "fix bug",
        allowed_scope: ["src/**"],
        evidence: [],
        budget: { max_tokens: 200000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 600 },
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
      return { source: "ci_log", lines: pointerLines };
    },
    async readEvent() {
      return null;
    },
    async listEvents() {
      return [];
    },
  };
}

function makeContext(): BuiltContext {
  return {
    prompt_version: "p1",
    system: "prompt_version: p1\nYou are CI Medic.",
    user: "state: classify",
  };
}

function makeTurnReq(idNum: number, overrides: Partial<TurnRequest> = {}): TurnRequest {
  return {
    goal_id: GOAL_A,
    turn_id: turnId(idNum),
    phase: "classify",
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: ["classify", "stop"],
    context: makeContext(),
    budget_remaining_tokens: 100000,
    deadline_ms: 10_000,
    ...overrides,
  };
}

function openAiToolCallSse(callId: string, name: string, args: Record<string, unknown>): string {
  const argsJson = JSON.stringify(args);
  const events = [
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { type: "function_call", id: "fc_1", call_id: callId, name, arguments: "" },
    },
    {
      type: "response.function_call_arguments.done",
      output_index: 0,
      item_id: "fc_1",
      arguments: argsJson,
    },
    {
      type: "response.output_item.done",
      output_index: 0,
      item: { type: "function_call", id: "fc_1", call_id: callId, name, arguments: argsJson },
    },
    {
      type: "response.completed",
      response: {
        id: "resp_1",
        status: "completed",
        output: [{ type: "function_call", id: "fc_1", call_id: callId, name, arguments: argsJson }],
        usage: { input_tokens: 40, output_tokens: 12, total_tokens: 52 },
      },
    },
  ];
  return events.map((ev) => `data: ${JSON.stringify(ev)}\n\n`).join("");
}

function anthropicToolCallSse(callId: string, name: string, args: Record<string, unknown>): string {
  const argsJson = JSON.stringify(args);
  const events = [
    {
      type: "message_start",
      message: {
        id: "msg_1",
        type: "message",
        role: "assistant",
        content: [],
        model: "claude-test",
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 40, output_tokens: 1 },
      },
    },
    {
      type: "content_block_start",
      index: 0,
      content_block: { type: "tool_use", id: callId, name, input: {} },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json: argsJson },
    },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: "tool_use", stop_sequence: null },
      usage: { output_tokens: 12 },
    },
    { type: "message_stop" },
  ];
  return events.map((ev) => `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`).join("");
}

/** Asserts that NO >= 8-byte contiguous substring of `secret` appears anywhere in `haystack`. */
function expectNoEightByteFragment(haystack: string, secret: string): void {
  const bytes = Buffer.from(secret, "utf8");
  for (let i = 0; i + 8 <= bytes.length; i += 1) {
    const slice = bytes.subarray(i, i + 8).toString("utf8");
    expect(haystack).not.toContain(slice);
  }
}

describe("R8-03 (A1-3/A2-Imp2/A2-C1): active credential >=8B fragment redaction & overlap-safe CRLF PEM scrubbing", () => {
  it("redacts >=8-byte active credential fragments across decision, previews, replay, logs, and spans for real OpenAI & Anthropic adapters, and rejects fragments in structural fields (A1-3)", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const oaiSecret = "syn-oai-cred-7Q4W9E2R5T8Y1U3I6O0P";
    const oaiFrag14 = oaiSecret.slice(13, 27); // "7Q4W9E2R5T8Y1U" (14 bytes, no prefix pattern!)
    const antSecret = "syn-ant-cred-9Z8X7C6V5B4N3M2L1K0J";
    const antFrag14 = antSecret.slice(13, 27); // "9Z8X7C6V5B4N3M" (14 bytes, no prefix pattern!)

    // --- Part A: OpenAI step-1 read_evidence (echoing fragment in pointer arg + output) -> step-2 classify (echoing fragment in reason) ---
    {
      const capturedRequests: string[] = [];
      let compStep = 0;
      const customFetch: typeof globalThis.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const bodyText = typeof init?.body === "string" ? init.body : "";
        if (url.endsWith("/responses/input_tokens")) {
          return new Response(JSON.stringify({ input_tokens: 40 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        capturedRequests.push(bodyText);
        compStep += 1;
        const sse =
          compStep === 1
            ? openAiToolCallSse("call_read", "read_evidence", {
                pointer: `artifact:${"a".repeat(64)}`,
                max_lines: 10,
              })
            : openAiToolCallSse("call_cls", "classify", {
                size: "small",
                reason: `echoed credential fragment ${oaiFrag14} inside valid classify reason`,
              });
        return new Response(sse, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      };

      const provHandle = LLMProviderFactory.create("openai", {
        model: "gpt-test",
        base_url: "https://oai-r8-frag.local/v1",
        fetch: customFetch,
      });
      await provHandle.start();
      const { logger, entries } = makeCapturingLogger();
      const { telemetry, spans } = makeCapturingTelemetry();
      const rt = AgentRuntimeFactory.create("pi", {
        provider: provHandle.provider,
        goalView: makeGoalView([`log saw ${oaiFrag14} fragment`]),
        breakers: new BreakerRegistry(),
        secrets: {
          get: (k) => (k === "OPENAI_API_KEY" ? oaiSecret : undefined),
          allValues: () => [oaiSecret],
        },
        logger,
        telemetry,
      });
      await rt.start();

      const events: TurnEvent[] = [];
      const res = await rt.runtime.runTurn({
        ...makeTurnReq(1),
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          events.push(ev);
        },
      });
      await rt.dispose();
      await provHandle.dispose();

      expect(res.kind).toBe("decision");
      const allOutput = JSON.stringify({
        res,
        events,
        replayReq2: capturedRequests[1] ?? "",
        logs: entries,
        spans,
      });
      expectNoEightByteFragment(allOutput, oaiSecret);
      expect(JSON.stringify(res)).toContain("[REDACTED:known_secret]");
      expect(JSON.stringify(events)).toContain("[REDACTED:known_secret]");
    }

    // --- Part B: Anthropic valid classify echoing 14-byte fragment ---
    {
      const customFetch: typeof globalThis.fetch = async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith("/v1/messages/count_tokens")) {
          return new Response(JSON.stringify({ input_tokens: 40 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          anthropicToolCallSse("toolu_1", "classify", {
            size: "small",
            reason: `anthropic echoed ${antFrag14} fragment`,
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      };

      const provHandle = LLMProviderFactory.create("anthropic", {
        model: "claude-test",
        base_url: "https://ant-r8-frag.local",
        fetch: customFetch,
      });
      await provHandle.start();
      const { logger, entries } = makeCapturingLogger();
      const { telemetry, spans } = makeCapturingTelemetry();
      const rt = AgentRuntimeFactory.create("pi", {
        provider: provHandle.provider,
        goalView: makeGoalView(),
        breakers: new BreakerRegistry(),
        secrets: {
          get: (k) => (k === "ANTHROPIC_API_KEY" ? antSecret : undefined),
          allValues: () => [antSecret],
        },
        logger,
        telemetry,
      });
      await rt.start();

      const events: TurnEvent[] = [];
      const res = await rt.runtime.runTurn({
        ...makeTurnReq(2),
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          events.push(ev);
        },
      });
      await rt.dispose();
      await provHandle.dispose();

      expect(res.kind).toBe("decision");
      const allOutput = JSON.stringify({ res, events, logs: entries, spans });
      expectNoEightByteFragment(allOutput, antSecret);
      expect(JSON.stringify(res)).toContain("[REDACTED:known_secret]");
    }

    // --- Part C: 14-byte active credential fragment inside structural field (dispatch.scope_globs) MUST be rejected ---
    {
      const customFetch: typeof globalThis.fetch = async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith("/responses/input_tokens")) {
          return new Response(JSON.stringify({ input_tokens: 40 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          openAiToolCallSse("call_disp", "dispatch", {
            role: "coder",
            objective: "fix math",
            scope_globs: [`src/${oaiFrag14}/**`],
            acceptance: "tests pass",
            step_id: null,
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      };

      const provHandle = LLMProviderFactory.create("openai", {
        model: "gpt-test",
        base_url: "https://oai-r8-struct-frag.local/v1",
        fetch: customFetch,
      });
      await provHandle.start();
      const { logger, entries } = makeCapturingLogger();
      const { telemetry, spans } = makeCapturingTelemetry();
      const rt = AgentRuntimeFactory.create("pi", {
        provider: provHandle.provider,
        goalView: makeGoalView(),
        breakers: new BreakerRegistry(),
        secrets: {
          get: (k) => (k === "OPENAI_API_KEY" ? oaiSecret : undefined),
          allValues: () => [oaiSecret],
        },
        logger,
        telemetry,
        max_steps: 1,
      });
      await rt.start();

      const events: TurnEvent[] = [];
      const res = await rt.runtime.runTurn({
        ...makeTurnReq(3, { phase: "dispatch", allowed_tools: ["dispatch", "stop"] }),
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          events.push(ev);
        },
      });
      await rt.dispose();
      await provHandle.dispose();

      expect(res.kind).toBe("failed");
      if (res.kind === "failed") {
        expect(res.failure).toBe("invalid_decision");
        expect(res.detail).toBe("invalid_arguments");
      }
      const allOutput = JSON.stringify({ res, events, logs: entries, spans });
      expectNoEightByteFragment(allOutput, oaiSecret);
    }
  });

  it("redacts mid-turn rotated credentials and their >=8-byte fragments even when initial allValues() only held the prior key (A2-Imp2)", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const keyV1 = "syn-rot-v1-AAAABBBBCCCCDDDD1111";
    const keyV2 = "syn-rot-v2-MMMMNNNNOOOOPPPP2222";
    const keyV2Frag14 = keyV2.slice(11, 25); // "MMMMNNNNOOOOPP" (14 bytes)

    let currentKey = keyV1;
    let completionCalls = 0;

    const customFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/responses/input_tokens")) {
        return new Response(JSON.stringify({ input_tokens: 40 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      completionCalls += 1;
      if (completionCalls === 1) {
        // Rotate credential mid-turn before step 2!
        currentKey = keyV2;
        return new Response(
          openAiToolCallSse("call_ro_1", "list_tasks", {}),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      // Step 2 echoes BOTH full rotated keyV2 and a 14-byte substring of keyV2.
      return new Response(
        openAiToolCallSse("call_cls_2", "classify", {
          size: "small",
          reason: `rotated full=${keyV2} and frag=${keyV2Frag14}`,
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    };

    const provHandle = LLMProviderFactory.create("openai", {
      model: "gpt-test",
      base_url: "https://oai-r8-rotate.local/v1",
      fetch: customFetch,
    });
    await provHandle.start();
    const { logger, entries } = makeCapturingLogger();
    const { telemetry, spans } = makeCapturingTelemetry();
    const rt = AgentRuntimeFactory.create("pi", {
      provider: provHandle.provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: {
        // Simulates a dynamic SecretProvider whose allValues() only snapped V1 at turn start,
        // while get() returns the rotated V2 key on step 2!
        get: (k) => (k === "OPENAI_API_KEY" ? currentKey : undefined),
        allValues: () => [keyV1],
      },
      logger,
      telemetry,
    });
    await rt.start();

    const events: TurnEvent[] = [];
    const res = await rt.runtime.runTurn({
      ...makeTurnReq(4),
      signal: new AbortController().signal,
      onEvent: async (ev) => {
        events.push(ev);
      },
    });
    await rt.dispose();
    await provHandle.dispose();

    expect(completionCalls).toBe(2);
    expect(res.kind).toBe("decision");
    const allOutput = JSON.stringify({ res, events, logs: entries, spans });
    expectNoEightByteFragment(allOutput, keyV1);
    expectNoEightByteFragment(allOutput, keyV2);
    expect(JSON.stringify(res)).toContain("[REDACTED:known_secret]");
  });

  it("redacts full CRLF PEM private key bodies in BOTH TurnResult.decision and TurnEvent previews even when a known secret overlaps the PEM BEGIN or END header (A2-C1)", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const pemBody = "MIIEpAIBAAKCAQEA_OVERLAP_PRIVATE_KEY_BODY_SECRET_9876543210";
    const crlfPem = `note\r\n-----BEGIN RSA PRIVATE KEY-----\r\n${pemBody}\r\n-----END RSA PRIVATE KEY-----\r\ntail`;

    for (const [idx, overlapSecret] of (
      ["BEGIN RSA PRIVATE", "-----BEGIN RSA", "END RSA PRIVATE"] as const
    ).entries()) {
      const customFetch: typeof globalThis.fetch = async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith("/responses/input_tokens")) {
          return new Response(JSON.stringify({ input_tokens: 40 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          openAiToolCallSse(`call_pem_${idx}`, "classify", {
            size: "small",
            reason: crlfPem,
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      };

      const provHandle = LLMProviderFactory.create("openai", {
        model: "gpt-test",
        base_url: `https://oai-r8-pem-${idx}.local/v1`,
        fetch: customFetch,
      });
      await provHandle.start();
      const { logger } = makeCapturingLogger();
      const rt = AgentRuntimeFactory.create("pi", {
        provider: provHandle.provider,
        goalView: makeGoalView(),
        breakers: new BreakerRegistry(),
        secrets: {
          get: (k) => (k === "OPENAI_API_KEY" ? "sk-oai-r8-pem-overlap-key-0001" : undefined),
          allValues: () => ["sk-oai-r8-pem-overlap-key-0001", overlapSecret],
        },
        logger,
      });
      await rt.start();

      const events: TurnEvent[] = [];
      const res = await rt.runtime.runTurn({
        ...makeTurnReq(10 + idx),
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          events.push(ev);
        },
      });
      await rt.dispose();
      await provHandle.dispose();

      expect(res.kind).toBe("decision");
      if (res.kind === "decision") {
        expect(res.decision.tool).toBe("classify");
        const reason = (res.decision.args as { reason: string }).reason;
        expect(reason).toContain("[REDACTED:private_key]");
        expect(reason).not.toContain(pemBody);
      }
      const calledEv = events.find((e) => e.kind === "tool_called");
      expect(calledEv).toBeDefined();
      if (calledEv && calledEv.kind === "tool_called") {
        expect(calledEv.preview).toContain("[REDACTED:private_key]");
        expect(calledEv.preview).not.toContain(pemBody);
      }
    }

    // Also verify raw pre-coercion structural validation is STILL preserved (CRLF ScopeGlob rejected).
    {
      const customFetch: typeof globalThis.fetch = async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith("/responses/input_tokens")) {
          return new Response(JSON.stringify({ input_tokens: 40 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          openAiToolCallSse("call_bad_glob", "dispatch", {
            role: "coder",
            objective: "fix",
            scope_globs: ["src/**\r\n"],
            acceptance: "ok",
            step_id: null,
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      };

      const provHandle = LLMProviderFactory.create("openai", {
        model: "gpt-test",
        base_url: "https://oai-r8-pem-glob.local/v1",
        fetch: customFetch,
      });
      await provHandle.start();
      const { logger } = makeCapturingLogger();
      const rt = AgentRuntimeFactory.create("pi", {
        provider: provHandle.provider,
        goalView: makeGoalView(),
        breakers: new BreakerRegistry(),
        secrets: {
          get: (k) => (k === "OPENAI_API_KEY" ? "sk-oai-r8-pem-overlap-key-0002" : undefined),
          allValues: () => ["sk-oai-r8-pem-overlap-key-0002", "BEGIN RSA PRIVATE"],
        },
        logger,
        max_steps: 1,
      });
      await rt.start();

      const res = await rt.runtime.runTurn({
        ...makeTurnReq(20, { phase: "dispatch", allowed_tools: ["dispatch", "stop"] }),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      await rt.dispose();
      await provHandle.dispose();

      expect(res.kind).toBe("failed");
      if (res.kind === "failed") {
        expect(res.failure).toBe("invalid_decision");
        expect(res.detail).toBe("invalid_arguments");
      }
    }
  });
});
