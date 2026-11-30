import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  MAX_TOOL_RESULT_BYTES,
  executeReadOnlyTool,
  type BuiltContext,
  type GoalView,
  type LLMCallOptions,
  type LLMProvider,
  type Logger,
  type MonotonicClock,
  type SecretProvider,
  type TurnEvent,
  type TurnRequest,
} from "../../../src/reasoning/index.js";
import { stampPointerOwnership } from "./helpers/ownership-fakes.js";
import { createAnthropicProvider, createOpenAIProvider } from "../../../src/reasoning/testing.js";
import {
  containsSensitiveMaterial,
  valueContainsSensitiveMaterial,
} from "../../../src/reasoning/domain/sanitization.js";
import {
  executeReadOnlyToolDetailed,
  renderToolResultForReplayAsync,
} from "../../../src/reasoning/application/tools.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const PTR_A = `artifact:${"a".repeat(64)}`;
const EV_PTR_A = "event:e_01ARZ3NDEKTSV4RRFFQ69G5FCX";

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

function makeTurnReq(
  goalId: string,
  turnSuffix: string,
  allowedTools: TurnRequest["allowed_tools"],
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
    deadline_ms: 10_000,
  };
}

function escapeHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function makeSseResponse(chunks: readonly string[]): Response {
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
}

function assertBalancedUntrusted(content: string, expectedSource: string): void {
  expect(Buffer.byteLength(content, "utf8")).toBeLessThanOrEqual(MAX_TOOL_RESULT_BYTES);
  const opens = content.match(/<untrusted\b[^>]*>/g) ?? [];
  const closes = content.match(/<\/untrusted>/g) ?? [];
  expect(opens.length).toBe(1);
  expect(closes.length).toBe(1);
  expect(opens[0]).toContain(`source="${expectedSource}"`);
  expect(content.endsWith("</untrusted>")).toBe(true);
}

