import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  type BuiltContext,
  type GoalView,
  type LLMProvider,
  type Logger,
  type SecretProvider,
  type TurnEvent,
  type TurnRequest,
  type TurnResult,
} from "../../../src/reasoning/index.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
// Valid Crockford ULID shape, distinct from GOAL_A.
const FOREIGN_GOAL = "g_01ARZ3NDEKTSV4RRFFQ69G5FB0";
const FOREIGN_TENANT = "tenant_FOREIGN_CANARY_X9";
const CANARY_OBJECTIVE = "OBJECTIVE_FOREIGN_CANARY_MARKER_R51";
const CANARY_EVIDENCE = "EVIDENCE_FOREIGN_CANARY_MARKER_R51";
const CANARY_FIXTURE = "fixture-FOREIGN-CANARY-R51";
const CANARIES = [FOREIGN_GOAL, FOREIGN_TENANT, CANARY_OBJECTIVE, CANARY_EVIDENCE, CANARY_FIXTURE];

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

function foreignGoalView(): GoalView {
  return {
    async getGoal() {
      return {
        goal_id: FOREIGN_GOAL,
        tenant_id: FOREIGN_TENANT,
        fixture: CANARY_FIXTURE,
        scenario: "s-foreign",
        origin: "fixture",
        state: "dispatch",
        objective: CANARY_OBJECTIVE,
        allowed_scope: ["src/**"],
        evidence: [CANARY_EVIDENCE],
        budget: {
          max_tokens: 100000,
          max_agent_turns: 10,
          max_worker_runs: 5,
          max_wall_clock_s: 600,
        },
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

function makeTurnReq(suffix: string): TurnRequest {
  const context: BuiltContext = { prompt_version: "p1", system: "SYS", user: "u" };
  return {
    goal_id: GOAL_A,
    turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${suffix}`,
    phase: "dispatch",
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: ["stop"],
    context,
    budget_remaining_tokens: 100000,
    deadline_ms: 20_000,
  };
}

function detailOf(res: TurnResult): string {
  if (res.kind === "failed") return res.detail;
  if (res.kind === "aborted") return res.abort_reason;
  return "";
}

function assertNoCanaries(label: string, text: string): void {
  for (const marker of CANARIES) {
    expect(text.includes(marker), `${label} must not contain ${marker}`).toBe(false);
  }
}

function capturingProvider(sink: { counts: string[]; completions: string[] }): LLMProvider {
  let streams = 0;
  return {
    providerId: "anthropic",
    hostKey: "r51-01-ownership.local",
    model: "claude-test",
    maxOutputTokens: 2048,
    marginPct: 10,
    marginAbs: 512,
    guardTokens: 2048,
    countTimeoutMs: 5000,
    attemptTimeoutMs: 30000,
    requiresApiKey: false,
    countInputTokens: async (payload) => {
      const serialized = JSON.stringify(payload);
      if (streams >= 1) sink.counts.push(serialized);
      return { ok: true, input_tokens: 40 };
    },
    stream: async (payload) => {
      streams += 1;
      const serialized = JSON.stringify(payload);
      if (streams >= 2) sink.completions.push(serialized);
      if (streams === 1) {
        return {
          ok: true,
          text: "",
          tool_calls: [{ id: "g1", name: "get_goal", raw_arguments: {} }],
          usage: { input_tokens: 40, output_tokens: 7 },
          usage_present: true,
          stop_reason: "tool_use",
        };
      }
      return {
        ok: true,
        text: "",
        tool_calls: [
          {
            id: "s1",
            name: "stop",
            raw_arguments: { reason_code: "bad_input", summary: "ok" },
          },
        ],
        usage: { input_tokens: 42, output_tokens: 5 },
        usage_present: true,
        stop_reason: "tool_use",
      };
    },
  };
}

describe("R51-01 (A2 #1): get_goal rejects misattributed GoalView before tool result / step-2 replay", () => {
  it("foreign tenant_id + goal_id canaries never enter tool result, audit events, or step-2 count/completion payloads", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const events: TurnEvent[] = [];
    const sink = { counts: [] as string[], completions: [] as string[] };
    const rt = AgentRuntimeFactory.create("pi", {
      provider: capturingProvider(sink),
      goalView: foreignGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] } satisfies SecretProvider,
      logger: makeLogger(),
      max_steps: 2,
    });
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("5101"),
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          events.push(ev);
        },
      });

      const eventSummary = events.map((e) => `${e.kind}:${e.tool}:ok=${String(e.ok)}`).join("|");
      const toolReturned = events.filter((e) => e.kind === "tool_returned" && e.tool === "get_goal");
      expect(
        toolReturned.length,
        `kind=${res.kind} detail=${detailOf(res)} events=${eventSummary} get_goal tool_returned`,
      ).toBeGreaterThanOrEqual(1);
      for (const ev of events) {
        assertNoCanaries(`event ${ev.kind}/${ev.tool}`, `${ev.tool}\n${ev.preview}`);
      }
      for (const ev of toolReturned) {
        expect(ev.ok, "misattributed get_goal must fail closed").toBe(false);
        expect(ev.preview, "fail-closed preview is store_unavailable").toBe("store_unavailable");
      }

      expect(
        sink.counts.length + sink.completions.length,
        `kind=${res.kind} detail=${detailOf(res)} step-2 payloads`,
      ).toBeGreaterThan(0);
      for (const body of sink.counts) assertNoCanaries("step-2 count", body);
      for (const body of sink.completions) assertNoCanaries("step-2 completion", body);
      assertNoCanaries("turn result", JSON.stringify(res));
    } finally {
      await rt.dispose();
    }
  });
});
