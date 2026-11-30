import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  MAX_TOOL_RESULT_BYTES,
  type BuiltContext,
  type GoalView,
  type LLMCallOptions,
  type LLMProvider,
  type LLMRequestPayload,
  type Logger,
  type MonotonicClock,
  type SecretProvider,
  type TurnRequest,
} from "../../../src/reasoning/index.js";
import { stampPointerOwnership, stampRowOwnership } from "./helpers/ownership-fakes.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const TASK_A = "t_01ARZ3NDEKTSV4RRFFQ69G5FBW";
const PTR_A = `artifact:${"b".repeat(64)}`;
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

function assertBalancedUntrustedBlock(
  content: string,
  expectedSource: string,
  expectedIdPrefix: string,
): void {
  expect(Buffer.byteLength(content, "utf8")).toBeLessThanOrEqual(MAX_TOOL_RESULT_BYTES);
  const openMatches = content.match(/<untrusted\b[^>]*>/g) ?? [];
  const closeMatches = content.match(/<\/untrusted>/g) ?? [];
  expect(openMatches.length, `expected 1 <untrusted> open tag in: ${content.slice(0, 120)}...${content.slice(-80)}`).toBe(1);
  expect(closeMatches.length, `expected 1 </untrusted> close tag in: ${content.slice(0, 120)}...${content.slice(-80)}`).toBe(1);
  expect(openMatches[0]).toContain(`source="${expectedSource}"`);
  expect(openMatches[0]).toContain(`id="${expectedIdPrefix}`);
  expect(content.endsWith("</untrusted>")).toBe(true);
}

