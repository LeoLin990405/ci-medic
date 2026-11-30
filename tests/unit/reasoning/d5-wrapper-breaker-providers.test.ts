import { describe, expect, it } from "vitest";
import {
  BreakerRegistry,
  type BuiltContext,
  type GoalView,
  type LLMCountError,
  type LLMCountResult,
  type LLMProvider,
  type LLMRequestPayload,
  type LLMStreamResult,
  type Logger,
  type MonotonicClock,
  type SecretProvider,
  type TurnRequest,
} from "../../../src/reasoning/index.js";
import {
  createAnthropicProvider,
  createOpenAIProvider,
  createPiAgentRuntime,
  injectFault,
  setTestSleep,
} from "../../../src/reasoning/testing.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const TURN_1 = "turn_01ARZ3NDEKTSV4RRFFQ69G5FA1";

function makeFakeClock(initial = 1000): { clock: MonotonicClock; advance(ms: number): void } {
  let now = initial;
  return {
    clock: { now: () => now },
    advance(ms: number) {
      now += ms;
    },
  };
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
    budget_remaining_tokens: 50000,
    deadline_ms: 60000,
    ...overrides,
  };
}

function makeScriptedMockProvider(opts: {
  providerId?: string;
  hostKey?: string;
  requiresApiKey?: boolean;
  secretName?: string;
  countHandler?: () => Promise<LLMCountResult | LLMCountError> | LLMCountResult | LLMCountError;
  streamHandlers: Array<(payload: LLMRequestPayload, apiKey?: string) => Promise<LLMStreamResult> | LLMStreamResult>;
}): { provider: LLMProvider; countCalls: { n: number }; streamCalls: { n: number } } {
  const countCalls = { n: 0 };
  const streamCalls = { n: 0 };
  const provider: LLMProvider = {
    providerId: opts.providerId ?? "anthropic",
    hostKey: opts.hostKey ?? "api.anthropic.com",
    model: "claude-sonnet-4-5",
    maxOutputTokens: 2048,
    marginPct: 10,
    marginAbs: 512,
    guardTokens: 2048,
    countTimeoutMs: 5000,
    attemptTimeoutMs: 60000,
    requiresApiKey: opts.requiresApiKey ?? false,
    ...(opts.secretName !== undefined ? { secretName: opts.secretName } : {}),
    async countInputTokens() {
      countCalls.n += 1;
      if (opts.countHandler) return opts.countHandler();
      return { ok: true, input_tokens: 100 };
    },
    async stream(payload, streamOpts) {
      const idx = streamCalls.n;
      streamCalls.n += 1;
      const handler = opts.streamHandlers[idx];
      if (!handler) {
        return { ok: false, error_kind: "http_5xx", http_status: 503 };
      }
      return handler(payload, streamOpts.apiKey);
    },
  };
  return { provider, countCalls, streamCalls };
}

