import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  ContextBuilder,
  StoreUnavailableError,
  type BuiltContext,
  type GoalSnapshot,
  type GoalView,
  type LLMProvider,
  type Logger,
  type PointerContent,
  type PromptStore,
  type SecretProvider,
  type TurnEvent,
  type TurnRequest,
  type TurnResult,
} from "../../../src/reasoning/index.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const EV_A = "e_01ARZ3NDEKTSV4RRFFQ69G5FE1";
const EVENT_PTR = `event:${EV_A}`;
const SHA_A = "a".repeat(64);
const ARTIFACT_PTR = `artifact:${SHA_A}`;
const MARKER = "OVERSIZE_EVENT_CANARY_R53";
const TWO_MIB = 2 * 1024 * 1024;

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

function ownedGoal(overrides: Partial<GoalSnapshot> = {}): GoalSnapshot {
  return {
    goal_id: GOAL_A,
    tenant_id: "default",
    fixture: "fix-math",
    scenario: "s1",
    origin: "fixture",
    state: "dispatch",
    objective: "owned-objective",
    allowed_scope: ["src/**"],
    evidence: [],
    budget: { max_tokens: 100000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 600 },
    spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
    ...overrides,
  };
}

function baseView(overrides: Partial<GoalView> = {}): GoalView {
  return {
    async getGoal() {
      return ownedGoal();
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
    ...overrides,
  };
}

function oversizeEventContent(multiline: boolean): PointerContent {
  const body = {
    event_id: EV_A,
    tenant_id: "default",
    goal_id: GOAL_A,
    payload: multiline
      ? { rows: Array.from({ length: 30_000 }, (_, i) => `${MARKER}-row-${i}-${"z".repeat(60)}`) }
      : { blob: `${MARKER}-${"x".repeat(3 * 1024 * 1024)}` },
  };
  const text = JSON.stringify(body, null, multiline ? 2 : 0);
  expect(Buffer.byteLength(text, "utf8")).toBeGreaterThan(TWO_MIB);
  return {
    source: "event",
    lines: text.split("\n"),
    tenant_id: "default",
    goal_id: GOAL_A,
    event_id: EV_A,
  } as PointerContent;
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

function countingProvider(sink: { counts: number; streams: number }): LLMProvider {
  return {
    providerId: "anthropic",
    hostKey: "r53-03-oversize.local",
    model: "claude-test",
    maxOutputTokens: 2048,
    marginPct: 10,
    marginAbs: 512,
    guardTokens: 2048,
    countTimeoutMs: 5000,
    attemptTimeoutMs: 30000,
    requiresApiKey: false,
    countInputTokens: async () => {
      sink.counts += 1;
      return { ok: true, input_tokens: 40 };
    },
    stream: async () => {
      sink.streams += 1;
      if (sink.streams === 1) {
        return {
          ok: true,
          text: "",
          tool_calls: [{ id: "t1", name: "read_evidence", raw_arguments: { pointer: EVENT_PTR } }],
          usage: { input_tokens: 40, output_tokens: 7 },
          usage_present: true,
          stop_reason: "tool_use",
        };
      }
      return {
        ok: true,
        text: "",
        tool_calls: [
          { id: "s1", name: "stop", raw_arguments: { reason_code: "bad_input", summary: "ok" } },
        ],
        usage: { input_tokens: 42, output_tokens: 5 },
        usage_present: true,
        stop_reason: "tool_use",
      };
    },
  };
}

function oversizeParseCalls(spy: ReturnType<typeof vi.spyOn>): number {
  return spy.mock.calls.filter(
    (call) => typeof call[0] === "string" && (call[0] as string).length > TWO_MIB,
  ).length;
}

async function runOversizeToolTurn(suffix: string, multiline: boolean): Promise<void> {
  vi.stubEnv("NODE_ENV", "test");
  const parseSpy = vi.spyOn(JSON, "parse");
  const events: TurnEvent[] = [];
  const sink = { counts: 0, streams: 0 };
  let readPointerCalls = 0;
  const rt = AgentRuntimeFactory.create("pi", {
    provider: countingProvider(sink),
    goalView: baseView({
      async readPointer() {
        readPointerCalls += 1;
        return oversizeEventContent(multiline);
      },
    }),
    breakers: new BreakerRegistry(),
    secrets: { get: () => undefined, allValues: () => [] } satisfies SecretProvider,
    logger: makeLogger(),
    max_steps: 2,
  });
  await rt.start();
  try {
    const startedAt = performance.now();
    const res = await rt.runtime.runTurn({
      ...makeTurnReq(suffix),
      signal: new AbortController().signal,
      onEvent: async (ev) => {
        events.push(ev);
      },
    });
    const elapsed = performance.now() - startedAt;
    expect(elapsed, "oversize event must be rejected promptly").toBeLessThan(1_000);
    expect(res.kind, `kind=${res.kind} detail=${detailOf(res)}`).toBe("failed");
    if (res.kind === "failed") {
      expect(res.detail).toBe("adapter_internal_error");
    }
    expect(oversizeParseCalls(parseSpy), "0 JSON.parse calls on the oversize event body").toBe(0);
    expect(readPointerCalls, "0 subsequent evidence reads").toBe(1);
    expect(sink.counts, "0 step-2 count_tokens calls").toBe(1);
    expect(sink.streams, "0 step-2 completion calls").toBe(1);
    for (const ev of events) {
      expect(`${ev.tool}\n${ev.preview}`.includes(MARKER), "0 oversize bytes in events").toBe(false);
    }
    expect(JSON.stringify(res).includes(MARKER), "0 oversize bytes in the turn result").toBe(false);
  } finally {
    await rt.dispose();
  }
}

describe("R53-03: read_evidence rejects > 2 MiB events before joining or parsing", () => {
  it("single-line 3 MiB event fails closed with 0 parses of the oversize body and 0 step-2 calls", async () => {
    await runOversizeToolTurn("5331", false);
  });

  it("multi-line > 2 MiB event fails closed with 0 parses of the oversize body and 0 step-2 calls", async () => {
    await runOversizeToolTurn("5332", true);
  });
});

function makePrompts(): PromptStore {
  return {
    load: async () => ({
      prompt_version: "p1",
      system_template: "prompt_version: {{prompt_version}}\nAllowed decision tools: {{allowed_tools}}",
      tool_descriptions: {},
    }),
  };
}

const buildArgs = {
  tenant_id: "default",
  goal_id: GOAL_A,
  phase: "dispatch" as const,
  attempt: 1,
  awaiting_seq: 1,
  allowed_tools: ["stop"] as const,
};

async function runOversizeContextBuild(multiline: boolean): Promise<void> {
  const parseSpy = vi.spyOn(JSON, "parse");
  let readPointerCalls = 0;
  const goalView = baseView({
    async getGoal() {
      return ownedGoal({ evidence: [EVENT_PTR, ARTIFACT_PTR] });
    },
    async readPointer(_goalId, pointer) {
      readPointerCalls += 1;
      if (pointer === EVENT_PTR) {
        return oversizeEventContent(multiline);
      }
      return {
        source: "ci_log",
        lines: [`${MARKER}-second-pointer`],
        tenant_id: "default",
        goal_id: GOAL_A,
        artifact_id: SHA_A,
        sha256: SHA_A,
      } as PointerContent;
    },
  });
  const builder = new ContextBuilder({
    goalView,
    secrets: { get: () => undefined, allValues: () => [] },
    prompts: makePrompts(),
    logger: makeLogger(),
  });
  let caught: unknown = null;
  try {
    const built = await builder.build(buildArgs, new AbortController().signal);
    caught = built.user;
  } catch (err) {
    caught = err;
  }
  expect(caught, "oversize evidence event must fail closed before the initial context").toBeInstanceOf(
    StoreUnavailableError,
  );
  expect(oversizeParseCalls(parseSpy), "0 JSON.parse calls on the oversize event body").toBe(0);
  expect(readPointerCalls, "0 subsequent evidence reads after the oversize rejection").toBe(1);
  expect(String(caught).includes(MARKER), "0 oversize bytes in the error").toBe(false);
}

describe("R53-03: ContextBuilder rejects > 2 MiB events before joining or parsing", () => {
  it("single-line 3 MiB event rejects with StoreUnavailableError and 0 subsequent reads", async () => {
    await runOversizeContextBuild(false);
  });

  it("multi-line > 2 MiB event rejects with StoreUnavailableError and 0 subsequent reads", async () => {
    await runOversizeContextBuild(true);
  });
});