describe("R27-01 (A1 C1, C2 + A2 C1): structured unescaped tool replay preserves <untrusted> envelope and strips HTML-escaped rotated secrets", () => {
  it("preserves balanced <untrusted>...</untrusted> and <= 16,384 UTF-8 bytes across post-rotation expansion in read_evidence (artifact + event) and get_task_result", async () => {
    const rotatedSecret = "R27EXP1234"; // 10 bytes -> 23-byte [REDACTED:known_secret]
    const artLine = `${rotatedSecret} `.repeat(24) + "z".repeat(160);
    const artLines = Array.from({ length: 60 }, () => artLine);
    const eventJson = JSON.stringify({
      type: "worker.exited",
      note: `${rotatedSecret} `.repeat(900),
    });
    const taskSummary = `${rotatedSecret} `.repeat(900);

    const goalView: GoalView = {
      async getGoal() {
        return {
          goal_id: GOAL_A,
          tenant_id: "default",
          fixture: "fix-math",
          scenario: "s1",
          origin: "fixture",
          state: "dispatch",
          objective: `${rotatedSecret} `.repeat(400),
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
        return stampRowOwnership(
          {
            task_id: TASK_A,
            role: "worker",
            step_id: "s1",
            state: "failed",
            failure: null,
            exit_reason: "nonzero",
            diff_artifact: null,
            argv_artifact: null,
            worker_output_artifacts: [],
            changed_files: ["src/a.ts"],
            review_outcome: null,
            review_checks: [],
            summary: taskSummary,
          },
          "default",
          GOAL_A,
        );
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

    let activeSecrets: string[] = [];
    const countedPayloads: Array<Omit<LLMRequestPayload, "max_tokens">> = [];
    const streamedPayloads: LLMRequestPayload[] = [];
    let step = 0;

    const provider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r27-01-envelope.local",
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
        return { ok: true, input_tokens: 120 };
      },
      stream: async (payload) => {
        streamedPayloads.push(payload);
        step += 1;
        if (step === 1) {
          return {
            ok: true,
            text: "",
            tool_calls: [
              { id: "tc_art", name: "read_evidence", raw_arguments: { pointer: PTR_A, max_lines: 60 } },
              { id: "tc_ev", name: "read_evidence", raw_arguments: { pointer: EV_PTR_A } },
              { id: "tc_task", name: "get_task_result", raw_arguments: { task_id: TASK_A } },
              { id: "tc_goal", name: "get_goal", raw_arguments: {} },
            ],
            usage: { input_tokens: 120, output_tokens: 30 },
            usage_present: true,
            stop_reason: "tool_use",
          };
        }
        return {
          ok: true,
          text: "",
          tool_calls: [
            {
              id: "tc_stop",
              name: "stop",
              raw_arguments: { reason_code: "bad_input", summary: "done" },
            },
          ],
          usage: { input_tokens: 150, output_tokens: 20 },
          usage_present: true,
          stop_reason: "tool_use",
        };
      },
    };

    const clock: MonotonicClock = { now: () => performance.now() };
    const secrets: SecretProvider = {
      get: () => undefined,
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
      let returnedCount = 0;
      const res = await rt.runtime.runTurn({
        ...makeTurnReq(GOAL_A, "71E1", ["stop"]),
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          if (ev.kind === "tool_returned") {
            returnedCount += 1;
            if (returnedCount === 4) {
              // Rotate secret AFTER all 4 read-only tools have produced wrapped outputs.
              activeSecrets = [rotatedSecret];
            }
          }
        },
      });

      expect(res.kind).toBe("decision");
      expect(countedPayloads.length).toBeGreaterThanOrEqual(2);
      expect(streamedPayloads.length).toBe(2);

      const expectedMeta: Array<{ source: string; idPrefix: string }> = [
        { source: "ci_log", idPrefix: PTR_A },
        { source: "event", idPrefix: EV_PTR_A },
        { source: "task_result", idPrefix: TASK_A },
        { source: "objective", idPrefix: GOAL_A },
      ];

      for (const payload of [countedPayloads[1]!, streamedPayloads[1]!]) {
        const results = payload.messages.filter((m) => m.role === "tool_result");
        expect(results.length).toBe(4);
        for (let i = 0; i < 4; i += 1) {
          const content = results[i]!.content;
          expect(content).not.toContain(rotatedSecret);
          expect(content).toContain("[REDACTED:known_secret]");
          assertBalancedUntrustedBlock(content, expectedMeta[i]!.source, expectedMeta[i]!.idPrefix);
        }
      }
      expect(streamedPayloads[1]!.messages).toEqual(countedPayloads[1]!.messages);
    } finally {
      await rt.dispose();
    }
  });

  it("completely strips a mid-turn rotated secret containing <, >, &, and \" (neither literal nor HTML/JSON-escaped form leaks into count or complete)", async () => {
    // Every literal span between HTML/JSON-escapable characters is <= 2 bytes (< 8-byte fragment threshold),
    // so HTML escaping (`&lt;`, `&amp;`, `&gt;`) completely breaks raw-secret substring matching unless
    // replay re-redacts the preserved raw unescaped body before escaping and wrapping.
    const specialSecret = 's1<s2&s3>"s4<s5&s6>';
    const escapedHtmlSecret = escapeHtml(specialSecret);
    const escapedHtmlAndQuot = escapedHtmlSecret.replaceAll('"', "&quot;");
    const escapedJsonSecret = JSON.stringify(specialSecret).slice(1, -1);

    const artLines = [
      `prefix ${specialSecret} suffix`,
      `second ${specialSecret} line`,
    ];
    const eventJson = JSON.stringify({
      type: "worker.exited",
      message: `event-body ${specialSecret} end`,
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
          objective: `goal-obj ${specialSecret} tail`,
          allowed_scope: [`src/${specialSecret}/ok`],
          evidence: [],
          budget: { max_tokens: 100000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 600 },
          spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
        };
      },
      async listTasks() {
        return [];
      },
      async getTaskResult() {
        return stampRowOwnership(
          {
            task_id: TASK_A,
            role: "worker",
            step_id: "s1",
            state: "failed",
            failure: null,
            exit_reason: "nonzero",
            diff_artifact: null,
            argv_artifact: null,
            worker_output_artifacts: [],
            changed_files: [],
            review_outcome: null,
            review_checks: [],
            summary: `task-sum ${specialSecret} tail`,
          },
          "default",
          GOAL_A,
        );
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

    let activeSecrets: string[] = [];
    const countedPayloads: Array<Omit<LLMRequestPayload, "max_tokens">> = [];
    const streamedPayloads: LLMRequestPayload[] = [];
    let step = 0;

    const provider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r27-01-escaped-rot.local",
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
        return { ok: true, input_tokens: 90 };
      },
      stream: async (payload) => {
        streamedPayloads.push(payload);
        step += 1;
        if (step === 1) {
          return {
            ok: true,
            text: "",
            tool_calls: [
              { id: "tc_art", name: "read_evidence", raw_arguments: { pointer: PTR_A } },
              { id: "tc_ev", name: "read_evidence", raw_arguments: { pointer: EV_PTR_A } },
              { id: "tc_task", name: "get_task_result", raw_arguments: { task_id: TASK_A } },
              { id: "tc_goal", name: "get_goal", raw_arguments: {} },
            ],
            usage: { input_tokens: 90, output_tokens: 20 },
            usage_present: true,
            stop_reason: "tool_use",
          };
        }
        return {
          ok: true,
          text: "",
          tool_calls: [
            {
              id: "tc_stop",
              name: "stop",
              raw_arguments: { reason_code: "bad_input", summary: "ok" },
            },
          ],
          usage: { input_tokens: 110, output_tokens: 15 },
          usage_present: true,
          stop_reason: "tool_use",
        };
      },
    };

    const clock: MonotonicClock = { now: () => performance.now() };
    const secrets: SecretProvider = {
      get: () => undefined,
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
      let returnedCount = 0;
      const res = await rt.runtime.runTurn({
        ...makeTurnReq(GOAL_A, "71S1", ["stop"]),
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          if (ev.kind === "tool_returned") {
            returnedCount += 1;
            if (returnedCount === 4) {
              activeSecrets = [specialSecret];
            }
          }
        },
      });

      expect(res.kind).toBe("decision");
      expect(countedPayloads.length).toBeGreaterThanOrEqual(2);
      expect(streamedPayloads.length).toBe(2);

      for (const payload of [countedPayloads[1]!, streamedPayloads[1]!]) {
        const wireJson = JSON.stringify(payload);
        expect(wireJson).not.toContain(specialSecret);
        expect(wireJson).not.toContain(escapedHtmlSecret);
        expect(wireJson).not.toContain(escapedHtmlAndQuot);
        expect(wireJson).not.toContain(escapedJsonSecret);
        expect(wireJson).not.toContain("s1&lt;s2&amp;s3");
        expect(wireJson).not.toContain("s4&lt;s5&amp;s6");

        const results = payload.messages.filter((m) => m.role === "tool_result");
        expect(results.length).toBe(4);
        for (const r of results) {
          expect(r.content).not.toContain(specialSecret);
          expect(r.content).not.toContain(escapedHtmlSecret);
          expect(r.content).not.toContain(escapedHtmlAndQuot);
          expect(r.content).toContain("[REDACTED:known_secret]");
          expect(Buffer.byteLength(r.content, "utf8")).toBeLessThanOrEqual(MAX_TOOL_RESULT_BYTES);
          expect(r.content.endsWith("</untrusted>")).toBe(true);
          expect(r.content.match(/<untrusted\b/g)?.length ?? 0).toBe(1);
          expect(r.content.match(/<\/untrusted>/g)?.length ?? 0).toBe(1);
        }
      }
    } finally {
      await rt.dispose();
    }
  });

  it("detects and rebuilds HTML-escaped rotated secrets discovered after prepareRequest inside request-wrapper before countInputTokens, and fails closed when rotated after count", async () => {
    const specialSecret = 'k1<k2&k3>"k4<k5&k6>';
    const escapedHtmlSecret = escapeHtml(specialSecret);

    const makeGoalView = (): GoalView => ({
      async getGoal() {
        return {
          goal_id: GOAL_A,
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
      async readPointer(_goalId, pointer) {
        return stampPointerOwnership(
          { source: "ci_log", lines: [`log line with ${specialSecret} inside`] },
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
    });

    // Case A: Secret rotates during step-2 resolveApiKey() (AFTER prepareRequest already built
    // preparedPayload with HTML-escaped entities, BEFORE countInputTokens).
    {
      let step1ToolReturned = false;
      let rotateForStep2Count = false;
      const countedPayloads: Array<Omit<LLMRequestPayload, "max_tokens">> = [];
      const streamedPayloads: LLMRequestPayload[] = [];
      let step = 0;

      const provider: LLMProvider = {
        providerId: "anthropic",
        hostKey: "r27-01-late-precount.local",
        model: "claude-test",
        maxOutputTokens: 2048,
        marginPct: 10,
        marginAbs: 512,
        guardTokens: 2048,
        countTimeoutMs: 5000,
        attemptTimeoutMs: 30000,
        requiresApiKey: true,
        secretName: "ANTHROPIC_API_KEY",
        countInputTokens: async (payload) => {
          countedPayloads.push(payload);
          return { ok: true, input_tokens: 60 };
        },
        stream: async (payload) => {
          streamedPayloads.push(payload);
          step += 1;
          if (step === 1) {
            return {
              ok: true,
              text: "",
              tool_calls: [{ id: "tc_r", name: "read_evidence", raw_arguments: { pointer: PTR_A } }],
              usage: { input_tokens: 60, output_tokens: 15 },
              usage_present: true,
              stop_reason: "tool_use",
            };
          }
          return {
            ok: true,
            text: "",
            tool_calls: [{ id: "tc_s", name: "stop", raw_arguments: { reason_code: "bad_input", summary: "ok" } }],
            usage: { input_tokens: 70, output_tokens: 15 },
            usage_present: true,
            stop_reason: "tool_use",
          };
        },
      };

      const clock: MonotonicClock = { now: () => performance.now() };
      const secrets: SecretProvider = {
        get: (name) => {
          if (name === "ANTHROPIC_API_KEY") {
            if (step1ToolReturned) {
              // Trigger secret rotation AFTER step-2 prepareRequest, right at stepExecutor initAuth.
              rotateForStep2Count = true;
            }
            return "sk-live-test-key-0123456789abcdef";
          }
          return undefined;
        },
        allValues: () =>
          rotateForStep2Count
            ? ["sk-live-test-key-0123456789abcdef", specialSecret]
            : ["sk-live-test-key-0123456789abcdef"],
      };
      const rt = AgentRuntimeFactory.create("pi", {
        provider,
        goalView: makeGoalView(),
        breakers: new BreakerRegistry(clock),
        clock,
        secrets,
        logger: makeLogger(),
        max_steps: 2,
      });
      await rt.start();
      try {
        const res = await rt.runtime.runTurn({
          ...makeTurnReq(GOAL_A, "71L1", ["stop"]),
          signal: new AbortController().signal,
          onEvent: async (ev) => {
            if (ev.kind === "tool_returned") step1ToolReturned = true;
          },
        });
        expect(res.kind).toBe("decision");
        expect(countedPayloads.length).toBe(2);
        expect(streamedPayloads.length).toBe(2);
        for (const payload of [countedPayloads[1]!, streamedPayloads[1]!]) {
          const toolMsg = payload.messages.find((m) => m.role === "tool_result");
          expect(toolMsg).toBeDefined();
          expect(toolMsg!.content).not.toContain(specialSecret);
          expect(toolMsg!.content).not.toContain(escapedHtmlSecret);
          expect(toolMsg!.content).toContain("[REDACTED:known_secret]");
          assertBalancedUntrustedBlock(toolMsg!.content, "ci_log", PTR_A);
        }
      } finally {
        await rt.dispose();
      }
    }

    // Case B: Secret rotates AFTER step-2 countInputTokens and BEFORE step-2 stream write boundary ->
    // must fail closed (adapter_internal_error) with 0 step-2 wire writes!
    {
      let activeSecrets: string[] = ["sk-live-test-key-0123456789abcdef"];
      let countCalls = 0;
      let streamWireWrites = 0;
      let step = 0;
      let wireVerifyReason: string | undefined;

      const provider: LLMProvider = {
        providerId: "anthropic",
        hostKey: "r27-01-wire-guard.local",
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
          const opts = optsOrSignal instanceof AbortSignal ? undefined : (optsOrSignal as LLMCallOptions);
          if (step === 2) {
            // Rotate right before wire flush (after countInputTokens and guardPayloadBeforeStream).
            activeSecrets = ["sk-live-test-key-0123456789abcdef", specialSecret];
            const gate = opts?.useDeferredSendGate?.();
            expect(gate).toBeDefined();
            const verified = await gate!.verifyBeforeWrite({
              url: "https://api.anthropic.com/v1/messages",
              headers: { "x-api-key": "sk-live-test-key-0123456789abcdef" },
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
        get: (name) => (name === "ANTHROPIC_API_KEY" ? "sk-live-test-key-0123456789abcdef" : undefined),
        allValues: () => activeSecrets,
      };
      const rt = AgentRuntimeFactory.create("pi", {
        provider,
        goalView: makeGoalView(),
        breakers: new BreakerRegistry(clock),
        clock,
        secrets,
        logger: makeLogger(),
        max_steps: 2,
      });
      await rt.start();
      try {
        const res = await rt.runtime.runTurn({
          ...makeTurnReq(GOAL_A, "71W1", ["stop"]),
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
    }
  });
});
