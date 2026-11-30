import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  MAX_TOOL_RESULT_BYTES,
  createStoreGoalView,
  executeReadOnlyTool,
  type BuiltContext,
  type EventEnvelope,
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
import { stampPointerOwnership } from "./helpers/ownership-fakes.js";
import { createAnthropicProvider, createOpenAIProvider } from "../../../src/reasoning/testing.js";
import {
  containsSensitiveMaterial,
  valueContainsSensitiveMaterial,
} from "../../../src/reasoning/domain/sanitization.js";

const TENANT_A = "tenant-r29";
const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const PTR_A = `artifact:${"a".repeat(64)}`;
const EV_ID_A = "e_01ARZ3NDEKTSV4RRFFQ69G5FCX";
const EV_PTR_A = `event:${EV_ID_A}`;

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

function makeTurnReq(turnSuffix: string, user = "ordinary prompt"): TurnRequest {
  const context: BuiltContext = {
    prompt_version: "p1",
    system: "SYS",
    user,
  };
  return {
    goal_id: GOAL_A,
    turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${turnSuffix}`,
    phase: "dispatch",
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: ["stop"],
    context,
    budget_remaining_tokens: 100000,
    deadline_ms: 10_000,
  };
}

function escapeHtmlOnce(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function encodeHtmlLayers(text: string, layers: number): string {
  let cur = text;
  for (let i = 0; i < layers; i += 1) {
    cur = escapeHtmlOnce(cur);
  }
  return cur;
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

function makeDeferred<T = void>(): {
  promise: Promise<T>;
  resolve: (v: T) => void;
} {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("R29-02 (A1 C2 + A2 C2): fail-closed HTML-entity depth cap and full JSON per-field redaction on > 24 KiB event: payloads", () => {
  it("fails closed on 7-layer HTML-entity-encoded known secrets across read_evidence, onEvent preview, token-count, and completion requests (A1 C2)", async () => {
    const secret = `s1<s2&s3>"s4's5`;
    const layer1Named = `s1&lt;s2&amp;s3&gt;&quot;s4&#39;s5`;
    const layer1Hex = `s1&#x3c;s2&#x26;s3&#x3e;&#x22;s4&#x27;s5`;
    // 7 layers deep: exceeds MAX_BODY_HTML_UNESCAPE_PASSES (4) AND MAX_GUARD_HTML_UNESCAPE_PASSES (6)!
    const layer7Named = encodeHtmlLayers(layer1Named, 6);
    const layer7Hex = encodeHtmlLayers(layer1Hex, 6);
    const layer8Wrapped = escapeHtmlOnce(layer7Named);
    const layer8HexWrapped = escapeHtmlOnce(layer7Hex);

    // 1. Outbound guards MUST fail closed on 7-layer and 8-layer HTML entities (even when known secrets don't match within 6 decode passes).
    expect(containsSensitiveMaterial(`msg ${layer7Named} end`, [secret])).toBe(true);
    expect(containsSensitiveMaterial(`msg ${layer7Hex} end`, [secret])).toBe(true);
    expect(containsSensitiveMaterial(`msg ${layer8Wrapped} end`, [secret])).toBe(true);
    expect(valueContainsSensitiveMaterial({ body: layer7Named }, [secret])).toBe(true);
    expect(containsSensitiveMaterial(JSON.stringify({ body: layer7Named }), [secret])).toBe(true);

    // 2. read_evidence MUST neutralize 7-layer HTML-entity spans in artifacts & events with 0 reversible secret bytes,
    //    while preserving benign normal HTML entities.
    const artLines = [
      `before-7named ${layer7Named} after-7named keep-benign a &lt; b &amp; c`,
      `before-7hex ${layer7Hex} after-7hex`,
    ];
    const eventJson = JSON.stringify({
      event_id: EV_ID_A,
      type: "worker.exited",
      payload: { detail: `ev-7named ${layer7Named} ev-end` },
    });
    const goalView: GoalView = {
      async getGoal() {
        return {
          goal_id: GOAL_A,
          tenant_id: TENANT_A,
          fixture: "fix-math",
          scenario: "s1",
          origin: "fixture",
          state: "dispatch",
          objective: "inspect",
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

    const forbidden = [
      secret,
      layer1Named,
      layer1Hex,
      layer7Named,
      layer7Hex,
      layer8Wrapped,
      layer8HexWrapped,
      "&amp;amp;amp;amp;amp;amp;",
    ];
    const assertZeroReversible = (text: string, label: string): void => {
      for (const f of forbidden) {
        expect(text, `${label} leaked "${f}"`).not.toContain(f);
      }
    };

    const artRes = await executeReadOnlyTool("read_evidence", { pointer: PTR_A }, ctx, sig);
    expect(artRes.ok).toBe(true);
    assertBalancedUntrusted(artRes.content, "ci_log");
    assertZeroReversible(artRes.content, "read_evidence(artifact)");
    expect(artRes.content).toContain("keep-benign a &amp;lt; b &amp;amp; c");
    expect(artRes.content).toContain("[REDACTED:");

    const evRes = await executeReadOnlyTool("read_evidence", { pointer: EV_PTR_A }, ctx, sig);
    expect(evRes.ok).toBe(true);
    assertBalancedUntrusted(evRes.content, "event");
    assertZeroReversible(evRes.content, "read_evidence(event)");
    expect(evRes.content).toContain("[REDACTED:");

    // 3. End-to-end Anthropic & OpenAI runTurn: onEvent previews + recorded token-count & completion wire requests have 0 reversible secret bytes.
    const antKey = "sk-ant-r29-02-test-key-0123456789";
    const oaiKey = "sk-oai-r29-02-test-key-0123456789";

    const runWithProvider = async (kind: "anthropic" | "openai", suffix: string) => {
      const recorded: Array<{ url: string; rawBody: string }> = [];
      let streamStep = 0;

      const fakeFetch: typeof globalThis.fetch = async (input, init) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const rawBody = String(init?.body ?? "{}");
        recorded.push({ url, rawBody });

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
              `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 15 } })}\n\n`,
              `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
            ]);
          }
          return makeSseResponse([
            `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_2", type: "message", role: "assistant", model: "claude-sonnet-4-5", content: [], stop_reason: null, usage: { input_tokens: 95, output_tokens: 1 } } })}\n\n`,
            `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_2", name: "stop", input: {} } })}\n\n`,
            `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ reason_code: "bad_input", summary: "done" }) } })}\n\n`,
            `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
            `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 12 } })}\n\n`,
            `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
          ]);
        }

        if (streamStep === 1) {
          const arg1 = JSON.stringify({ pointer: PTR_A });
          return makeSseResponse([
            `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_1", status: "in_progress", model: "gpt-4o" } })}\n\n`,
            `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { id: "fc_1", type: "function_call", call_id: "call_1", name: "read_evidence", arguments: "" } })}\n\n`,
            `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: "fc_1", output_index: 0, delta: arg1 })}\n\n`,
            `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { id: "fc_1", type: "function_call", call_id: "call_1", name: "read_evidence", arguments: arg1 } })}\n\n`,
            `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_1", status: "completed", model: "gpt-4o", output: [{ id: "fc_1", type: "function_call", call_id: "call_1", name: "read_evidence", arguments: arg1 }], usage: { input_tokens: 80, output_tokens: 15, total_tokens: 95 } } })}\n\n`,
          ]);
        }
        const stopArg = JSON.stringify({ reason_code: "bad_input", summary: "done" });
        return makeSseResponse([
          `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_2", status: "in_progress", model: "gpt-4o" } })}\n\n`,
          `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { id: "fc_2", type: "function_call", call_id: "call_2", name: "stop", arguments: "" } })}\n\n`,
          `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: "fc_2", output_index: 0, delta: stopArg })}\n\n`,
          `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { id: "fc_2", type: "function_call", call_id: "call_2", name: "stop", arguments: stopArg } })}\n\n`,
          `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_2", status: "completed", model: "gpt-4o", output: [{ id: "fc_2", type: "function_call", call_id: "call_2", name: "stop", arguments: stopArg }], usage: { input_tokens: 95, output_tokens: 12, total_tokens: 107 } } })}\n\n`,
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
              base_url: "https://ant-r29-02.local",
              fetch: fakeFetch,
            })
          : createOpenAIProvider({
              model: "gpt-4o",
              base_url: "https://oai-r29-02.local/v1",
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
          ...makeTurnReq(suffix),
          signal: new AbortController().signal,
          onEvent: async (ev) => {
            events.push(ev);
          },
        });
        expect(res.kind).toBe("decision");
        const returned = events.find((e) => e.kind === "tool_returned" && e.tool === "read_evidence");
        expect(returned).toBeDefined();
        assertZeroReversible(returned!.preview, `${kind} tool_returned.preview`);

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
        assertZeroReversible(countReqs[1]!.rawBody, `${kind} count wire`);
        assertZeroReversible(compReqs[1]!.rawBody, `${kind} completion wire`);
      } finally {
        await rt.dispose();
        await prov.dispose();
      }
    };

    await runWithProvider("anthropic", "92A1");
    await runWithProvider("openai", "92O1");

    // 4. Outbound request-wrapper blocks a 7-layer HTML-encoded payload in BuiltContext.user BEFORE token-count and completion (0 wire sends),
    //    AND blocks at deferred wire-write boundary too!
    {
      let countCalls = 0;
      let streamCalls = 0;
      const provider: LLMProvider = {
        providerId: "anthropic",
        hostKey: "r29-02-wrapper-block.local",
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
          return { ok: true, input_tokens: 50 };
        },
        stream: async () => {
          streamCalls += 1;
          return {
            ok: true,
            text: "",
            tool_calls: [{ id: "tc_1", name: "stop", raw_arguments: { reason_code: "bad_input", summary: "ok" } }],
            usage: { input_tokens: 50, output_tokens: 10 },
            usage_present: true,
            stop_reason: "tool_use",
          };
        },
      };
      const clock: MonotonicClock = { now: () => performance.now() };
      const rt = AgentRuntimeFactory.create("pi", {
        provider,
        goalView,
        breakers: new BreakerRegistry(clock),
        clock,
        secrets: { get: () => undefined, allValues: () => [secret] },
        logger: makeLogger(),
        max_steps: 1,
      });
      await rt.start();
      try {
        const res = await rt.runtime.runTurn({
          ...makeTurnReq("92B1", `context with ${layer7Named} inside`),
          signal: new AbortController().signal,
          onEvent: async () => {},
        });
        expect(countCalls).toBe(0);
        expect(streamCalls).toBe(0);
        expect(res.kind).toBe("failed");
        if (res.kind === "failed") {
          expect(res.failure).toBe("llm_unavailable");
          expect(res.detail).toBe("adapter_internal_error");
        }
      } finally {
        await rt.dispose();
      }
    }

    // 5. Wire write-gate (`verifyBeforeWrite`) blocks a 7-layer entity injected into raw wire body.
    {
      let wireReason: string | undefined;
      let streamWrites = 0;
      const provider: LLMProvider = {
        providerId: "anthropic",
        hostKey: "r29-02-wire-block.local",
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
        countInputTokens: async () => ({ ok: true, input_tokens: 50 }),
        stream: async (_payload, optsOrSignal) => {
          const opts =
            optsOrSignal instanceof AbortSignal ? undefined : (optsOrSignal as LLMCallOptions);
          const gate = opts?.useDeferredSendGate?.();
          expect(gate).toBeDefined();
          const verified = await gate!.verifyBeforeWrite({
            url: "https://api.anthropic.com/v1/messages",
            headers: { "x-api-key": antKey },
            bodyText: JSON.stringify({ model: "claude-test", body: layer7Named }),
          });
          if (!verified.ok) {
            wireReason = verified.reason;
            return { ok: false, error_kind: "secret_guard_failed", wire_sent: false };
          }
          streamWrites += 1;
          return {
            ok: true,
            text: "",
            tool_calls: [],
            usage: { input_tokens: 50, output_tokens: 10 },
            usage_present: true,
            stop_reason: "stop",
          };
        },
      };
      const clock: MonotonicClock = { now: () => performance.now() };
      const rt = AgentRuntimeFactory.create("pi", {
        provider,
        goalView,
        breakers: new BreakerRegistry(clock),
        clock,
        secrets: { get: (n) => (n === "ANTHROPIC_API_KEY" ? antKey : undefined), allValues: () => [antKey, secret] },
        logger: makeLogger(),
        max_steps: 1,
      });
      await rt.start();
      try {
        const res = await rt.runtime.runTurn({
          ...makeTurnReq("92W1"),
          signal: new AbortController().signal,
          onEvent: async () => {},
        });
        expect(streamWrites).toBe(0);
        expect(wireReason).toBe("secret_guard_failed");
        expect(res.kind).toBe("failed");
      } finally {
        await rt.dispose();
      }
    }
  });

  it("performs full JSON per-field redaction on > 32 KiB valid C1 event: payloads (including quote/backslash secrets & post-read rotation) and fails closed on unparseable events (A2 C2)", async () => {
    const qbSecret = 'sk-q"b\\c';
    const qbJsonEscaped = JSON.stringify(qbSecret).slice(1, -1); // sk-q\"b\\c
    const rotQbSecret = 'rot-q"b\\x&y';
    const rotQbJsonEscaped = JSON.stringify(rotQbSecret).slice(1, -1); // rot-q\"b\\x&y
    const rotQbHtmlEscaped = escapeHtmlOnce(rotQbJsonEscaped);

    // Valid C1 EventEnvelope > 32 KiB (via legitimate large payload fields)
    const largePad = "event-detail-padding-".repeat(1700); // ~35.7 KiB
    const largeC1Event: EventEnvelope = {
      v: 1,
      event_id: EV_ID_A,
      tenant_id: TENANT_A,
      goal_id: GOAL_A,
      goal_seq: 3,
      ts: "2026-11-29T00:00:00.000Z",
      type: "agent.turn.failed",
      actor: "host",
      prev_hash: "0".repeat(64),
      hash: "f".repeat(64),
      payload: {
        turn_id: "turn_01ARZ3NDEKTSV4RRFFQ69G92EV",
        failure: "invalid_decision",
        detail: `head ${qbSecret} and ${rotQbSecret} middle`,
        invalid_args_preview: largePad,
      },
    };
    const serializedRawSize = Buffer.byteLength(JSON.stringify(largeC1Event, null, 2), "utf8");
    expect(serializedRawSize).toBeGreaterThan(32 * 1024);

    // StoreGoalView WITHOUT optional `secrets` configured (auditor 2 C2 exact seam!)
    const storeViewNoSecrets = createStoreGoalView({
      tenant_id: TENANT_A,
      events: {
        bound_tenant_id: TENANT_A,
        async listByGoal() {
          return [largeC1Event];
        },
      },
      artifacts: {
        async getArtifact() {
          return null;
        },
      },
    });

    // Subcase 1: Direct read_evidence on > 32 KiB valid C1 event -> MUST parse JSON and redact quote/backslash secret per-field!
    {
      const sig = new AbortController().signal;
      const res = await executeReadOnlyTool(
        "read_evidence",
        { pointer: EV_PTR_A },
        { tenant_id: TENANT_A, goal_id: GOAL_A, goalView: storeViewNoSecrets, known: [qbSecret], logger: makeLogger() },
        sig,
      );
      expect(res.ok).toBe(true);
      assertBalancedUntrusted(res.content, "event");
      expect(res.content).not.toContain(qbSecret);
      expect(res.content).not.toContain(qbJsonEscaped);
      expect(res.content).not.toContain("prev_hash");
      expect(res.content).not.toContain('"hash"');
      expect(res.content).toContain("[REDACTED:known_secret]");
    }

    // Subcase 2: Full runTurn where > 32 KiB event has `qbSecret` known initially AND `rotQbSecret` rotates
    // right before `tool_returned.preview` (while GoalView.readPointer is suspended) ->
    // 0 raw or JSON-escaped secret bytes in BOTH `tool_returned.preview` AND Step 2 count/completion bodies!
    {
      const entered = makeDeferred();
      const release = makeDeferred();
      let activeSecrets: string[] = [qbSecret];
      const countedPayloads: Array<Omit<LLMRequestPayload, "max_tokens">> = [];
      const streamedPayloads: LLMRequestPayload[] = [];
      let step = 0;

      const gatedGoalView: GoalView = {
        ...storeViewNoSecrets,
        async readPointer(goalId, pointer, signal) {
          entered.resolve();
          await release.promise;
          return storeViewNoSecrets.readPointer(goalId, pointer, signal);
        },
      };

      const provider: LLMProvider = {
        providerId: "anthropic",
        hostKey: "r29-02-large-event-rot.local",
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
          return { ok: true, input_tokens: 70 };
        },
        stream: async (payload) => {
          streamedPayloads.push(payload);
          step += 1;
          if (step === 1) {
            return {
              ok: true,
              text: "",
              tool_calls: [{ id: "tc_ev", name: "read_evidence", raw_arguments: { pointer: EV_PTR_A } }],
              usage: { input_tokens: 70, output_tokens: 15 },
              usage_present: true,
              stop_reason: "tool_use",
            };
          }
          return {
            ok: true,
            text: "",
            tool_calls: [
              { id: "tc_stop", name: "stop", raw_arguments: { reason_code: "bad_input", summary: "ok" } },
            ],
            usage: { input_tokens: 90, output_tokens: 12 },
            usage_present: true,
            stop_reason: "tool_use",
          };
        },
      };

      const clock: MonotonicClock = { now: () => performance.now() };
      const rt = AgentRuntimeFactory.create("pi", {
        provider,
        goalView: gatedGoalView,
        tenant_id: TENANT_A,
        breakers: new BreakerRegistry(clock),
        clock,
        secrets: { get: () => undefined, allValues: () => activeSecrets },
        logger: makeLogger(),
        max_steps: 2,
      });
      await rt.start();
      const events: TurnEvent[] = [];
      try {
        const turnPromise = rt.runtime.runTurn({
          ...makeTurnReq("92E1"),
          signal: new AbortController().signal,
          onEvent: async (ev) => {
            events.push(ev);
          },
        });
        await entered.promise;
        // Rotate SecretProvider to introduce quote/backslash/& secret BEFORE tool_returned.preview!
        activeSecrets = [qbSecret, rotQbSecret];
        release.resolve();

        const res = await turnPromise;
        expect(res.kind).toBe("decision");

        const evReturned = events.find((e) => e.kind === "tool_returned" && e.tool === "read_evidence");
        expect(evReturned).toBeDefined();
        for (const forbiddenForm of [
          qbSecret,
          qbJsonEscaped,
          rotQbSecret,
          rotQbJsonEscaped,
          rotQbHtmlEscaped,
        ]) {
          expect(evReturned!.preview).not.toContain(forbiddenForm);
        }
        expect(evReturned!.preview).toContain("[REDACTED:known_secret]");

        expect(countedPayloads.length).toBe(2);
        expect(streamedPayloads.length).toBe(2);
        for (const payload of [countedPayloads[1]!, streamedPayloads[1]!]) {
          const text = JSON.stringify(payload);
          for (const forbiddenForm of [
            qbSecret,
            qbJsonEscaped,
            rotQbSecret,
            rotQbJsonEscaped,
            rotQbHtmlEscaped,
          ]) {
            expect(text).not.toContain(forbiddenForm);
          }
          expect(text).toContain("[REDACTED:known_secret]");
        }
      } finally {
        await rt.dispose();
      }
    }

    // Subcase 3: Corrupt/unparseable event: payload -> fails closed with fixed safe error code (0 leaked bytes in tool_returned.preview!)
    {
      const corruptSecret = 'sk-corrupt"b\\z';
      const corruptGoalView: GoalView = {
        ...storeViewNoSecrets,
        async readPointer(_goalId, pointer) {
          return stampPointerOwnership(
            {
              source: "event",
              lines: [`{not-valid-json "secret": "sk-corrupt\\"b\\\\z" ${corruptSecret}`],
            },
            pointer,
            TENANT_A,
            GOAL_A,
          );
        },
      };

      const sig = new AbortController().signal;
      await expect(
        executeReadOnlyTool(
          "read_evidence",
          { pointer: EV_PTR_A },
          {
            tenant_id: TENANT_A,
            goal_id: GOAL_A,
            goalView: corruptGoalView,
            known: [corruptSecret],
            logger: makeLogger(),
          },
          sig,
        ),
      ).rejects.toThrow("tool_sanitization_error");

      let step = 0;
      const provider: LLMProvider = {
        providerId: "anthropic",
        hostKey: "r29-02-corrupt-event.local",
        model: "claude-test",
        maxOutputTokens: 2048,
        marginPct: 10,
        marginAbs: 512,
        guardTokens: 2048,
        countTimeoutMs: 5000,
        attemptTimeoutMs: 30000,
        requiresApiKey: false,
        countInputTokens: async () => ({ ok: true, input_tokens: 50 }),
        stream: async () => {
          step += 1;
          if (step === 1) {
            return {
              ok: true,
              text: "",
              tool_calls: [{ id: "tc_bad_ev", name: "read_evidence", raw_arguments: { pointer: EV_PTR_A } }],
              usage: { input_tokens: 50, output_tokens: 12 },
              usage_present: true,
              stop_reason: "tool_use",
            };
          }
          return {
            ok: true,
            text: "",
            tool_calls: [
              { id: "tc_stop", name: "stop", raw_arguments: { reason_code: "bad_input", summary: "ok" } },
            ],
            usage: { input_tokens: 60, output_tokens: 10 },
            usage_present: true,
            stop_reason: "tool_use",
          };
        },
      };

      const clock: MonotonicClock = { now: () => performance.now() };
      const rt = AgentRuntimeFactory.create("pi", {
        provider,
        goalView: corruptGoalView,
        tenant_id: TENANT_A,
        breakers: new BreakerRegistry(clock),
        clock,
        secrets: { get: () => undefined, allValues: () => [corruptSecret] },
        logger: makeLogger(),
        max_steps: 2,
      });
      await rt.start();
      const events: TurnEvent[] = [];
      let providerStep2Calls = 0;
      try {
        const res = await rt.runtime.runTurn({
          ...makeTurnReq("92C1"),
          signal: new AbortController().signal,
          onEvent: async (ev) => {
            events.push(ev);
          },
        });
        expect(res.kind).toBe("failed");
        if (res.kind === "failed") {
          expect(res.failure).toBe("llm_unavailable");
          expect(res.detail).toBe("adapter_internal_error");
        }
        providerStep2Calls = step;
        expect(providerStep2Calls).toBe(1);
        expect(JSON.stringify(events)).not.toContain("not-valid-json");
        expect(JSON.stringify(events)).not.toContain(corruptSecret);
        const evReturned = events.find((e) => e.kind === "tool_returned" && e.tool === "read_evidence");
        if (evReturned !== undefined) {
          expect(evReturned.ok).toBe(false);
          expect(evReturned.preview).toBe("adapter_internal_error");
        }
      } finally {
        await rt.dispose();
      }
    }
  });
});
