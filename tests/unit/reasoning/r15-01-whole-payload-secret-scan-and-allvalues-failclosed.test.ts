import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  LLMProviderFactory,
  type BuiltContext,
  type GoalView,
  type LLMProvider,
  type LLMRequestPayload,
  type Logger,
  type SecretProvider,
  type Telemetry,
  type TurnRequest,
} from "../../../src/reasoning/index.js";
import { createStepExecutor } from "../../../src/reasoning/testing.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";

afterEach(() => {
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
        state: "classify",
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

function makeTurnReq(suffix: string, user = "USR"): TurnRequest {
  const context: BuiltContext = {
    prompt_version: "p1",
    system: "SYS",
    user,
  };
  return {
    goal_id: GOAL_A,
    turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${suffix}`,
    phase: "classify",
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: ["classify", "stop"],
    context,
    budget_remaining_tokens: 100000,
    deadline_ms: 30000,
  };
}

function makeOpenAiClassifySse(argsJson = '{"size":"small","reason":"ok"}'): string {
  const item = {
    type: "function_call",
    id: "fc_r15_01",
    call_id: "call_r15_01",
    name: "classify",
    arguments: argsJson,
  };
  return [
    `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_r15", status: "in_progress", model: "gpt-test" } })}\n\n`,
    `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } })}\n\n`,
    `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: argsJson })}\n\n`,
    `event: response.function_call_arguments.done\ndata: ${JSON.stringify({ type: "response.function_call_arguments.done", item_id: item.id, output_index: 0, arguments: argsJson })}\n\n`,
    `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item })}\n\n`,
    `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_r15", status: "completed", model: "gpt-test", output: [item], usage: { input_tokens: 45, output_tokens: 12, total_tokens: 57 } } })}\n\n`,
  ].join("");
}

function makeAnthropicClassifySse(argsJson = '{"size":"small","reason":"ok"}'): string {
  return [
    `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_r15", type: "message", role: "assistant", content: [], model: "claude-test", stop_reason: null, stop_sequence: null, usage: { input_tokens: 45, output_tokens: 0 } } })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_r15", name: "classify", input: {} } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: argsJson } })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 12 } })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
  ].join("");
}

function makeRecordingTelemetry(): {
  telemetry: Telemetry;
  spans: Array<{ name: string; attrs: Record<string, string | number | boolean> }>;
} {
  const spans: Array<{ name: string; attrs: Record<string, string | number | boolean> }> = [];
  const telemetry: Telemetry = {
    startSpan(name, attrs) {
      const rec = { name, attrs: { ...(attrs ?? {}) } };
      spans.push(rec);
      return {
        setAttribute(k, v) {
          rec.attrs[k] = v;
        },
        end() {},
      };
    },
    metric() {},
  };
  return { telemetry, spans };
}

describe("R15-01 (Auditor 1 #2 & Auditor 2 #1/#2): whole-payload secret scan & fail-closed allValues()", () => {
  it("blocks active >=8-byte secret fragments in payload.model, payload.tools, and payload.tool_choice with 0 wire sends and 0 span leaks", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const modelFrag = "mod8frag";
    const oaiSecret = `sk-oai-live-${modelFrag}-999999`;
    const antSecret = `sk-ant-live-${modelFrag}-888888`;

    // 1a. Real OpenAI adapter with sensitive fragment inside `model`
    {
      let wireCalls = 0;
      const customFetch: typeof globalThis.fetch = async (input) => {
        wireCalls += 1;
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith("/responses/input_tokens")) {
          return new Response(JSON.stringify({ input_tokens: 45 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(makeOpenAiClassifySse(), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      };

      const { telemetry, spans } = makeRecordingTelemetry();
      const prov = LLMProviderFactory.create("openai", {
        model: `gpt-${modelFrag}-preview`,
        base_url: "https://oai-r15-01-model.local/v1",
        fetch: customFetch,
      });
      await prov.start();
      const rt = AgentRuntimeFactory.create("pi", {
        provider: prov.provider,
        goalView: makeGoalView(),
        breakers: new BreakerRegistry(),
        secrets: {
          get: (k) => (k === "OPENAI_API_KEY" ? oaiSecret : undefined),
          allValues: () => [oaiSecret],
        },
        logger: makeLogger(),
        telemetry,
      });
      await rt.start();
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("1A01"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      await rt.dispose();
      await prov.dispose();

      expect(res).toEqual({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "adapter_internal_error",
        invalid_args_preview: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      });
      expect(wireCalls).toBe(0);
      expect(spans.filter((s) => s.name.startsWith("llm."))).toHaveLength(0);
      expect(spans.map((s) => s.name)).toEqual(["reasoning.turn"]);
      expect(JSON.stringify(spans)).not.toContain(modelFrag);
    }

    // 1b. Real Anthropic adapter with sensitive fragment inside `model`
    {
      let wireCalls = 0;
      const customFetch: typeof globalThis.fetch = async (input) => {
        wireCalls += 1;
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith("/v1/messages/count_tokens")) {
          return new Response(JSON.stringify({ input_tokens: 45 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(makeAnthropicClassifySse(), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      };

      const { telemetry, spans } = makeRecordingTelemetry();
      const prov = LLMProviderFactory.create("anthropic", {
        model: `claude-${modelFrag}-sonnet`,
        base_url: "https://ant-r15-01-model.local",
        fetch: customFetch,
      });
      await prov.start();
      const rt = AgentRuntimeFactory.create("pi", {
        provider: prov.provider,
        goalView: makeGoalView(),
        breakers: new BreakerRegistry(),
        secrets: {
          get: (k) => (k === "ANTHROPIC_API_KEY" ? antSecret : undefined),
          allValues: () => [antSecret],
        },
        logger: makeLogger(),
        telemetry,
      });
      await rt.start();
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("1A02"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      await rt.dispose();
      await prov.dispose();

      expect(res).toEqual({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "adapter_internal_error",
        invalid_args_preview: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      });
      expect(wireCalls).toBe(0);
      expect(spans.filter((s) => s.name.startsWith("llm."))).toHaveLength(0);
      expect(spans.map((s) => s.name)).toEqual(["reasoning.turn"]);
      expect(JSON.stringify(spans)).not.toContain(modelFrag);
    }

    // 1c. Real OpenAI adapter with sensitive fragment inside `tools` description
    {
      const toolFrag = "tool8frg";
      const toolSecret = `sk-oai-live-${toolFrag}-777777`;
      let wireCalls = 0;
      const customFetch: typeof globalThis.fetch = async () => {
        wireCalls += 1;
        return new Response(JSON.stringify({ input_tokens: 45 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      };
      const prov = LLMProviderFactory.create("openai", {
        model: "gpt-clean",
        base_url: "https://oai-r15-01-tools.local/v1",
        fetch: customFetch,
      });
      await prov.start();
      const rt = AgentRuntimeFactory.create("pi", {
        provider: prov.provider,
        goalView: makeGoalView(),
        breakers: new BreakerRegistry(),
        secrets: {
          get: (k) => (k === "OPENAI_API_KEY" ? toolSecret : undefined),
          allValues: () => [toolSecret],
        },
        logger: makeLogger(),
        tool_descriptions: {
          classify: `Classify task (${toolFrag})`,
        },
      });
      await rt.start();
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("1A03"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      await rt.dispose();
      await prov.dispose();

      expect(res).toEqual({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "adapter_internal_error",
        invalid_args_preview: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      });
      expect(wireCalls).toBe(0);
    }

    // 1d. Direct stepExecutor with sensitive fragment inside `tool_choice` and extra enumerable property
    {
      const tcFrag = "choice8x";
      const tcSecret = `sk-extra-live-${tcFrag}-666666`;
      let providerCalls = 0;
      const stubProvider: LLMProvider = {
        providerId: "openai",
        hostKey: "stub.local",
        model: "gpt-clean",
        maxOutputTokens: 1024,
        marginPct: 10,
        marginAbs: 64,
        guardTokens: 256,
        countTimeoutMs: 5000,
        attemptTimeoutMs: 10000,
        requiresApiKey: true,
        secretName: "OPENAI_API_KEY",
        async countInputTokens() {
          providerCalls += 1;
          return { ok: true, input_tokens: 10 };
        },
        async stream() {
          providerCalls += 1;
          return {
            ok: true,
            tool_calls: [],
            text: "ok",
            stop_reason: "stop",
            usage: { input_tokens: 10, output_tokens: 5 },
          };
        },
      };
      const exec = createStepExecutor({ breakers: new BreakerRegistry() });
      const payloadWithChoice: Omit<LLMRequestPayload, "max_tokens"> = {
        model: "gpt-clean",
        system: "SYS",
        messages: [{ role: "user", content: "USR" }],
        tools: [],
        tool_choice: `force-${tcFrag}` as LLMRequestPayload["tool_choice"],
      };
      const out = await exec({
        provider: stubProvider,
        payload: payloadWithChoice,
        logicalStep: 1,
        attemptsSoFar: 0,
        maxAttempts: 16,
        budgetRemainingTokens: 50000,
        tokensUsedSoFar: 0,
        deadlineAt: Date.now() + 30000,
        isFirstAttemptOfTurn: true,
        clock: { now: () => Date.now() },
        secrets: {
          get: (k) => (k === "OPENAI_API_KEY" ? tcSecret : undefined),
          allValues: () => [tcSecret],
        },
        signal: new AbortController().signal,
      });
      expect(out.terminalFailure).toEqual({
        failure: "llm_unavailable",
        detail: "adapter_internal_error",
      });
      expect(providerCalls).toBe(0);

      // 1e. Extra top-level enumerable payload key (value AND key name) with clean `tool_choice: "auto"`
      const extraValFrag = "extval8q";
      const extraValSecret = `sk-extra-val-${extraValFrag}-555555`;
      const { telemetry: extraTel, spans: extraSpans } = makeRecordingTelemetry();
      const payloadWithExtraVal = {
        model: "gpt-clean",
        system: "SYS",
        messages: [{ role: "user", content: "USR" }],
        tools: [],
        tool_choice: "auto",
        extra_meta: { nested: { tag: `hdr-${extraValFrag}` } },
      } as unknown as Omit<LLMRequestPayload, "max_tokens">;
      const outExtraVal = await exec({
        provider: stubProvider,
        payload: payloadWithExtraVal,
        logicalStep: 1,
        attemptsSoFar: 0,
        maxAttempts: 16,
        budgetRemainingTokens: 50000,
        tokensUsedSoFar: 0,
        deadlineAt: Date.now() + 30000,
        isFirstAttemptOfTurn: true,
        clock: { now: () => Date.now() },
        telemetry: extraTel,
        secrets: {
          get: (k) => (k === "OPENAI_API_KEY" ? extraValSecret : undefined),
          allValues: () => [extraValSecret],
        },
        signal: new AbortController().signal,
      });
      expect(outExtraVal.terminalFailure).toEqual({
        failure: "llm_unavailable",
        detail: "adapter_internal_error",
      });
      expect(providerCalls).toBe(0);
      expect(extraSpans).toHaveLength(0);

      const extraKeyFrag = "extkey8z";
      const extraKeySecret = `sk-extra-key-${extraKeyFrag}-444444`;
      const payloadWithExtraKey = {
        model: "gpt-clean",
        system: "SYS",
        messages: [{ role: "user", content: "USR" }],
        tools: [],
        tool_choice: "auto",
        [`meta_${extraKeyFrag}`]: "clean-value",
      } as unknown as Omit<LLMRequestPayload, "max_tokens">;
      const outExtraKey = await exec({
        provider: stubProvider,
        payload: payloadWithExtraKey,
        logicalStep: 1,
        attemptsSoFar: 0,
        maxAttempts: 16,
        budgetRemainingTokens: 50000,
        tokensUsedSoFar: 0,
        deadlineAt: Date.now() + 30000,
        isFirstAttemptOfTurn: true,
        clock: { now: () => Date.now() },
        telemetry: extraTel,
        secrets: {
          get: (k) => (k === "OPENAI_API_KEY" ? extraKeySecret : undefined),
          allValues: () => [extraKeySecret],
        },
        signal: new AbortController().signal,
      });
      expect(outExtraKey.terminalFailure).toEqual({
        failure: "llm_unavailable",
        detail: "adapter_internal_error",
      });
      expect(providerCalls).toBe(0);
      expect(extraSpans).toHaveLength(0);
    }
  });

  it("fails closed with adapter_internal_error and 0 additional wire sends when secrets.allValues() rejects before count, before attempt 0, or before retry 1", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const oaiKey = "sk-oai-live-primary-clean-111111";
    const otherFrag = "other9xy";
    const otherSecret = `sk-ant-live-${otherFrag}-222222`;

    // Window A: initial turn allValues() succeeds without otherSecret; subsequent refresh before count rejects.
    {
      let countCalls = 0;
      let streamCalls = 0;
      let allValuesCalls = 0;
      const customFetch: typeof globalThis.fetch = async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith("/responses/input_tokens")) {
          countCalls += 1;
          return new Response(JSON.stringify({ input_tokens: 45 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        streamCalls += 1;
        return new Response(makeOpenAiClassifySse(), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      };

      const prov = LLMProviderFactory.create("openai", {
        model: "gpt-test",
        base_url: "https://oai-r15-01-winA.local/v1",
        fetch: customFetch,
      });
      await prov.start();
      const secrets: SecretProvider = {
        get: (k) => (k === "OPENAI_API_KEY" ? oaiKey : otherSecret),
        allValues: async () => {
          allValuesCalls += 1;
          if (allValuesCalls === 1) return [oaiKey];
          throw new Error("vault_unavailable_before_count");
        },
      };
      const rt = AgentRuntimeFactory.create("pi", {
        provider: prov.provider,
        goalView: makeGoalView(),
        breakers: new BreakerRegistry(),
        secrets,
        logger: makeLogger(),
      });
      await rt.start();
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("1B01", `clean prompt referencing ${otherFrag}`),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      await rt.dispose();
      await prov.dispose();

      expect(res).toEqual({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "adapter_internal_error",
        invalid_args_preview: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      });
      expect(countCalls).toBe(0);
      expect(streamCalls).toBe(0);
    }

    // Window B: count succeeds, then allValues() rejects before stream attempt 0 under a half-open-ready
    // breaker -> 0 stream calls AND 0 half-open probe slot consumption.
    {
      let countCalls = 0;
      let streamCalls = 0;
      let failAllValuesNow = false;
      const customFetch: typeof globalThis.fetch = async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith("/responses/input_tokens")) {
          countCalls += 1;
          failAllValuesNow = true;
          return new Response(JSON.stringify({ input_tokens: 45 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        streamCalls += 1;
        return new Response(makeOpenAiClassifySse(), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      };

      const fakeNow = 35_000;
      const clock = { now: () => fakeNow };
      const breakers = new BreakerRegistry(clock, 30_000);
      const bKey = { providerId: "openai", hostKey: "oai-r15-01-winb.local" };
      for (let i = 0; i < 5; i += 1) {
        const slot = breakers.tryClaimSendSlot(bKey, 1_000);
        if (slot.ok) breakers.recordFailure(bKey, slot, "http_5xx", 1_000);
      }
      expect(breakers.getState(bKey)).toBe("open");
      expect(breakers.isOpenOrProbeBusy(bKey, fakeNow)).toBe(false);
      const genBefore = breakers.getGeneration(bKey);

      const prov = LLMProviderFactory.create("openai", {
        model: "gpt-test",
        base_url: "https://oai-r15-01-winB.local/v1",
        fetch: customFetch,
      });
      await prov.start();
      const secrets: SecretProvider = {
        get: (k) => (k === "OPENAI_API_KEY" ? oaiKey : otherSecret),
        allValues: async () => {
          if (failAllValuesNow) {
            throw new Error("vault_unavailable_before_stream0");
          }
          return [oaiKey];
        },
        version: 1,
      } as SecretProvider;
      const rt = AgentRuntimeFactory.create("pi", {
        provider: prov.provider,
        goalView: makeGoalView(),
        breakers,
        clock,
        secrets,
        logger: makeLogger(),
      });
      await rt.start();
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("1B02", `prompt with ${otherFrag}`),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      await rt.dispose();
      await prov.dispose();

      expect(res).toEqual({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "adapter_internal_error",
        invalid_args_preview: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      });
      expect(countCalls).toBe(1);
      expect(streamCalls).toBe(0);
      expect(breakers.getGeneration(bKey)).toBe(genBefore);
      expect(breakers.isOpenOrProbeBusy(bKey, fakeNow)).toBe(false);
      const probeAfter = breakers.tryClaimSendSlot(bKey, fakeNow);
      expect(probeAfter).toMatchObject({ ok: true, isProbe: true });
    }

    // Window C: step 1 succeeds (get_goal, charging usage 45/12), step 2 attempt 0 hits HTTP 500,
    // then allValues() rejects before retry attempt 1 -> 0 retry sends, intact prior usage (45/12).
    {
      let countCalls = 0;
      let streamCalls = 0;
      let failAllValuesNow = false;
      const getGoalItem = {
        type: "function_call",
        id: "fc_r15_ro",
        call_id: "call_r15_ro",
        name: "get_goal",
        arguments: "{}",
      };
      const getGoalSse = [
        `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_ro", status: "in_progress", model: "gpt-test" } })}\n\n`,
        `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { ...getGoalItem, arguments: "" } })}\n\n`,
        `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: getGoalItem.id, output_index: 0, delta: "{}" })}\n\n`,
        `event: response.function_call_arguments.done\ndata: ${JSON.stringify({ type: "response.function_call_arguments.done", item_id: getGoalItem.id, output_index: 0, arguments: "{}" })}\n\n`,
        `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: getGoalItem })}\n\n`,
        `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_ro", status: "completed", model: "gpt-test", output: [getGoalItem], usage: { input_tokens: 45, output_tokens: 12, total_tokens: 57 } } })}\n\n`,
      ].join("");

      const customFetch: typeof globalThis.fetch = async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith("/responses/input_tokens")) {
          countCalls += 1;
          return new Response(JSON.stringify({ input_tokens: 45 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        streamCalls += 1;
        if (streamCalls === 1) {
          return new Response(getGoalSse, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        if (streamCalls === 2) {
          failAllValuesNow = true;
          return new Response(JSON.stringify({ error: { message: "transient 500" } }), {
            status: 500,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(makeOpenAiClassifySse(), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      };

      const prov = LLMProviderFactory.create("openai", {
        model: "gpt-test",
        base_url: "https://oai-r15-01-winC.local/v1",
        fetch: customFetch,
      });
      await prov.start();
      const rt = AgentRuntimeFactory.create("pi", {
        provider: prov.provider,
        goalView: makeGoalView(),
        breakers: new BreakerRegistry(),
        secrets: {
          get: (k) => (k === "OPENAI_API_KEY" ? oaiKey : otherSecret),
          allValues: async () => {
            if (failAllValuesNow) {
              throw new Error("vault_unavailable_before_retry1");
            }
            return [oaiKey];
          },
          version: 1,
        } as SecretProvider,
        logger: makeLogger(),
        sleep: async () => {},
      });
      await rt.start();
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("1B03", `prompt with ${otherFrag}`),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      await rt.dispose();
      await prov.dispose();

      // Step 1 billed actual (45/12) + Step 2 attempt 0 HTTP 500 billed reservedInput (45 + 512 = 557 / 0) = 602/12;
      // blocked retry attempt 1 adds 0 wire sends and 0 usage.
      expect(res).toEqual({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "adapter_internal_error",
        invalid_args_preview: null,
        usage: { input_tokens: 602, output_tokens: 12 },
      });
      expect(countCalls).toBe(2);
      expect(streamCalls).toBe(2);
    }
  });

  it("aborts cleanly with 0 additional wire sends when cancelled while secrets.allValues() is pending", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const oaiKey = "sk-oai-live-cancel-clean-333333";
    let countCalls = 0;
    let streamCalls = 0;
    let hangAllValues = false;
    let notifyAllValuesHanging: (() => void) | undefined;
    const allValuesHanging = new Promise<void>((resolve) => {
      notifyAllValuesHanging = resolve;
    });

    const customFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/responses/input_tokens")) {
        countCalls += 1;
        hangAllValues = true;
        return new Response(JSON.stringify({ input_tokens: 45 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      streamCalls += 1;
      return new Response(makeOpenAiClassifySse(), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };

    const prov = LLMProviderFactory.create("openai", {
      model: "gpt-test",
      base_url: "https://oai-r15-01-cancel.local/v1",
      fetch: customFetch,
    });
    await prov.start();
    const rt = AgentRuntimeFactory.create("pi", {
      provider: prov.provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: {
        get: (k) => (k === "OPENAI_API_KEY" ? oaiKey : undefined),
        allValues: async () => {
          if (hangAllValues) {
            notifyAllValuesHanging?.();
            return new Promise<string[]>(() => {});
          }
          return [oaiKey];
        },
        version: 1,
      } as SecretProvider,
      logger: makeLogger(),
    });
    await rt.start();

    const ac = new AbortController();
    const turnPromise = rt.runtime.runTurn({
      ...makeTurnReq("1C01"),
      signal: ac.signal,
      onEvent: async () => {},
    });

    await allValuesHanging;
    ac.abort("kill");

    const res = await turnPromise;
    await rt.dispose();
    await prov.dispose();

    expect(res).toEqual({
      kind: "aborted",
      abort_reason: "kill",
      usage: { input_tokens: 0, output_tokens: 0 },
    });
    expect(countCalls).toBe(1);
    expect(streamCalls).toBe(0);
  });
});