describe("D5: request wrapper, deadline gate, budget gate, retry, BreakerRegistry, and real HTTP providers", () => {
  it("enforces BreakerRegistry states, 5-failure threshold, 30s open, atomic half-open probe, generation guard, and auth/4xx non-counting (C5-LLM-02a..d)", () => {
    const { clock, advance } = makeFakeClock(0);
    const breakers = new BreakerRegistry(clock);
    const key = { providerId: "anthropic", hostKey: "api.anthropic.com" };

    // 401/403 (http_auth) & 400 (http_other_4xx) never increment failure count
    for (let i = 0; i < 6; i += 1) {
      const slot = breakers.tryClaimSendSlot(key);
      expect(slot.ok).toBe(true);
      if (slot.ok) breakers.recordFailure(key, slot, i % 2 === 0 ? "http_auth" : "http_other_4xx");
    }
    expect(breakers.getState(key)).toBe("closed");

    // 4 failures -> success resets to 0 -> 4 more failures stays closed
    for (let i = 0; i < 4; i += 1) {
      const slot = breakers.tryClaimSendSlot(key);
      if (slot.ok) breakers.recordFailure(key, slot, "http_5xx");
    }
    expect(breakers.getState(key)).toBe("closed");
    const okSlot = breakers.tryClaimSendSlot(key);
    if (okSlot.ok) breakers.recordSuccess(key, okSlot);

    // Capture an old-generation slot before breaker opens
    const oldSlot = breakers.tryClaimSendSlot(key);
    expect(oldSlot.ok).toBe(true);

    // 5 consecutive counted failures open the breaker
    for (let i = 0; i < 5; i += 1) {
      const slot = breakers.tryClaimSendSlot(key);
      expect(slot.ok).toBe(true);
      if (slot.ok) breakers.recordFailure(key, slot, "http_5xx");
    }
    expect(breakers.getState(key)).toBe("open");
    expect(breakers.tryClaimSendSlot(key).ok).toBe(false);

    // Old-generation success must NOT close open breaker
    if (oldSlot.ok) breakers.recordSuccess(key, oldSlot);
    expect(breakers.getState(key)).toBe("open");

    // Another provider stays closed
    expect(breakers.tryClaimSendSlot({ providerId: "openai", hostKey: "api.openai.com" }).ok).toBe(true);

    // Advance 30s -> half-open admits exactly 1 concurrent probe
    advance(30_000);
    const probe1 = breakers.tryClaimSendSlot(key);
    const concurrent = breakers.tryClaimSendSlot(key);
    expect(probe1.ok).toBe(true);
    expect(concurrent.ok).toBe(false);

    // Probe abort -> returns to open with 0 remaining wait so next caller probes immediately; late success ignored
    if (probe1.ok) breakers.recordProbeAbort(key, probe1);
    const probe2 = breakers.tryClaimSendSlot(key);
    expect(probe2.ok).toBe(true);
    if (probe1.ok) breakers.recordSuccess(key, probe1); // late aborted probe ignored!
    expect(breakers.getState(key)).toBe("half_open");

    // Probe2 succeeds -> closes breaker
    if (probe2.ok) breakers.recordSuccess(key, probe2);
    expect(breakers.getState(key)).toBe("closed");
  });

  it("retries 429/5xx/pre-send up to +3 times, reuses count, never retries timeout/401/400, enforces 16-attempt cap & deadline gate (C5-LLM-01a, C5-TURN-04a/05a)", async () => {
    const { clock } = makeFakeClock(10_000);
    const breakers = new BreakerRegistry(clock);
    const noWait = async (): Promise<void> => {};

    // 1. transient 503 x2 -> success; count called ONLY ONCE (retry-reuses-count), conservative usage adds reservedInput on no-usage 503
    {
      const { provider, countCalls, streamCalls } = makeScriptedMockProvider({
        streamHandlers: [
          () => ({ ok: false, error_kind: "http_5xx", http_status: 503 }), // no usage -> reservedInput = 100 + 512 = 612
          () => ({ ok: false, error_kind: "http_5xx", http_status: 503, usage: { input_tokens: 40, output_tokens: 0 } }),
          () => ({
            ok: true,
            text: "",
            tool_calls: [{ id: "p1", name: "classify", raw_arguments: { size: "small", reason: "ok" } }],
            usage: { input_tokens: 50, output_tokens: 5 },
            stop_reason: "tool_use",
          }),
        ],
      });
      const rt = createPiAgentRuntime({
        provider,
        goalView: makeGoalView(),
        breakers,
        secrets: { get: () => undefined, allValues: () => [] },
        logger: makeLogger(),
        clock,
      });
      setTestSleep(rt, noWait);
      const res = await rt.runTurn({
        ...makeTurnReq(),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(res.kind).toBe("decision");
      expect(countCalls.n).toBe(1);
      expect(streamCalls.n).toBe(3);
      expect(res.usage).toEqual({ input_tokens: 612 + 40 + 50, output_tokens: 5 });
    }

    // 2. timeout (unknown_outcome) -> NO retry, usage = (reservedInput, maxTokens)
    {
      const { provider, streamCalls } = makeScriptedMockProvider({
        hostKey: "timeout-host",
        streamHandlers: [() => ({ ok: false, error_kind: "unknown_outcome" })],
      });
      const rt = createPiAgentRuntime({
        provider,
        goalView: makeGoalView(),
        breakers,
        secrets: { get: () => undefined, allValues: () => [] },
        logger: makeLogger(),
        clock,
      });
      setTestSleep(rt, noWait);
      const res = await rt.runTurn({
        ...makeTurnReq(),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(res).toEqual({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "retries_exhausted",
        invalid_args_preview: null,
        usage: { input_tokens: 612, output_tokens: 2048 },
      });
      expect(streamCalls.n).toBe(1);
    }

    // 3. auth 401 -> auth_failed no retry; other-4xx 400 -> retries_exhausted no retry
    {
      const { provider: p401, streamCalls: s401 } = makeScriptedMockProvider({
        hostKey: "auth-host",
        streamHandlers: [() => ({ ok: false, error_kind: "http_auth", http_status: 401 })],
      });
      const rt401 = createPiAgentRuntime({
        provider: p401,
        goalView: makeGoalView(),
        breakers,
        secrets: { get: () => undefined, allValues: () => [] },
        logger: makeLogger(),
        clock,
      });
      setTestSleep(rt401, noWait);
      const r401 = await rt401.runTurn({ ...makeTurnReq(), signal: new AbortController().signal, onEvent: async () => {} });
      expect(r401).toMatchObject({ kind: "failed", failure: "llm_unavailable", detail: "auth_failed" });
      expect(s401.n).toBe(1);

      const { provider: p400, streamCalls: s400 } = makeScriptedMockProvider({
        hostKey: "badreq-host",
        streamHandlers: [() => ({ ok: false, error_kind: "http_other_4xx", http_status: 400 })],
      });
      const rt400 = createPiAgentRuntime({
        provider: p400,
        goalView: makeGoalView(),
        breakers,
        secrets: { get: () => undefined, allValues: () => [] },
        logger: makeLogger(),
        clock,
      });
      setTestSleep(rt400, noWait);
      const r400 = await rt400.runTurn({ ...makeTurnReq(), signal: new AbortController().signal, onEvent: async () => {} });
      expect(r400).toMatchObject({ kind: "failed", failure: "llm_unavailable", detail: "retries_exhausted" });
      expect(s400.n).toBe(1);
    }

    // 4. deadline-tiny (300ms < 1000ms) -> immediate aborted(turn_timeout), 0 calls
    {
      const { provider, countCalls, streamCalls } = makeScriptedMockProvider({
        hostKey: "deadline-host",
        streamHandlers: [],
      });
      const rt = createPiAgentRuntime({
        provider,
        goalView: makeGoalView(),
        breakers,
        secrets: { get: () => undefined, allValues: () => [] },
        logger: makeLogger(),
        clock,
      });
      setTestSleep(rt, noWait);
      const r = await rt.runTurn({
        ...makeTurnReq({ deadline_ms: 300 }),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(r).toEqual({ kind: "aborted", abort_reason: "turn_timeout", usage: { input_tokens: 0, output_tokens: 0 } });
      expect(countCalls.n).toBe(0);
      expect(streamCalls.n).toBe(0);
    }

    // 5. 16-attempt cap (4 steps of 503 x3 + get_goal = 16 attempts, step 5 -> attempt_cap)
    {
      const capBreakers = new BreakerRegistry(clock);
      const handlers: Array<() => LLMStreamResult> = [];
      for (let step = 0; step < 4; step += 1) {
        handlers.push(
          () => ({ ok: false, error_kind: "http_5xx", http_status: 503, usage: { input_tokens: 1, output_tokens: 0 } }),
          () => ({ ok: false, error_kind: "http_5xx", http_status: 503, usage: { input_tokens: 1, output_tokens: 0 } }),
          () => ({ ok: false, error_kind: "http_5xx", http_status: 503, usage: { input_tokens: 1, output_tokens: 0 } }),
          () => ({
            ok: true,
            text: "",
            tool_calls: [{ id: `g_${step}`, name: "get_goal", raw_arguments: {} }],
            usage: { input_tokens: 1, output_tokens: 1 },
            stop_reason: "tool_use",
          }),
        );
      }
      const { provider, streamCalls } = makeScriptedMockProvider({
        hostKey: "cap-host",
        streamHandlers: handlers,
      });
      const rt = createPiAgentRuntime({
        provider,
        goalView: makeGoalView(),
        breakers: capBreakers,
        secrets: { get: () => undefined, allValues: () => [] },
        logger: makeLogger(),
        clock,
      });
      setTestSleep(rt, noWait);
      const rCap = await rt.runTurn({ ...makeTurnReq(), signal: new AbortController().signal, onEvent: async () => {} });
      expect(rCap).toMatchObject({ kind: "failed", failure: "llm_unavailable", detail: "attempt_cap" });
      expect(streamCalls.n).toBe(16);
    }
  });

  it("enforces CLOSED D-10 budget gate (first-too-big, small-output, exact-fit, count-unavailable, payload-identity) and per-attempt credential check (C5-BUD-01a, C5-LLM-03b)", async () => {
    const { clock } = makeFakeClock(10_000);
    const noWait = async (): Promise<void> => {};

    // first-too-big: budget 10 -> count 1, stream 0, usage (0,0)
    {
      const breakers = new BreakerRegistry(clock);
      const { provider, countCalls, streamCalls } = makeScriptedMockProvider({ streamHandlers: [] });
      const rt = createPiAgentRuntime({
        provider,
        goalView: makeGoalView(),
        breakers,
        secrets: { get: () => undefined, allValues: () => [] },
        logger: makeLogger(),
        clock,
      });
      setTestSleep(rt, noWait);
      const res = await rt.runTurn({
        ...makeTurnReq({ budget_remaining_tokens: 10 }),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(res).toEqual({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "budget_insufficient",
        invalid_args_preview: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      });
      expect(countCalls.n).toBe(1);
      expect(streamCalls.n).toBe(0);
    }

    // small-output: guard(2048) + reservedInput(612) + 255 = 2915 -> maxTokens = 255 < 256 -> budget_insufficient
    {
      const breakers = new BreakerRegistry(clock);
      const { provider, streamCalls } = makeScriptedMockProvider({ streamHandlers: [] });
      const rt = createPiAgentRuntime({
        provider,
        goalView: makeGoalView(),
        breakers,
        secrets: { get: () => undefined, allValues: () => [] },
        logger: makeLogger(),
        clock,
      });
      setTestSleep(rt, noWait);
      const res = await rt.runTurn({
        ...makeTurnReq({ budget_remaining_tokens: 2048 + 612 + 255 }),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(res).toMatchObject({ kind: "failed", failure: "llm_unavailable", detail: "budget_insufficient" });
      expect(streamCalls.n).toBe(0);
    }

    // exact-fit: guard(2048) + reservedInput(612) + maxOutput(2048) = 4708 -> succeeds
    {
      const breakers = new BreakerRegistry(clock);
      const { provider, streamCalls } = makeScriptedMockProvider({
        streamHandlers: [
          () => ({
            ok: true,
            text: "",
            tool_calls: [{ id: "p1", name: "classify", raw_arguments: { size: "small", reason: "fit" } }],
            usage: { input_tokens: 612, output_tokens: 2048 },
            stop_reason: "tool_use",
          }),
        ],
      });
      const rt = createPiAgentRuntime({
        provider,
        goalView: makeGoalView(),
        breakers,
        secrets: { get: () => undefined, allValues: () => [] },
        logger: makeLogger(),
        clock,
      });
      setTestSleep(rt, noWait);
      const res = await rt.runTurn({
        ...makeTurnReq({ budget_remaining_tokens: 2048 + 612 + 2048 }),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(res.kind).toBe("decision");
      expect(streamCalls.n).toBe(1);
    }

    // count-unavailable: 3 count failures -> retries_exhausted, 0 stream calls
    {
      const breakers = new BreakerRegistry(clock);
      const { provider, countCalls, streamCalls } = makeScriptedMockProvider({
        countHandler: () => ({ ok: false, error_kind: "http_5xx", http_status: 503 }),
        streamHandlers: [],
      });
      const rt = createPiAgentRuntime({
        provider,
        goalView: makeGoalView(),
        breakers,
        secrets: { get: () => undefined, allValues: () => [] },
        logger: makeLogger(),
        clock,
      });
      setTestSleep(rt, noWait);
      const res = await rt.runTurn({ ...makeTurnReq(), signal: new AbortController().signal, onEvent: async () => {} });
      expect(res).toMatchObject({ kind: "failed", failure: "llm_unavailable", detail: "retries_exhausted" });
      expect(countCalls.n).toBe(3);
      expect(streamCalls.n).toBe(0);
    }

    // payload-identity fault -> adapter_internal_error, 0 stream calls
    {
      const breakers = new BreakerRegistry(clock);
      const { provider, countCalls, streamCalls } = makeScriptedMockProvider({ streamHandlers: [] });
      const rt = createPiAgentRuntime({
        provider,
        goalView: makeGoalView(),
        breakers,
        secrets: { get: () => undefined, allValues: () => [] },
        logger: makeLogger(),
        clock,
      });
      setTestSleep(rt, noWait);
      injectFault(rt, "payload_mismatch");
      const res = await rt.runTurn({ ...makeTurnReq(), signal: new AbortController().signal, onEvent: async () => {} });
      expect(res).toMatchObject({ kind: "failed", failure: "llm_unavailable", detail: "adapter_internal_error" });
      expect(countCalls.n).toBe(1);
      expect(streamCalls.n).toBe(0);
    }

    // mid-turn missing credential -> first attempt 503, second attempt credential removed -> credential_missing, 1 stream call
    {
      const breakers = new BreakerRegistry(clock);
      let currentKey: string | undefined = "sk-ant-valid-key-1234567890";
      const secrets: SecretProvider = {
        get: (n) => (n === "ANTHROPIC_API_KEY" ? currentKey : undefined),
        allValues: () => (currentKey ? [currentKey] : []),
      };
      const { provider, streamCalls } = makeScriptedMockProvider({
        requiresApiKey: true,
        secretName: "ANTHROPIC_API_KEY",
        streamHandlers: [
          () => {
            currentKey = undefined;
            return { ok: false, error_kind: "http_5xx", http_status: 503 };
          },
        ],
      });
      const rt = createPiAgentRuntime({
        provider,
        goalView: makeGoalView(),
        breakers,
        secrets,
        logger: makeLogger(),
        clock,
      });
      setTestSleep(rt, noWait);
      const res = await rt.runTurn({ ...makeTurnReq(), signal: new AbortController().signal, onEvent: async () => {} });
      expect(res).toMatchObject({ kind: "failed", failure: "llm_unavailable", detail: "credential_missing" });
      expect(streamCalls.n).toBe(1);
    }
  });

  it("verifies explicit credentials, temperature 0, count endpoints, and streaming on local HTTP transport for both anthropic and openai (C5-LLM-03a/b)", async () => {
    const recorded: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = [];
    const sseResp = (chunks: string[]): Response => {
      const enc = new TextEncoder();
      return new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            for (const ch of chunks) c.enqueue(enc.encode(ch));
            c.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    };

    const fakeFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const headers = new Headers(init?.headers);
      const auth = headers.get("x-api-key") ?? headers.get("authorization");
      recorded.push({ url, auth, body });

      if (url.includes("/count_tokens")) {
        return new Response(JSON.stringify({ input_tokens: 80 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/responses/input_tokens")) {
        return new Response(JSON.stringify({ object: "response.input_tokens", input_tokens: 90 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/v1/messages")) {
        return sseResp([
          `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-4-5", content: [], stop_reason: null, usage: { input_tokens: 80, output_tokens: 1 } } })}\n\n`,
          `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "classify", input: {} } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"size":"small","reason":"ok"}' } })}\n\n`,
          `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
          `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 12 } })}\n\n`,
          `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
        ]);
      }
      if (url.includes("/responses")) {
        return sseResp([
          `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_1", status: "in_progress", model: "gpt-4o" } })}\n\n`,
          `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { id: "fc_1", type: "function_call", call_id: "call_1", name: "classify", arguments: "" } })}\n\n`,
          `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: "fc_1", output_index: 0, delta: '{"size":"large","reason":"oai"}' })}\n\n`,
          `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { id: "fc_1", type: "function_call", call_id: "call_1", name: "classify", arguments: '{"size":"large","reason":"oai"}' } })}\n\n`,
          `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_1", status: "completed", model: "gpt-4o", output: [{ id: "fc_1", type: "function_call", call_id: "call_1", name: "classify", arguments: '{"size":"large","reason":"oai"}' }], usage: { input_tokens: 90, output_tokens: 15, total_tokens: 105 } } })}\n\n`,
        ]);
      }
      return new Response("not found", { status: 404 });
    };

    const baseUrl = "http://127.0.0.1:18080";
    const origAnt = process.env["ANTHROPIC_API_KEY"];
    const origOai = process.env["OPENAI_API_KEY"];
    process.env["ANTHROPIC_API_KEY"] = "ENV_TRAP_ANT_SHOULD_NEVER_BE_SENT";
    process.env["OPENAI_API_KEY"] = "ENV_TRAP_OAI_SHOULD_NEVER_BE_SENT";

    try {
      const secrets: SecretProvider = {
        get: (n) =>
          n === "ANTHROPIC_API_KEY"
            ? "SECRET_PROVIDER_ANT_KEY_123456"
            : n === "OPENAI_API_KEY"
              ? "SECRET_PROVIDER_OAI_KEY_123456"
              : undefined,
        allValues: () => ["SECRET_PROVIDER_ANT_KEY_123456", "SECRET_PROVIDER_OAI_KEY_123456"],
      };
      const { clock } = makeFakeClock(1000);
      const breakers = new BreakerRegistry(clock);

      const ant = createAnthropicProvider({ model: "claude-sonnet-4-5", base_url: baseUrl, fetch: fakeFetch });
      const rtAnt = createPiAgentRuntime({
        provider: ant.provider,
        goalView: makeGoalView(),
        breakers,
        secrets,
        logger: makeLogger(),
        clock,
      });
      const rAnt = await rtAnt.runTurn({ ...makeTurnReq(), signal: new AbortController().signal, onEvent: async () => {} });
      expect(rAnt.kind).toBe("decision");
      await ant.dispose();

      const oai = createOpenAIProvider({ model: "gpt-4o", base_url: `${baseUrl}/v1`, fetch: fakeFetch });
      const rtOai = createPiAgentRuntime({
        provider: oai.provider,
        goalView: makeGoalView(),
        breakers,
        secrets,
        logger: makeLogger(),
        clock,
      });
      const rOai = await rtOai.runTurn({ ...makeTurnReq(), signal: new AbortController().signal, onEvent: async () => {} });
      expect(rOai.kind).toBe("decision");
      await oai.dispose();

      // Verify explicit headers, temperature: 0, count calls, and zero env key leakage
      expect(recorded.some((r) => r.url.includes("/count_tokens") && r.auth === "SECRET_PROVIDER_ANT_KEY_123456")).toBe(true);
      expect(recorded.some((r) => r.url.includes("/v1/messages") && !r.url.includes("count") && r.auth === "SECRET_PROVIDER_ANT_KEY_123456" && r.body["temperature"] === 0)).toBe(true);
      expect(recorded.some((r) => r.url.includes("/responses/input_tokens") && r.auth === "Bearer SECRET_PROVIDER_OAI_KEY_123456")).toBe(true);
      expect(recorded.some((r) => r.url.endsWith("/responses") && r.auth === "Bearer SECRET_PROVIDER_OAI_KEY_123456" && r.body["temperature"] === 0)).toBe(true);
      expect(JSON.stringify(recorded)).not.toContain("ENV_TRAP_");
    } finally {
      if (origAnt === undefined) delete process.env["ANTHROPIC_API_KEY"];
      else process.env["ANTHROPIC_API_KEY"] = origAnt;
      if (origOai === undefined) delete process.env["OPENAI_API_KEY"];
      else process.env["OPENAI_API_KEY"] = origOai;
    }
  });
});
