import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  MAX_TOOL_RESULT_BYTES,
  StoreUnavailableError,
  type BuiltContext,
  type GoalView,
  type LLMProvider,
  type LLMRequestPayload,
  type Logger,
  type MonotonicClock,
  type SecretProvider,
  type TurnEvent,
  type TurnRequest,
} from "../../../src/reasoning/index.js";
import { stampPointerOwnership } from "./helpers/ownership-fakes.js";
import {
  MAX_REPLAY_PAYLOAD_RETAINED_BYTES,
  executeReadOnlyToolDetailed,
  renderToolResultForReplayAsync,
} from "../../../src/reasoning/application/tools.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const PTR_A = `artifact:${"d".repeat(64)}`;
const MAX_PER_CALL_RETAINED_BYTES = MAX_REPLAY_PAYLOAD_RETAINED_BYTES;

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

function makeTurnReq(turnSuffix: string, deadlineMs = 10_000): TurnRequest {
  const context: BuiltContext = {
    prompt_version: "p1",
    system: "SYS",
    user: "ordinary prompt",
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
    deadline_ms: deadlineMs,
  };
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

describe("R28-03 (A2 C2 + A1 Imp #1 + A2 Imp #2): bounded replay retention for 10 MiB artifacts and R31 sanitization catch separation", () => {
  it("bounds retained replayPayload to <= 32 KiB on a 10 MiB single-line artifact while preserving <= 16 KiB post-rotation replay", async () => {
    const rotatedSecret = "R28_BIGLINE_SECRET_777";
    const tenMiBLine = `head ${rotatedSecret} ` + "x".repeat(10 * 1024 * 1024);

    const goalView: GoalView = {
      async getGoal() {
        return {
          goal_id: GOAL_A,
          tenant_id: "default",
          fixture: "fix-math",
          scenario: "s1",
          origin: "fixture",
          state: "dispatch",
          objective: "check",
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
        return stampPointerOwnership({ source: "ci_log", lines: [tenMiBLine] }, pointer, "default", GOAL_A);
      },
      async readEvent() {
        return null;
      },
      async listEvents() {
        return [];
      },
    };

    const sig = new AbortController().signal;
    const res = await executeReadOnlyToolDetailed(
      "read_evidence",
      { pointer: PTR_A },
      { goal_id: GOAL_A, goalView, known: [], logger: makeLogger() },
      sig,
    );

    expect(res.ok).toBe(true);
    assertBalancedUntrusted(res.content, "ci_log");
    expect(res.replayPayload).toBeDefined();

    // Retained replay material MUST stay strictly <= 32 KiB instead of retaining the 10 MiB single line!
    const retainedJsonBytes = Buffer.byteLength(JSON.stringify(res.replayPayload), "utf8");
    expect(retainedJsonBytes).toBeLessThanOrEqual(MAX_PER_CALL_RETAINED_BYTES);

    // Post-rotation replay must still redact the rotated secret cleanly in <= 16 KiB with balanced tags.
    const t0 = performance.now();
    const replayed = await renderToolResultForReplayAsync(
      res.replayPayload!,
      [rotatedSecret],
      { signal: sig },
    );
    const replayMs = performance.now() - t0;
    assertBalancedUntrusted(replayed, "ci_log");
    expect(replayed).not.toContain(rotatedSecret);
    expect(replayed).toContain("[REDACTED:known_secret]");
    expect(replayed).toContain("[truncated ");
    expect(replayMs).toBeLessThan(100);
  });

  it("enforces per-turn aggregate replay byte cap across repeated 10 MiB single-line calls and keeps abort/kill latency < 1s", async () => {
    const rotatedSecret = "R28_TURN_CAP_SECRET_888";
    const tenMiBBase = "y".repeat(10 * 1024 * 1024);
    const tenMiBLine = `row ${rotatedSecret} ` + tenMiBBase;
    const repeatedCalls = 24;

    const goalView: GoalView = {
      async getGoal() {
        return {
          goal_id: GOAL_A,
          tenant_id: "default",
          fixture: "fix-math",
          scenario: "s1",
          origin: "fixture",
          state: "dispatch",
          objective: "check",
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
        return stampPointerOwnership({ source: "ci_log", lines: [tenMiBLine] }, pointer, "default", GOAL_A);
      },
      async readEvent() {
        return null;
      },
      async listEvents() {
        return [];
      },
    };

    // Part A: 24 repeated 10 MiB single-line read_evidence calls + rotation -> bounded aggregate replay & fast step-2 replay
    {
      let activeSecrets: string[] = [];
      let returnedCount = 0;
      let step = 0;
      let step1EndedAt = 0;
      let step2CountStartedAt = 0;
      const countedPayloads: Array<Omit<LLMRequestPayload, "max_tokens">> = [];

      const provider: LLMProvider = {
        providerId: "anthropic",
        hostKey: "r28-03-turn-cap.local",
        model: "claude-test",
        maxOutputTokens: 2048,
        marginPct: 10,
        marginAbs: 512,
        guardTokens: 2048,
        countTimeoutMs: 5000,
        attemptTimeoutMs: 30000,
        requiresApiKey: false,
        countInputTokens: async (payload) => {
          if (step === 1 && step2CountStartedAt === 0) {
            step2CountStartedAt = performance.now();
          }
          countedPayloads.push(payload);
          return { ok: true, input_tokens: 100 };
        },
        stream: async () => {
          step += 1;
          if (step === 1) {
            return {
              ok: true,
              text: "",
              tool_calls: Array.from({ length: repeatedCalls }, (_, i) => ({
                id: `tc_big_${i}`,
                name: "read_evidence",
                raw_arguments: { pointer: PTR_A },
              })),
              usage: { input_tokens: 100, output_tokens: 40 },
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
            usage: { input_tokens: 120, output_tokens: 15 },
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
        secrets: { get: () => undefined, allValues: () => activeSecrets },
        logger: makeLogger(),
        max_steps: 2,
      });
      await rt.start();
      try {
        const res = await rt.runtime.runTurn({
          ...makeTurnReq("83A1", 20_000),
          signal: new AbortController().signal,
          onEvent: async (ev) => {
            if (ev.kind === "tool_returned") {
              returnedCount += 1;
              if (returnedCount === repeatedCalls) {
                activeSecrets = [rotatedSecret];
                step1EndedAt = performance.now();
              }
            }
          },
        });
        expect(res.kind).toBe("decision");
        expect(countedPayloads.length).toBe(2);

        const step2Results = countedPayloads[1]!.messages.filter((m) => m.role === "tool_result");
        expect(step2Results.length).toBe(repeatedCalls);

        let totalReplayedBytes = 0;
        for (const msg of step2Results) {
          assertBalancedUntrusted(msg.content, "ci_log");
          expect(msg.content).not.toContain(rotatedSecret);
          expect(msg.content).toContain("[REDACTED:known_secret]");
          // R29-03 (A1 C3 + A2 C3): No lossy 256 KiB turn compaction — EVERY call replays its
          // complete <= 16 KiB spec-compliant result instead of wiping earlier bodies to 0 bytes!
          expect(Buffer.byteLength(msg.content, "utf8")).toBeGreaterThan(15 * 1024);
          totalReplayedBytes += Buffer.byteLength(msg.content, "utf8");
        }
        // Per-call retention stays <= 32 KiB (<= 768 KiB heap for 24 calls vs 240 MiB raw!),
        // while every single call preserves its complete <= 16 KiB output (> 360 KiB across 24 calls).
        expect(totalReplayedBytes).toBeGreaterThan(360 * 1024);
        expect(totalReplayedBytes).toBeLessThanOrEqual(repeatedCalls * MAX_TOOL_RESULT_BYTES);
        // Step-2 replay over 24 calls must be fast (not re-scanning 240 MiB!).
        expect(step2CountStartedAt - step1EndedAt).toBeLessThan(500);
      } finally {
        await rt.dispose();
      }
    }

    // Part B: Kill/abort latency during repeated 10 MiB artifact calls stays strictly < 1s.
    {
      let step = 0;
      const ac = new AbortController();
      let killedAt = 0;

      const provider: LLMProvider = {
        providerId: "anthropic",
        hostKey: "r28-03-kill.local",
        model: "claude-test",
        maxOutputTokens: 2048,
        marginPct: 10,
        marginAbs: 512,
        guardTokens: 2048,
        countTimeoutMs: 5000,
        attemptTimeoutMs: 30000,
        requiresApiKey: false,
        countInputTokens: async () => ({ ok: true, input_tokens: 80 }),
        stream: async () => {
          step += 1;
          return {
            ok: true,
            text: "",
            tool_calls: Array.from({ length: 32 }, (_, i) => ({
              id: `tc_kill_${i}`,
              name: "read_evidence",
              raw_arguments: { pointer: PTR_A },
            })),
            usage: { input_tokens: 80, output_tokens: 30 },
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
        secrets: { get: () => undefined, allValues: () => [] },
        logger: makeLogger(),
        max_steps: 2,
      });
      await rt.start();
      try {
        let sawFirstReturned = false;
        const res = await rt.runtime.runTurn({
          ...makeTurnReq("83K1"),
          signal: ac.signal,
          onEvent: async (ev) => {
            if (ev.kind === "tool_returned" && !sawFirstReturned) {
              sawFirstReturned = true;
              setTimeout(() => {
                killedAt = performance.now();
                ac.abort("kill");
              }, 10);
            }
          },
        });
        const settledMs = performance.now() - killedAt;
        expect(killedAt).toBeGreaterThan(0);
        expect(res.kind).toBe("aborted");
        if (res.kind === "aborted") {
          expect(res.abort_reason).toBe("kill");
        }
        expect(settledMs).toBeLessThan(1000);
      } finally {
        await rt.dispose();
      }
    }
  }, 15_000);

  it("distinguishes GoalView storage rejection (store_unavailable per C5-RT-01a) from sanitization throw (R31 adapter_internal_error)", async () => {
    const clock: MonotonicClock = { now: () => performance.now() };
    const secrets: SecretProvider = { get: () => undefined, allValues: () => [] };

    // Subcase 1: GoalView storage rejection -> `store_unavailable` to model, turn continues & decides (C5-RT-01a).
    {
      let step = 0;
      const countedPayloads: Array<Omit<LLMRequestPayload, "max_tokens">> = [];
      const events: TurnEvent[] = [];
      const storeErrView: GoalView = {
        async getGoal() {
          throw new StoreUnavailableError("pg_connection_refused");
        },
        async listTasks() {
          return [];
        },
        async getTaskResult() {
          return null;
        },
        async readPointer() {
          throw new StoreUnavailableError("blob_store_offline");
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
        hostKey: "r28-03-store-err.local",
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
          return { ok: true, input_tokens: 45 };
        },
        stream: async () => {
          step += 1;
          if (step === 1) {
            return {
              ok: true,
              text: "",
              tool_calls: [
                { id: "tc_g", name: "get_goal", raw_arguments: {} },
                { id: "tc_r", name: "read_evidence", raw_arguments: { pointer: PTR_A } },
              ],
              usage: { input_tokens: 45, output_tokens: 15 },
              usage_present: true,
              stop_reason: "tool_use",
            };
          }
          return {
            ok: true,
            text: "",
            tool_calls: [
              { id: "tc_s", name: "stop", raw_arguments: { reason_code: "bad_input", summary: "store down" } },
            ],
            usage: { input_tokens: 55, output_tokens: 12 },
            usage_present: true,
            stop_reason: "tool_use",
          };
        },
      };

      const rt = AgentRuntimeFactory.create("pi", {
        provider,
        goalView: storeErrView,
        breakers: new BreakerRegistry(clock),
        clock,
        secrets,
        logger: makeLogger(),
        max_steps: 2,
      });
      await rt.start();
      try {
        const res = await rt.runtime.runTurn({
          ...makeTurnReq("83S1"),
          signal: new AbortController().signal,
          onEvent: async (ev) => {
            events.push(ev);
          },
        });
        expect(res.kind).toBe("decision");
        expect(countedPayloads.length).toBe(2);
        const step2Results = countedPayloads[1]!.messages.filter((m) => m.role === "tool_result");
        expect(step2Results.map((m) => m.content)).toEqual(["store_unavailable", "store_unavailable"]);
        const returned = events.filter((e) => e.kind === "tool_returned" && e.step === 1);
        expect(returned.map((e) => e.preview)).toEqual(["store_unavailable", "store_unavailable"]);
      } finally {
        await rt.dispose();
      }
    }

    // Subcase 2: Internal sanitization/formatting throw in `get_goal` -> R31 `failed / llm_unavailable / adapter_internal_error`, 0 step-2 LLM calls, NEVER `store_unavailable`.
    {
      let countCalls = 0;
      let streamCalls = 0;
      const events: TurnEvent[] = [];

      const throwingSanitizeGoalView: GoalView = {
        async getGoal() {
          const poisonedBudget = {
            max_tokens: 100000,
            max_agent_turns: 10,
            max_worker_runs: 5,
            max_wall_clock_s: 600,
          };
          // Getter runs only during `redactJsonValue` inside `renderToolResultForReplayAsync`,
          // AFTER `goalView.getGoal()` has already resolved cleanly!
          Object.defineProperty(poisonedBudget, "max_tokens", {
            enumerable: true,
            get() {
              throw new Error("injected_goal_sanitization_fault");
            },
          });
          return {
            goal_id: GOAL_A,
            tenant_id: "default",
            fixture: "fix-math",
            scenario: "s1",
            origin: "fixture",
            state: "dispatch",
            objective: "ok",
            allowed_scope: ["src/**"],
            evidence: [],
            budget: poisonedBudget,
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

      const provider: LLMProvider = {
        providerId: "anthropic",
        hostKey: "r28-03-san-goal.local",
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
          return { ok: true, input_tokens: 45 };
        },
        stream: async () => {
          streamCalls += 1;
          return {
            ok: true,
            text: "",
            tool_calls: [{ id: "tc_g_boom", name: "get_goal", raw_arguments: {} }],
            usage: { input_tokens: 45, output_tokens: 12 },
            usage_present: true,
            stop_reason: "tool_use",
          };
        },
      };

      const rt = AgentRuntimeFactory.create("pi", {
        provider,
        goalView: throwingSanitizeGoalView,
        breakers: new BreakerRegistry(clock),
        clock,
        secrets,
        logger: makeLogger(),
        max_steps: 2,
      });
      await rt.start();
      try {
        const res = await rt.runtime.runTurn({
          ...makeTurnReq("83E1"),
          signal: new AbortController().signal,
          onEvent: async (ev) => {
            events.push(ev);
          },
        });
        expect(countCalls).toBe(1);
        expect(streamCalls).toBe(1);
        expect(res.kind).toBe("failed");
        if (res.kind === "failed") {
          expect(res.failure).toBe("llm_unavailable");
          expect(res.detail).toBe("adapter_internal_error");
        }
        expect(JSON.stringify(events)).not.toContain("store_unavailable");
      } finally {
        await rt.dispose();
      }
    }

    // Subcase 3: Internal sanitization throw inside `read_evidence` (`redactLineRangeAsync`) -> R31 `failed / llm_unavailable / adapter_internal_error`, 0 step-2 LLM calls, NEVER `store_unavailable`.
    {
      let countCalls = 0;
      let streamCalls = 0;
      const events: TurnEvent[] = [];

      const throwingSanitizeReadView: GoalView = {
        async getGoal() {
          return {
            goal_id: GOAL_A,
            tenant_id: "default",
            fixture: "fix-math",
            scenario: "s1",
            origin: "fixture",
            state: "dispatch",
            objective: "ok",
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
          // Array resolves cleanly from GoalView, then throws when redactLineRangeAsync reads line[0].
          const poisonedLines: string[] = ["ok"];
          Object.defineProperty(poisonedLines, 0, {
            enumerable: true,
            get() {
              throw new Error("injected_read_evidence_sanitization_fault");
            },
          });
          return stampPointerOwnership({ source: "ci_log", lines: poisonedLines }, pointer, "default", GOAL_A);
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
        hostKey: "r28-03-san-read.local",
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
          return { ok: true, input_tokens: 45 };
        },
        stream: async () => {
          streamCalls += 1;
          return {
            ok: true,
            text: "",
            tool_calls: [
              { id: "tc_r_boom", name: "read_evidence", raw_arguments: { pointer: PTR_A } },
            ],
            usage: { input_tokens: 45, output_tokens: 12 },
            usage_present: true,
            stop_reason: "tool_use",
          };
        },
      };

      const rt = AgentRuntimeFactory.create("pi", {
        provider,
        goalView: throwingSanitizeReadView,
        breakers: new BreakerRegistry(clock),
        clock,
        secrets,
        logger: makeLogger(),
        max_steps: 2,
      });
      await rt.start();
      try {
        const res = await rt.runtime.runTurn({
          ...makeTurnReq("83E2"),
          signal: new AbortController().signal,
          onEvent: async (ev) => {
            events.push(ev);
          },
        });
        expect(countCalls).toBe(1);
        expect(streamCalls).toBe(1);
        expect(res.kind).toBe("failed");
        if (res.kind === "failed") {
          expect(res.failure).toBe("llm_unavailable");
          expect(res.detail).toBe("adapter_internal_error");
        }
        expect(JSON.stringify(events)).not.toContain("store_unavailable");
      } finally {
        await rt.dispose();
      }
    }
  });
});
