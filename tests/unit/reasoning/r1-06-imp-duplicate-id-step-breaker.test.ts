import { describe, expect, it } from "vitest";
import {
  BreakerRegistry,
  type BuiltContext,
  type GoalView,
  type LLMProvider,
  type Logger,
  type MonotonicClock,
  type Telemetry,
  type TurnEvent,
  type TurnRequest,
} from "../../../src/reasoning/index.js";
import { stampPointerOwnership } from "./helpers/ownership-fakes.js";
import { createPiAgentRuntime, setTestSleep } from "../../../src/reasoning/testing.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const TURN_1 = "turn_01ARZ3NDEKTSV4RRFFQ69G5FA1";
const SHA_VALID = "a".repeat(64);
const SHA_FOREIGN = "b".repeat(64);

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

function makeGoalView(): { goalView: GoalView; readPointers: string[] } {
  const readPointers: string[] = [];
  const goalView: GoalView = {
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
        evidence: [`artifact:${SHA_VALID}`],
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
      readPointers.push(pointer);
      if (pointer === `artifact:${SHA_VALID}`) {
        return stampPointerOwnership({ source: "ci_log", lines: ["valid line 1"] }, pointer, "default", GOAL_A);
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
  return { goalView, readPointers };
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
    budget_remaining_tokens: 100000,
    deadline_ms: 60000,
    ...overrides,
  };
}

function makeClock(now = 1000): MonotonicClock {
  return { now: () => now };
}

describe("R1-06 (A1#6): duplicate provider toolCall.id does not collide in pre-scan, execution, or audit", () => {
  it("executes and audits two read_evidence calls with identical provider ID independently without overwriting args or dropping events", async () => {
    const { goalView, readPointers } = makeGoalView();
    const seenPayloads: unknown[] = [];
    let step = 0;
    const provider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "dup-id",
      model: "claude",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 2048,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 60000,
      requiresApiKey: false,
      async countInputTokens() {
        return { ok: true, input_tokens: 50 };
      },
      async stream(payload) {
        seenPayloads.push(structuredClone(payload));
        step += 1;
        if (step === 1) {
          return {
            ok: true,
            text: "",
            tool_calls: [
              { id: "dup_call", name: "read_evidence", raw_arguments: { pointer: `artifact:${SHA_VALID}` } },
              { id: "dup_call", name: "read_evidence", raw_arguments: { pointer: `artifact:${SHA_FOREIGN}` } },
            ],
            usage: { input_tokens: 50, output_tokens: 10 },
            stop_reason: "tool_use",
          };
        }
        return {
          ok: true,
          text: "",
          tool_calls: [{ id: "dup_call", name: "classify", raw_arguments: { size: "small", reason: "ok" } }],
          usage: { input_tokens: 50, output_tokens: 5 },
          stop_reason: "tool_use",
        };
      },
    };

    const rt = createPiAgentRuntime({
      provider,
      goalView,
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      clock: makeClock(),
    });

    const events: TurnEvent[] = [];
    const res = await rt.runTurn({
      ...makeTurnReq(),
      signal: new AbortController().signal,
      onEvent: async (e) => {
        events.push(e);
      },
    });

    expect(res.kind).toBe("decision");
    // Both distinct pointers were actually checked (second was NOT overwritten by first!)
    expect(readPointers).toEqual([`artifact:${SHA_VALID}`, `artifact:${SHA_FOREIGN}`]);

    const step1Called = events.filter((e) => e.step === 1 && e.kind === "tool_called");
    const step1Returned = events.filter((e) => e.step === 1 && e.kind === "tool_returned");
    expect(step1Called).toHaveLength(2);
    expect(step1Returned).toHaveLength(2);
    expect(step1Returned[0]!.ok).toBe(true);
    expect(step1Returned[1]!.ok).toBe(false);
    expect(step1Returned[1]!.preview).toBe("not_found");

    // Outbound replay uses distinct host IDs c1_0 and c1_1, never provider's dup_call
    const step2Json = JSON.stringify(seenPayloads[1]);
    expect(step2Json).toContain("c1_0");
    expect(step2Json).toContain("c1_1");
    expect(step2Json).not.toContain("dup_call");
  });
});

