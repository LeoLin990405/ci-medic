import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  MAX_TOOL_RESULT_BYTES,
  type BuiltContext,
  type GoalView,
  type LLMProvider,
  type LLMRequestPayload,
  type Logger,
  type MonotonicClock,
  type TurnEvent,
  type TurnRequest,
} from "../../../src/reasoning/index.js";
import { stampPointerOwnership } from "./helpers/ownership-fakes.js";
import {
  MAX_REPLAY_PAYLOAD_RETAINED_BYTES,
  executeReadOnlyToolDetailed,
  measureReplayPayloadBytes,
} from "../../../src/reasoning/application/tools.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const PTR_CTRL = `artifact:${"c".repeat(64)}`;
const PTR_BIG = `artifact:${"b".repeat(64)}`;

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

function makeTurnReq(turnSuffix: string): TurnRequest {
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
    deadline_ms: 20_000,
  };
}

function controlCharLine(byte = 0x01): string {
  const n = 8 * 1024;
  return "\x01".repeat(n).replaceAll("\x01", String.fromCharCode(byte));
}

describe("R30-03 (A1 #3 + A2 #3): lossless <= 16 KiB tool results under 6x JSON expansion and R31 event sanitization faults", () => {
  it("retains 8 KiB control-char tool results byte-identical across step-2 countInputTokens and stream replay", async () => {
    const body = controlCharLine(0x01);
    let activeSecrets: string[] = [];
    const goalView: GoalView = {
      async getGoal() {
        return {
          goal_id: GOAL_A,
          tenant_id: "default",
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
        return stampPointerOwnership({ source: "ci_log", lines: [body] }, pointer, "default", GOAL_A);
      },
      async readEvent() {
        return null;
      },
      async listEvents() {
        return [];
      },
    };
    const sig = new AbortController().signal;
    const expectedInitial = await executeReadOnlyToolDetailed(
      "read_evidence",
      { pointer: PTR_CTRL },
      { goal_id: GOAL_A, goalView, known: [], logger: makeLogger() },
      sig,
    );
    expect(expectedInitial.ok).toBe(true);
    const step1ToolResult = expectedInitial.content;

    const counted: Array<Omit<LLMRequestPayload, "max_tokens">> = [];
    const streamed: LLMRequestPayload[] = [];
    let step = 0;

    const provider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r30-03-ctrl-replay.local",
      model: "claude-test",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 2048,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 30000,
      requiresApiKey: false,
      countInputTokens: async (p) => {
        counted.push(p);
        return { ok: true, input_tokens: 80 };
      },
      stream: async (p) => {
        streamed.push(p);
        step += 1;
        if (step === 1) {
          return {
            ok: true,
            text: "",
            tool_calls: [{ id: "tc1", name: "read_evidence", raw_arguments: { pointer: PTR_CTRL } }],
            usage: { input_tokens: 50, output_tokens: 12 },
            usage_present: true,
            stop_reason: "tool_use",
          };
        }
        return {
          ok: true,
          text: "",
          tool_calls: [
            { id: "tc2", name: "stop", raw_arguments: { reason_code: "bad_input", summary: "ok" } },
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
      goalView,
      breakers: new BreakerRegistry(clock),
      clock,
      secrets: { get: () => undefined, allValues: () => activeSecrets },
      logger: makeLogger(),
      max_steps: 2,
    });
    await rt.start();
    const events: TurnEvent[] = [];
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("03A"),
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          events.push(ev);
        },
      });
      expect(res.kind).toBe("decision");
      expect(Buffer.byteLength(step1ToolResult, "utf8")).toBeLessThanOrEqual(MAX_TOOL_RESULT_BYTES);
      expect(measureReplayPayloadBytes(expectedInitial.replayPayload!)).toBeLessThanOrEqual(
        MAX_REPLAY_PAYLOAD_RETAINED_BYTES,
      );

      const extractToolResult = (payload: LLMRequestPayload): string | null => {
        for (const m of payload.messages) {
          if (m.role === "tool_result" && typeof m.content === "string") return m.content;
        }
        return null;
      };

      expect(counted.length).toBeGreaterThanOrEqual(2);
      expect(streamed.length).toBeGreaterThanOrEqual(2);
      const countReplay = extractToolResult(counted[1]!);
      const streamReplay = extractToolResult(streamed[1]!);
      expect(countReplay).toBe(step1ToolResult);
      expect(streamReplay).toBe(step1ToolResult);

      activeSecrets = ["ROTATE_CTRL_SECRET_3030"];
      const res2 = await rt.runtime.runTurn({
        ...makeTurnReq("03A2"),
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          if (ev.kind === "tool_returned" && ev.tool === "read_evidence") {
            expect(JSON.stringify(ev)).not.toContain("ROTATE_CTRL_SECRET_3030");
          }
        },
      });
      expect(res2.kind).toBe("decision");
    } finally {
      await rt.dispose();
    }
  });

  it("keeps per-call and per-turn replay bounded above 128 KiB and on 10 MiB artifacts", async () => {
    const tenMiBLine = "z".repeat(10 * 1024 * 1024);
    const goalView: GoalView = {
      async getGoal() {
        return {
          goal_id: GOAL_A,
          tenant_id: "default",
          fixture: "fix-math",
          scenario: "s1",
          origin: "fixture",
          state: "dispatch",
          objective: "o",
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
      async readPointer(_gid, pointer) {
        if (pointer === PTR_BIG) {
          bigReadBytes = Buffer.byteLength(tenMiBLine, "utf8");
          return stampPointerOwnership({ source: "ci_log", lines: [tenMiBLine] }, pointer, "default", GOAL_A);
        }
        const oversize = "\x01".repeat(140 * 1024);
        return stampPointerOwnership({ source: "ci_log", lines: [oversize] }, pointer, "default", GOAL_A);
      },
      async readEvent() {
        return null;
      },
      async listEvents() {
        return [];
      },
    };

    let bigReadBytes = 0;
    let providerStep = 0;
    let step2SerializedBytes = 0;
    const provider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r30-03-bounds.local",
      model: "claude-test",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 2048,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 30000,
      requiresApiKey: false,
      countInputTokens: async (payload) => {
        if (providerStep >= 1) {
          step2SerializedBytes = measureReplayPayloadBytes(payload as LLMRequestPayload);
        }
        return { ok: true, input_tokens: 50 };
      },
      stream: async () => {
        providerStep += 1;
        if (providerStep === 1) {
          return {
            ok: true,
            text: "",
            tool_calls: [{ id: "tc_big", name: "read_evidence", raw_arguments: { pointer: PTR_BIG } }],
            usage: { input_tokens: 50, output_tokens: 10 },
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
              raw_arguments: { reason_code: "bad_input", summary: "bounded" },
            },
          ],
          usage: { input_tokens: 60, output_tokens: 12 },
          usage_present: true,
          stop_reason: "tool_use",
        };
      },
    };

    const clock: MonotonicClock = { now: () => performance.now() };
    const turnBase = makeTurnReq("03B");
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
      expect(MAX_REPLAY_PAYLOAD_RETAINED_BYTES).toBe(128 * 1024);
      const res = await rt.runtime.runTurn({
        ...turnBase,
        allowed_tools: ["stop"],
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(res.kind).toBe("decision");
      expect(bigReadBytes).toBe(10 * 1024 * 1024);
      expect(step2SerializedBytes).toBeGreaterThan(0);
      expect(step2SerializedBytes).toBeLessThanOrEqual(MAX_REPLAY_PAYLOAD_RETAINED_BYTES);
    } finally {
      await rt.dispose();
    }
  });
});