describe("R28-01 (A1 C1): already-HTML-escaped known secrets are redacted before wrapping and caught by multi-layer outbound guards", () => {
  // Every literal span between HTML-escapable chars is 2 bytes (< 8-byte fragment threshold),
  // so raw-only secret matching fails whenever the evidence source already HTML-escaped the secret.
  const secret = `s1<s2&s3>"s4's5`;
  const namedEscaped = `s1&lt;s2&amp;s3&gt;&quot;s4&#39;s5`;
  const hexEscaped = `s1&#x3c;s2&#x26;s3&#x3e;&#x22;s4&#x27;s5`;
  const doubleEscapedInSource = escapeHtml(namedEscaped);
  const wrappedNamedEscaped = escapeHtml(namedEscaped);
  const wrappedHexEscaped = escapeHtml(hexEscaped);
  const wrappedDoubleEscaped = escapeHtml(doubleEscapedInSource);

  const forbiddenForms = [
    secret,
    namedEscaped,
    hexEscaped,
    doubleEscapedInSource,
    wrappedNamedEscaped,
    wrappedHexEscaped,
    wrappedDoubleEscaped,
    "s1&lt;s2&amp;s3",
    "s1&amp;lt;s2&amp;amp;s3",
    "s1&amp;#x3c;s2&amp;#x26;s3",
  ];

  function assertContainsNoSecretForms(text: string, label: string): void {
    for (const form of forbiddenForms) {
      expect(text, `${label} leaked reversible form "${form}"`).not.toContain(form);
    }
  }

  it("redacts pre-HTML-escaped known secrets (named, decimal, hex, multi-layer) in read_evidence & replay while preserving surrounding content", async () => {
    const artLines = [
      `before-named ${namedEscaped} after-named keep-benign a &lt; b &amp; c`,
      `before-hex ${hexEscaped} after-hex`,
      `before-double ${doubleEscapedInSource} after-double`,
    ];
    const eventJson = JSON.stringify({
      type: "worker.exited",
      detail: `ev-prefix ${namedEscaped} ev-mid ${hexEscaped} ev-suffix`,
    });

    const goalView: GoalView = {
      async getGoal() {
        return {
          goal_id: GOAL_A,
          tenant_id: "default",
          fixture: "fix-math",
          scenario: "s1",
          origin: "fixture",
          state: "dispatch",
          objective: `obj ${namedEscaped} ok`,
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
      async readPointer(_goalId, pointer) {
        if (pointer === PTR_A) {
          return stampPointerOwnership({ source: "ci_log", lines: artLines }, pointer, "default", GOAL_A);
        }
        if (pointer === EV_PTR_A) {
          return stampPointerOwnership({ source: "event", lines: [eventJson] }, pointer, "default", GOAL_A);
        }
        return null;
      },
      async readEvent() {
        return null;
      },
      async listEvents() {
        return [];
      },
    };

    const sig = new AbortController().signal;
    const ctx = { goal_id: GOAL_A, goalView, known: [secret], logger: makeLogger() };

    const artRes = await executeReadOnlyTool("read_evidence", { pointer: PTR_A }, ctx, sig);
    expect(artRes.ok).toBe(true);
    assertBalancedUntrusted(artRes.content, "ci_log");
    assertContainsNoSecretForms(artRes.content, "read_evidence(artifact)");
    expect(artRes.content).toContain("before-named [REDACTED:known_secret] after-named keep-benign a &amp;lt; b &amp;amp; c");
    expect(artRes.content).toContain("before-hex [REDACTED:known_secret] after-hex");
    expect(artRes.content).toContain("before-double [REDACTED:known_secret] after-double");

    const evRes = await executeReadOnlyTool("read_evidence", { pointer: EV_PTR_A }, ctx, sig);
    expect(evRes.ok).toBe(true);
    assertBalancedUntrusted(evRes.content, "event");
    assertContainsNoSecretForms(evRes.content, "read_evidence(event)");
    expect(evRes.content).toContain("ev-prefix [REDACTED:known_secret] ev-mid [REDACTED:known_secret] ev-suffix");

    // Also verify mid-turn rotation replay starting from known: [] -> re-redacted with [secret]
    const detailed = await executeReadOnlyToolDetailed(
      "read_evidence",
      { pointer: PTR_A },
      { ...ctx, known: [] },
      sig,
    );
    expect(detailed.ok).toBe(true);
    expect(detailed.replayPayload).toBeDefined();
    const replayed = await renderToolResultForReplayAsync(
      detailed.replayPayload!,
      [secret],
      { signal: sig },
    );
    assertBalancedUntrusted(replayed, "ci_log");
    assertContainsNoSecretForms(replayed, "replay(artifact)");
    expect(replayed).toContain("before-named [REDACTED:known_secret] after-named");
    expect(replayed).toContain("before-hex [REDACTED:known_secret] after-hex");
    expect(replayed).toContain("before-double [REDACTED:known_secret] after-double");
  });

  it("outbound secret guards detect multi-layer HTML-escaped secrets across payload, raw wire text, and parsed wire JSON", () => {
    const payloadObj = {
      messages: [
        {
          role: "tool_result",
          content: `<untrusted source="ci_log" id="${PTR_A}">line: ${wrappedNamedEscaped}</untrusted>`,
        },
      ],
    };
    const wireText = JSON.stringify(payloadObj);
    const parsedWire: unknown = JSON.parse(wireText);

    expect(valueContainsSensitiveMaterial(payloadObj, [secret])).toBe(true);
    expect(containsSensitiveMaterial(wireText, [secret])).toBe(true);
    expect(valueContainsSensitiveMaterial(parsedWire, [secret])).toBe(true);

    // 3-layer (double-escaped source wrapped once) and numeric hex entity wrapped once
    expect(containsSensitiveMaterial(`x ${wrappedDoubleEscaped} y`, [secret])).toBe(true);
    expect(containsSensitiveMaterial(`x ${wrappedHexEscaped} y`, [secret])).toBe(true);
    expect(containsSensitiveMaterial(JSON.stringify({ body: wrappedDoubleEscaped }), [secret])).toBe(true);
  });

  it("strips pre-HTML-escaped known secrets from onEvent previews and recorded Anthropic & OpenAI count + completion wire requests", async () => {
    const artLines = [
      `ci-line-1 ${namedEscaped} end1`,
      `ci-line-2 ${hexEscaped} end2`,
      `ci-line-3 ${doubleEscapedInSource} end3`,
    ];
    const eventJson = JSON.stringify({
      type: "worker.exited",
      message: `ev-line ${namedEscaped} end-ev`,
    });

    const goalView: GoalView = {
      async getGoal() {
        return {
          goal_id: GOAL_A,
          tenant_id: "default",
          fixture: "fix-math",
          scenario: "s1",
          origin: "fixture",
          state: "dispatch",
          objective: "check logs",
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
      async readPointer(_goalId, pointer) {
        if (pointer === PTR_A) {
          return stampPointerOwnership({ source: "ci_log", lines: artLines }, pointer, "default", GOAL_A);
        }
        if (pointer === EV_PTR_A) {
          return stampPointerOwnership({ source: "event", lines: [eventJson] }, pointer, "default", GOAL_A);
        }
        return null;
      },
      async readEvent() {
        return null;
      },
      async listEvents() {
        return [];
      },
    };

    const antKey = "sk-ant-r28-01-test-key-0123456789";
    const oaiKey = "sk-oai-r28-01-test-key-0123456789";

    const runWithProvider = async (kind: "anthropic" | "openai", turnSuffix: string) => {
      const recorded: Array<{ url: string; rawBody: string; parsedBody: unknown }> = [];
      let streamStep = 0;

      const fakeFetch: typeof globalThis.fetch = async (input, init) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const rawBody = String(init?.body ?? "{}");
        recorded.push({ url, rawBody, parsedBody: JSON.parse(rawBody) as unknown });

        if (url.includes("/count_tokens")) {
          return new Response(JSON.stringify({ input_tokens: 80 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("/responses/input_tokens")) {
          return new Response(JSON.stringify({ object: "response.input_tokens", input_tokens: 80 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }

        streamStep += 1;
        if (kind === "anthropic") {
          if (streamStep === 1) {
            return makeSseResponse([
              `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-4-5", content: [], stop_reason: null, usage: { input_tokens: 80, output_tokens: 1 } } })}\n\n`,
              `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "read_evidence", input: {} } })}\n\n`,
              `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ pointer: PTR_A }) } })}\n\n`,
              `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
              `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_2", name: "read_evidence", input: {} } })}\n\n`,
              `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: JSON.stringify({ pointer: EV_PTR_A }) } })}\n\n`,
              `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 1 })}\n\n`,
              `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 18 } })}\n\n`,
              `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
            ]);
          }
          return makeSseResponse([
            `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_2", type: "message", role: "assistant", model: "claude-sonnet-4-5", content: [], stop_reason: null, usage: { input_tokens: 95, output_tokens: 1 } } })}\n\n`,
            `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_3", name: "stop", input: {} } })}\n\n`,
            `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ reason_code: "bad_input", summary: "done" }) } })}\n\n`,
            `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
            `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 12 } })}\n\n`,
            `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
          ]);
        }

        if (streamStep === 1) {
          const arg1 = JSON.stringify({ pointer: PTR_A });
          const arg2 = JSON.stringify({ pointer: EV_PTR_A });
          return makeSseResponse([
            `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_1", status: "in_progress", model: "gpt-4o" } })}\n\n`,
            `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { id: "fc_1", type: "function_call", call_id: "call_1", name: "read_evidence", arguments: "" } })}\n\n`,
            `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: "fc_1", output_index: 0, delta: arg1 })}\n\n`,
            `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { id: "fc_1", type: "function_call", call_id: "call_1", name: "read_evidence", arguments: arg1 } })}\n\n`,
            `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 1, item: { id: "fc_2", type: "function_call", call_id: "call_2", name: "read_evidence", arguments: "" } })}\n\n`,
            `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: "fc_2", output_index: 1, delta: arg2 })}\n\n`,
            `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 1, item: { id: "fc_2", type: "function_call", call_id: "call_2", name: "read_evidence", arguments: arg2 } })}\n\n`,
            `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_1", status: "completed", model: "gpt-4o", output: [{ id: "fc_1", type: "function_call", call_id: "call_1", name: "read_evidence", arguments: arg1 }, { id: "fc_2", type: "function_call", call_id: "call_2", name: "read_evidence", arguments: arg2 }], usage: { input_tokens: 80, output_tokens: 20, total_tokens: 100 } } })}\n\n`,
          ]);
        }
        const stopArg = JSON.stringify({ reason_code: "bad_input", summary: "done" });
        return makeSseResponse([
          `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_2", status: "in_progress", model: "gpt-4o" } })}\n\n`,
          `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { id: "fc_3", type: "function_call", call_id: "call_3", name: "stop", arguments: "" } })}\n\n`,
          `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: "fc_3", output_index: 0, delta: stopArg })}\n\n`,
          `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { id: "fc_3", type: "function_call", call_id: "call_3", name: "stop", arguments: stopArg } })}\n\n`,
          `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_2", status: "completed", model: "gpt-4o", output: [{ id: "fc_3", type: "function_call", call_id: "call_3", name: "stop", arguments: stopArg }], usage: { input_tokens: 95, output_tokens: 12, total_tokens: 107 } } })}\n\n`,
        ]);
      };

      const clock: MonotonicClock = { now: () => performance.now() };
      const secrets: SecretProvider = {
        get: (n) => (n === "ANTHROPIC_API_KEY" ? antKey : n === "OPENAI_API_KEY" ? oaiKey : undefined),
        allValues: () => [antKey, oaiKey, secret],
      };
      const prov =
        kind === "anthropic"
          ? createAnthropicProvider({
              model: "claude-sonnet-4-5",
              base_url: "https://ant-r28-01.local",
              fetch: fakeFetch,
            })
          : createOpenAIProvider({
              model: "gpt-4o",
              base_url: "https://oai-r28-01.local/v1",
              fetch: fakeFetch,
            });
      await prov.start();
      const rt = AgentRuntimeFactory.create("pi", {
        provider: prov.provider,
        goalView,
        breakers: new BreakerRegistry(clock),
        clock,
        secrets,
        logger: makeLogger(),
        max_steps: 2,
      });
      await rt.start();

      const events: TurnEvent[] = [];
      try {
        const res = await rt.runtime.runTurn({
          ...makeTurnReq(GOAL_A, turnSuffix, ["stop"]),
          signal: new AbortController().signal,
          onEvent: async (ev) => {
            events.push(ev);
          },
        });
        expect(res.kind).toBe("decision");

        const returnedEvents = events.filter((e) => e.kind === "tool_returned");
        expect(returnedEvents.length).toBeGreaterThanOrEqual(2);
        for (const ev of returnedEvents) {
          assertContainsNoSecretForms(ev.preview, `${kind} tool_returned.preview`);
        }
        expect(returnedEvents[0]!.preview).toContain("[REDACTED:known_secret]");
        expect(returnedEvents[1]!.preview).toContain("[REDACTED:known_secret]");

        // Both step-2 count AND step-2 completion requests must have been recorded and be 100% clean.
        const countReqs = recorded.filter(
          (r) => r.url.includes("/count_tokens") || r.url.includes("/responses/input_tokens"),
        );
        const compReqs = recorded.filter(
          (r) =>
            (r.url.includes("/v1/messages") && !r.url.includes("/count_tokens")) ||
            (r.url.endsWith("/responses") && !r.url.includes("/input_tokens")),
        );
        expect(countReqs.length).toBe(2);
        expect(compReqs.length).toBe(2);

        for (const reqRecord of [countReqs[1]!, compReqs[1]!]) {
          assertContainsNoSecretForms(reqRecord.rawBody, `${kind} ${reqRecord.url} raw wire`);
          assertContainsNoSecretForms(
            JSON.stringify(reqRecord.parsedBody),
            `${kind} ${reqRecord.url} parsed wire`,
          );
          expect(reqRecord.rawBody).toContain("[REDACTED:known_secret]");
        }
      } finally {
        await rt.dispose();
        await prov.dispose();
      }
    };

    await runWithProvider("anthropic", "81A1");
    await runWithProvider("openai", "81O1");
  });

  it("fails closed at write boundary with 0 step-2 wire sends when a pre-HTML-escaped secret rotates after countInputTokens", async () => {
    let activeSecrets: string[] = ["sk-live-r28-01-wire-key-0123456789"];
    let countCalls = 0;
    let streamWireWrites = 0;
    let step = 0;
    let wireVerifyReason: string | undefined;

    const goalView: GoalView = {
      async getGoal() {
        return {
          goal_id: GOAL_A,
          tenant_id: "default",
          fixture: "fix-math",
          scenario: "s1",
          origin: "fixture",
          state: "dispatch",
          objective: "check logs",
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
      async readPointer(_goalId, pointer) {
        return stampPointerOwnership(
          { source: "ci_log", lines: [`pre-escaped ${namedEscaped} tail`] },
          pointer,
          "default",
          GOAL_A,
        );
      },
      async readEvent() {
        return null;
      },
      async listEvents() {
        return [];
      },
    };

    const provider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r28-01-wire-failclosed.local",
      model: "claude-test",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 2048,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 30000,
      requiresApiKey: true,
      secretName: "ANTHROPIC_API_KEY",
      supportsDeferredSendGate: true,
      countInputTokens: async () => {
        countCalls += 1;
        return { ok: true, input_tokens: 60 };
      },
      stream: async (payload, optsOrSignal) => {
        step += 1;
        const opts =
          optsOrSignal instanceof AbortSignal ? undefined : (optsOrSignal as LLMCallOptions);
        if (step === 2) {
          // Rotate right after countInputTokens / before stream wire write!
          activeSecrets = ["sk-live-r28-01-wire-key-0123456789", secret];
          const gate = opts?.useDeferredSendGate?.();
          expect(gate).toBeDefined();
          const verified = await gate!.verifyBeforeWrite({
            url: "https://api.anthropic.com/v1/messages",
            headers: { "x-api-key": "sk-live-r28-01-wire-key-0123456789" },
            bodyText: JSON.stringify(payload),
          });
          if (!verified.ok) {
            wireVerifyReason = verified.reason;
            return { ok: false, error_kind: "secret_guard_failed", wire_sent: false };
          }
        }
        streamWireWrites += 1;
        return {
          ok: true,
          text: "",
          tool_calls: [{ id: `tc_${step}`, name: "read_evidence", raw_arguments: { pointer: PTR_A } }],
          usage: { input_tokens: 60, output_tokens: 15 },
          usage_present: true,
          stop_reason: "tool_use",
        };
      },
    };

    const clock: MonotonicClock = { now: () => performance.now() };
    const secrets: SecretProvider = {
      get: (name) =>
        name === "ANTHROPIC_API_KEY" ? "sk-live-r28-01-wire-key-0123456789" : undefined,
      allValues: () => activeSecrets,
    };
    const rt = AgentRuntimeFactory.create("pi", {
      provider,
      goalView,
      breakers: new BreakerRegistry(clock),
      clock,
      secrets,
      logger: makeLogger(),
      max_steps: 2,
    });
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq(GOAL_A, "81W1", ["stop"]),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(countCalls).toBe(2);
      expect(streamWireWrites).toBe(1);
      expect(wireVerifyReason).toBe("secret_guard_failed");
      expect(res.kind).toBe("failed");
      if (res.kind === "failed") {
        expect(res.failure).toBe("llm_unavailable");
        expect(res.detail).toBe("adapter_internal_error");
      }
    } finally {
      await rt.dispose();
    }
  });
});