describe("R1-IMP-01 (A1-Imp#4/A2-Imp#2): logical step counts on first actually sent attempt", () => {
  it("records logical_steps=1 when step 1 sends 4 failing attempts and logical_steps=0 when blocked before send", async () => {
    const spans: Array<{ name: string; attrs: Record<string, unknown> }> = [];
    const telemetry: Telemetry = {
      startSpan(name, attrs) {
        const rec = { name, attrs: { ...(attrs as Record<string, unknown>) } };
        spans.push(rec);
        return {
          setAttr(k, v) {
            rec.attrs[k] = v;
          },
          recordError() {},
          end() {},
        };
      },
      counter: () => ({ inc() {} }),
      histogram: () => ({ observe() {} }),
      flush: async () => {},
    };

    const failingProvider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "step-count-fail",
      model: "claude",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 2048,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 60000,
      requiresApiKey: false,
      async countInputTokens() {
        return { ok: true, input_tokens: 50 };
      },
      async stream() {
        return { ok: false, error_kind: "http_5xx", http_status: 503 };
      },
    };

    const rt = createPiAgentRuntime({
      provider: failingProvider,
      goalView: makeGoalView().goalView,
      breakers: new BreakerRegistry(makeClock()),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      telemetry,
      clock: makeClock(),
    });
    setTestSleep(rt, async () => {});

    const resFail = await rt.runTurn({
      ...makeTurnReq(),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    expect(resFail).toMatchObject({ kind: "failed", failure: "llm_unavailable", detail: "retries_exhausted" });

    const turnSpanFail = spans.find((s) => s.name === "reasoning.turn");
    expect(turnSpanFail?.attrs["logical_steps"]).toBe(1);
    expect(turnSpanFail?.attrs["request_attempts"]).toBe(4);

    // Blocked by budget before any completion attempt -> logical_steps=0, request_attempts=0
    spans.length = 0;
    const resBlocked = await rt.runTurn({
      ...makeTurnReq({ budget_remaining_tokens: 0 }),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    expect(resBlocked).toMatchObject({ kind: "failed", detail: "budget_insufficient" });
    const turnSpanBlocked = spans.find((s) => s.name === "reasoning.turn");
    expect(turnSpanBlocked?.attrs["logical_steps"]).toBe(0);
    expect(turnSpanBlocked?.attrs["request_attempts"]).toBe(0);
  });
});

describe("R1-IMP-02 (A2-Imp#1): re-check breaker before every countInputTokens retry", () => {
  it("stops count retries with circuit_open if another turn opens the breaker during count backoff", async () => {
    const clock = makeClock(1000);
    const breakers = new BreakerRegistry(clock);
    const key = { providerId: "anthropic", hostKey: "count-breaker-recheck" };
    let countCalls = 0;

    const provider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "count-breaker-recheck",
      model: "claude",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 2048,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 60000,
      requiresApiKey: false,
      async countInputTokens() {
        countCalls += 1;
        return { ok: false, error_kind: "http_5xx", http_status: 503 };
      },
      async stream() {
        return { ok: false, error_kind: "http_5xx", http_status: 503 };
      },
    };

    const rt = createPiAgentRuntime({
      provider,
      goalView: makeGoalView().goalView,
      breakers,
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      clock,
    });
    setTestSleep(rt, async () => {
      // Simulate concurrent turn tripping the shared breaker during count backoff!
      for (let i = 0; i < 5; i += 1) {
        const s = breakers.tryClaimSendSlot(key);
        if (s.ok) breakers.recordFailure(key, s, "http_5xx");
      }
    });

    const res = await rt.runTurn({
      ...makeTurnReq(),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });

    expect(countCalls).toBe(1);
    expect(res).toMatchObject({ kind: "failed", failure: "llm_unavailable", detail: "circuit_open" });
  });
});
