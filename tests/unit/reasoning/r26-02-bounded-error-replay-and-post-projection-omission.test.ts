import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  MAX_TOOL_RESULT_BYTES,
  jcs,
  projectArgsForReplay,
  validateDecisionCall,
  type BuiltContext,
  type GoalView,
  type LLMProvider,
  type LLMRequestPayload,
  type Logger,
  type MonotonicClock,
  type SecretProvider,
  type TurnRequest,
} from "../../../src/reasoning/index.js";
import { stampPointerOwnership } from "./helpers/ownership-fakes.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const PTR_A = `artifact:${"a".repeat(64)}`;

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

function makeGoalView(goalId: string, pointerLines?: string[]): GoalView {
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
    async readPointer(_goalId, pointer) {
      if (!pointerLines) return null;
      return stampPointerOwnership({ source: "ci_log", lines: pointerLines }, pointer, "default", GOAL_A);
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

describe("R26-02 (A1 #2 / A1 Imp #2): <= 16 KiB replay tool-result cap and post-projection replay omission check", () => {
  it("caps rejected ~5 KB multi-error invalid dispatch validation text to <= 16,384 UTF-8 bytes in both step-2 countTokens and complete payloads", async () => {
    // 2,500 invalid 1-digit integer elements in scope_globs => ~5,032-byte raw JSON payload
    // that generates ~2,500 schema item errors (~71 KB unbounded!).
    const invalidDispatchArgs = {
      objective: "fix failing build",
      scope_globs: Array.from({ length: 2500 }, () => 1),
    };
    const rawJsonBytes = Buffer.byteLength(JSON.stringify(invalidDispatchArgs), "utf8");
    expect(rawJsonBytes).toBeGreaterThanOrEqual(5000);
    expect(rawJsonBytes).toBeLessThan(6000);

    const countedPayloads: Array<Omit<LLMRequestPayload, "max_tokens">> = [];
    const streamedPayloads: LLMRequestPayload[] = [];
    let step = 0;

    const provider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r26-02-errcap.local",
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
        return { ok: true, input_tokens: 60 };
      },
      stream: async (payload) => {
        streamedPayloads.push(payload);
        step += 1;
        if (step === 1) {
          return {
            ok: true,
            text: "",
            tool_calls: [{ id: "tc_bad_dispatch", name: "dispatch", raw_arguments: invalidDispatchArgs }],
            usage: { input_tokens: 60, output_tokens: 20 },
            usage_present: true,
            stop_reason: "tool_use",
          };
        }
        return {
          ok: true,
          text: "",
          tool_calls: [
            {
              id: "tc_stop_ok",
              name: "stop",
              raw_arguments: { reason_code: "bad_input", summary: "corrected on step 2" },
            },
          ],
          usage: { input_tokens: 80, output_tokens: 20 },
          usage_present: true,
          stop_reason: "tool_use",
        };
      },
    };

    const clock: MonotonicClock = { now: () => performance.now() };
    const secrets: SecretProvider = { get: () => undefined, allValues: () => [] };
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
      const res = await rt.runtime.runTurn({
        ...makeTurnReq(GOAL_A, "62E1", ["dispatch", "stop"]),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });

      expect(res.kind).toBe("decision");
      expect(countedPayloads.length).toBeGreaterThanOrEqual(2);
      expect(streamedPayloads.length).toBe(2);

      const step2CountResults = countedPayloads[1]!.messages.filter((m) => m.role === "tool_result");
      const step2StreamResults = streamedPayloads[1]!.messages.filter((m) => m.role === "tool_result");
      expect(step2CountResults.length).toBe(1);
      expect(step2StreamResults.length).toBe(1);

      const countBytes = Buffer.byteLength(step2CountResults[0]!.content, "utf8");
      const streamBytes = Buffer.byteLength(step2StreamResults[0]!.content, "utf8");
      expect(countBytes, `step-2 countTokens tool_result bytes=${countBytes}`).toBeLessThanOrEqual(
        MAX_TOOL_RESULT_BYTES,
      );
      expect(streamBytes, `step-2 complete tool_result bytes=${streamBytes}`).toBeLessThanOrEqual(
        MAX_TOOL_RESULT_BYTES,
      );
      expect(step2CountResults[0]!.content).toMatch(/^invalid_arguments:/);
      expect(step2StreamResults[0]!.content).toBe(step2CountResults[0]!.content);

      const directValidation = validateDecisionCall("dispatch", invalidDispatchArgs, []);
      expect(directValidation.ok).toBe(false);
      if (!directValidation.ok) {
        expect(directValidation.errorText).toMatch(/^invalid_arguments:/);
        expect(
          Buffer.byteLength(directValidation.errorText, "utf8"),
          `direct errorText bytes=${Buffer.byteLength(directValidation.errorText, "utf8")}`,
        ).toBeLessThanOrEqual(MAX_TOOL_RESULT_BYTES);
      }
    } finally {
      await rt.dispose();
    }
  });

  it("enforces <= 16,384 UTF-8 bytes post-redaction on replayed tool results even when a newly rotated secret expands a near-16 KiB tool result", async () => {
    // 10-byte token becomes 23-byte `[REDACTED:known_secret]` (+13 bytes per hit), expanding a
    // near-16 KiB read_evidence tool result past 16,384 bytes unless replay enforces the cap post-redaction.
    const rotatedSecret = "R26TOK9988";
    const lineWithToken = `${rotatedSecret} `.repeat(20) + "x".repeat(200);
    const lines = Array.from({ length: 60 }, () => lineWithToken);

    let activeSecrets: string[] = [];
    const countedPayloads: Array<Omit<LLMRequestPayload, "max_tokens">> = [];
    const streamedPayloads: LLMRequestPayload[] = [];
    let step = 0;

    const provider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r26-02-rotatecap.local",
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
        return { ok: true, input_tokens: 60 };
      },
      stream: async (payload) => {
        streamedPayloads.push(payload);
        step += 1;
        if (step === 1) {
          return {
            ok: true,
            text: "",
            tool_calls: [{ id: "tc_read", name: "read_evidence", raw_arguments: { pointer: PTR_A, max_lines: 60 } }],
            usage: { input_tokens: 60, output_tokens: 20 },
            usage_present: true,
            stop_reason: "tool_use",
          };
        }
        return {
          ok: true,
          text: "",
          tool_calls: [
            {
              id: "tc_done",
              name: "stop",
              raw_arguments: { reason_code: "bad_input", summary: "done" },
            },
          ],
          usage: { input_tokens: 80, output_tokens: 20 },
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
      goalView: makeGoalView(GOAL_A, lines),
      breakers: new BreakerRegistry(clock),
      clock,
      secrets,
      logger: makeLogger(),
      max_steps: 2,
    });
    await rt.start();

    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq(GOAL_A, "62R1", ["stop"]),
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          if (ev.kind === "tool_returned") {
            // Rotate in the 10-byte secret AFTER read_evidence returned a ~16 KiB tool result,
            // so step-2 replay redaction expands every occurrence before sending to countTokens/complete.
            activeSecrets = [rotatedSecret];
          }
        },
      });

      expect(res.kind).toBe("decision");
      expect(countedPayloads.length).toBeGreaterThanOrEqual(2);
      expect(streamedPayloads.length).toBe(2);

      const step2CountResults = countedPayloads[1]!.messages.filter((m) => m.role === "tool_result");
      const step2StreamResults = streamedPayloads[1]!.messages.filter((m) => m.role === "tool_result");
      expect(step2CountResults.length).toBe(1);
      expect(step2StreamResults.length).toBe(1);

      const countContent = step2CountResults[0]!.content;
      const streamContent = step2StreamResults[0]!.content;
      expect(countContent).not.toContain(rotatedSecret);
      expect(streamContent).not.toContain(rotatedSecret);
      expect(
        Buffer.byteLength(countContent, "utf8"),
        `post-redaction countTokens tool_result bytes=${Buffer.byteLength(countContent, "utf8")}`,
      ).toBeLessThanOrEqual(MAX_TOOL_RESULT_BYTES);
      expect(
        Buffer.byteLength(streamContent, "utf8"),
        `post-redaction complete tool_result bytes=${Buffer.byteLength(streamContent, "utf8")}`,
      ).toBeLessThanOrEqual(MAX_TOOL_RESULT_BYTES);
      // R27-01 (A1 C1 / A2 C1): Envelope tags must remain strictly balanced after post-rotation truncation.
      for (const content of [countContent, streamContent]) {
        expect(content).toMatch(/^<untrusted source="ci_log" id="artifact:[0-9a-f]{64}">/);
        expect(content.endsWith("</untrusted>")).toBe(true);
        expect(content.match(/<untrusted\b/g)?.length ?? 0).toBe(1);
        expect(content.match(/<\/untrusted>/g)?.length ?? 0).toBe(1);
        expect(content).toContain("[REDACTED:known_secret]");
      }
      expect(streamContent).toBe(countContent);
    } finally {
      await rt.dispose();
    }
  });

  it("preserves 600 type-mismatched array items that project to 44 bytes without bogus '4097 bytes' omission while omitting genuinely oversized projections", async () => {
    // 600 numbers in string[] `scope_globs` are dropped by D-11 type projection, leaving:
    // {"objective":"fix-item-44","scope_globs":[]} (exact 44 UTF-8 bytes!).
    const args600 = {
      objective: "fix-item-44",
      scope_globs: Array.from({ length: 600 }, () => 123),
    };
    const expectedProjected = { objective: "fix-item-44", scope_globs: [] };
    expect(Buffer.byteLength(jcs(expectedProjected), "utf8")).toBe(44);

    // 1. Direct synchronous projectArgsForReplay must preserve the 44-byte projected object.
    const directProjected = projectArgsForReplay("dispatch", args600, []);
    expect(directProjected).toEqual(expectedProjected);
    expect(directProjected).not.toHaveProperty("_omitted");

    // 2. End-to-end runTurn step-2 replay must also preserve the 44-byte projected object
    //    in both countInputTokens and stream (complete) payloads.
    const countedPayloads: Array<Omit<LLMRequestPayload, "max_tokens">> = [];
    const streamedPayloads: LLMRequestPayload[] = [];
    let step = 0;

    const provider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r26-02-proj44.local",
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
        return { ok: true, input_tokens: 60 };
      },
      stream: async (payload) => {
        streamedPayloads.push(payload);
        step += 1;
        if (step === 1) {
          return {
            ok: true,
            text: "",
            tool_calls: [{ id: "tc_600_bad", name: "dispatch", raw_arguments: args600 }],
            usage: { input_tokens: 60, output_tokens: 20 },
            usage_present: true,
            stop_reason: "tool_use",
          };
        }
        return {
          ok: true,
          text: "",
          tool_calls: [
            {
              id: "tc_ok",
              name: "stop",
              raw_arguments: { reason_code: "bad_input", summary: "ok" },
            },
          ],
          usage: { input_tokens: 80, output_tokens: 20 },
          usage_present: true,
          stop_reason: "tool_use",
        };
      },
    };

    const clock: MonotonicClock = { now: () => performance.now() };
    const secrets: SecretProvider = { get: () => undefined, allValues: () => [] };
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
      const res = await rt.runtime.runTurn({
        ...makeTurnReq(GOAL_A, "62P1", ["dispatch", "stop"]),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(res.kind).toBe("decision");
      expect(countedPayloads.length).toBeGreaterThanOrEqual(2);
      expect(streamedPayloads.length).toBe(2);

      for (const payload of [countedPayloads[1]!, streamedPayloads[1]!]) {
        const assistantMsg = payload.messages.find((m) => m.role === "assistant");
        expect(assistantMsg).toBeDefined();
        if (assistantMsg && assistantMsg.role === "assistant") {
          const tc = assistantMsg.content.find((b) => b.type === "tool_call");
          expect(tc).toBeDefined();
          if (tc && tc.type === "tool_call") {
            expect(tc.arguments).toEqual(expectedProjected);
            expect(tc.arguments).not.toHaveProperty("_omitted");
          }
        }
      }
    } finally {
      await rt.dispose();
    }

    // 3. Genuinely oversized projected args (> 4 KiB post-projection) still emit a spec-compliant
    //    omission marker cleanly within <= 4096 (and <= 16384) UTF-8 bytes.
    const trulyLargeArgs = {
      objective: "fix",
      scope_globs: Array.from({ length: 1000 }, (_, i) => `src/file-${i}.ts`),
    };
    const omittedProj = projectArgsForReplay("dispatch", trulyLargeArgs, []);
    expect(omittedProj).toHaveProperty("_omitted");
    expect(String((omittedProj as Record<string, unknown>)["_omitted"])).toMatch(/^\d+ bytes$/);
    expect(Buffer.byteLength(jcs(omittedProj), "utf8")).toBeLessThanOrEqual(4096);
  });
});
