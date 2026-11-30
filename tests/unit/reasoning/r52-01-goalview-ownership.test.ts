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
  type TaskResult,
  type TaskSummary,
  type TurnEvent,
  type TurnRequest,
  type TurnResult,
} from "../../../src/reasoning/index.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const FOREIGN_GOAL = "g_01ARZ3NDEKTSV4RRFFQ69G5FB0";
const TASK_A = "t_01ARZ3NDEKTSV4RRFFQ69G5FA1";
const TASK_B = "t_01ARZ3NDEKTSV4RRFFQ69G5FB2";
const EV_A = "e_01ARZ3NDEKTSV4RRFFQ69G5FE1";
const EV_B = "e_01ARZ3NDEKTSV4RRFFQ69G5FE9";
const SHA_A = "a".repeat(64);
const ARTIFACT_PTR = `artifact:${SHA_A}`;
const EVENT_PTR = `event:${EV_A}`;
const FOREIGN_TENANT = "tenant_FOREIGN_CANARY_X9";
const ACME_TENANT = "tenant_ACME_NON_DEFAULT";
const CANARY = "OWNERSHIP_FOREIGN_CANARY_MARKER_R52";
const OWNED_OBJECTIVE = "owned-acme-objective";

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

function budget(): GoalSnapshot["budget"] {
  return { max_tokens: 100000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 600 };
}

function spent(): GoalSnapshot["spent"] {
  return { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 };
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
    budget: budget(),
    spent: spent(),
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

function assertNoCanary(label: string, text: string): void {
  expect(text.includes(CANARY), `${label} must not contain the foreign canary`).toBe(false);
  expect(text.includes(FOREIGN_TENANT), `${label} must not contain the foreign tenant`).toBe(false);
  expect(text.includes(FOREIGN_GOAL), `${label} must not contain the foreign goal`).toBe(false);
}

function capturingProvider(
  sink: { counts: string[]; completions: string[] },
  tool: string,
  args: Record<string, unknown>,
): LLMProvider {
  let streams = 0;
  return {
    providerId: "anthropic",
    hostKey: "r52-01-ownership.local",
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
          tool_calls: [{ id: "t1", name: tool, raw_arguments: args }],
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

async function runToolTurn(input: {
  suffix: string;
  tool: string;
  args: Record<string, unknown>;
  goalView: GoalView;
  tenant_id?: string;
}): Promise<{
  res: TurnResult;
  events: TurnEvent[];
  counts: string[];
  completions: string[];
}> {
  vi.stubEnv("NODE_ENV", "test");
  const events: TurnEvent[] = [];
  const sink = { counts: [] as string[], completions: [] as string[] };
  const rt = AgentRuntimeFactory.create("pi", {
    provider: capturingProvider(sink, input.tool, input.args),
    goalView: input.goalView,
    breakers: new BreakerRegistry(),
    secrets: { get: () => undefined, allValues: () => [] } satisfies SecretProvider,
    logger: makeLogger(),
    max_steps: 2,
    ...(input.tenant_id !== undefined ? { tenant_id: input.tenant_id } : {}),
  });
  await rt.start();
  try {
    const res = await rt.runtime.runTurn({
      ...makeTurnReq(input.suffix),
      signal: new AbortController().signal,
      onEvent: async (ev) => {
        events.push(ev);
      },
    });
    return { res, events, counts: sink.counts, completions: sink.completions };
  } finally {
    await rt.dispose();
  }
}

function assertClosedTool(input: {
  label: string;
  res: TurnResult;
  events: TurnEvent[];
  counts: string[];
  completions: string[];
  tool: string;
  preview: "not_found" | "store_unavailable";
}): void {
  const eventSummary = input.events.map((e) => `${e.kind}:${e.tool}:ok=${String(e.ok)}`).join("|");
  const toolReturned = input.events.filter((e) => e.kind === "tool_returned" && e.tool === input.tool);
  expect(
    toolReturned.length,
    `${input.label} kind=${input.res.kind} detail=${detailOf(input.res)} events=${eventSummary}`,
  ).toBeGreaterThanOrEqual(1);
  for (const ev of input.events) {
    assertNoCanary(`${input.label} event ${ev.kind}/${ev.tool}`, `${ev.tool}\n${ev.preview}`);
  }
  for (const ev of toolReturned) {
    expect(ev.ok, `${input.label} must fail closed`).toBe(false);
    expect(ev.preview, `${input.label} preview`).toBe(input.preview);
  }
  expect(input.counts.length, `${input.label} step-2 count calls`).toBe(1);
  expect(input.completions.length, `${input.label} step-2 completion calls`).toBe(1);
  for (const body of input.counts) {
    assertNoCanary(`${input.label} step-2 count`, body);
    expect(body.includes(input.preview), `${input.label} count carries ${input.preview}`).toBe(true);
  }
  for (const body of input.completions) {
    assertNoCanary(`${input.label} step-2 completion`, body);
    expect(body.includes(input.preview), `${input.label} completion carries ${input.preview}`).toBe(true);
  }
  assertNoCanary(`${input.label} turn result`, JSON.stringify(input.res));
}

function taskResult(overrides: Record<string, unknown>): TaskResult {
  return {
    task_id: TASK_A,
    role: "worker",
    step_id: null,
    state: "succeeded",
    failure: null,
    summary: CANARY,
    ...overrides,
  } as TaskResult;
}

function eventLines(overrides: Record<string, unknown>): string[] {
  return [
    JSON.stringify({
      event_id: EV_A,
      tenant_id: "default",
      goal_id: GOAL_A,
      payload: { note: CANARY },
      ...overrides,
    }),
  ];
}

function artifact(overrides: Record<string, unknown>): PointerContent {
  return {
    source: "ci_log",
    lines: [CANARY],
    tenant_id: "default",
    goal_id: GOAL_A,
    ...overrides,
  } as PointerContent;
}

describe("R52-01: GoalView ownership on every consumer, before sanitize or replay", () => {
  it("get_goal tenant mismatch is store_unavailable with one safe step-2 count and one safe completion", async () => {
    const out = await runToolTurn({
      suffix: "5201",
      tool: "get_goal",
      args: {},
      goalView: baseView({
        async getGoal() {
          return ownedGoal({ tenant_id: FOREIGN_TENANT, objective: CANARY });
        },
      }),
    });
    assertClosedTool({ ...out, label: "get_goal tenant", tool: "get_goal", preview: "store_unavailable" });
  });

  it("get_goal goal mismatch is store_unavailable with one safe step-2 count and one safe completion", async () => {
    const out = await runToolTurn({
      suffix: "5202",
      tool: "get_goal",
      args: {},
      goalView: baseView({
        async getGoal() {
          return ownedGoal({ goal_id: FOREIGN_GOAL, objective: CANARY });
        },
      }),
    });
    assertClosedTool({ ...out, label: "get_goal goal", tool: "get_goal", preview: "store_unavailable" });
  });

  it("get_goal missing tenant_id is store_unavailable with one safe step-2 count and one safe completion", async () => {
    const out = await runToolTurn({
      suffix: "5203",
      tool: "get_goal",
      args: {},
      goalView: baseView({
        async getGoal() {
          const goal = ownedGoal({ objective: CANARY });
          delete (goal as { tenant_id?: string }).tenant_id;
          return goal;
        },
      }),
    });
    assertClosedTool({ ...out, label: "get_goal missing", tool: "get_goal", preview: "store_unavailable" });
  });

  it("get_task_result tenant mismatch is not_found and never replays the foreign summary", async () => {
    const out = await runToolTurn({
      suffix: "5204",
      tool: "get_task_result",
      args: { task_id: TASK_A },
      goalView: baseView({
        async getTaskResult() {
          return taskResult({ tenant_id: FOREIGN_TENANT, goal_id: GOAL_A });
        },
      }),
    });
    assertClosedTool({ ...out, label: "task tenant", tool: "get_task_result", preview: "not_found" });
  });

  it("get_task_result goal mismatch is not_found and never replays the foreign summary", async () => {
    const out = await runToolTurn({
      suffix: "5205",
      tool: "get_task_result",
      args: { task_id: TASK_A },
      goalView: baseView({
        async getTaskResult() {
          return taskResult({ tenant_id: "default", goal_id: FOREIGN_GOAL });
        },
      }),
    });
    assertClosedTool({ ...out, label: "task goal", tool: "get_task_result", preview: "not_found" });
  });

  it("get_task_result task_id mismatch is not_found and does not adopt the returned id", async () => {
    const out = await runToolTurn({
      suffix: "5206",
      tool: "get_task_result",
      args: { task_id: TASK_A },
      goalView: baseView({
        async getTaskResult() {
          return taskResult({ task_id: TASK_B, tenant_id: "default", goal_id: GOAL_A });
        },
      }),
    });
    assertClosedTool({ ...out, label: "task id", tool: "get_task_result", preview: "not_found" });
    for (const body of [...out.counts, ...out.completions]) {
      expect(body.includes(TASK_B), "returned foreign task_id must not be replayed").toBe(false);
    }
  });

  it("get_task_result missing ownership fields is not_found", async () => {
    const out = await runToolTurn({
      suffix: "5207",
      tool: "get_task_result",
      args: { task_id: TASK_A },
      goalView: baseView({
        async getTaskResult() {
          return taskResult({});
        },
      }),
    });
    assertClosedTool({ ...out, label: "task missing", tool: "get_task_result", preview: "not_found" });
  });

  it("list_tasks drops a foreign row so the canary never reaches preview or step-2", async () => {
    const out = await runToolTurn({
      suffix: "5208",
      tool: "list_tasks",
      args: {},
      goalView: baseView({
        async listTasks() {
          return [
            {
              task_id: TASK_B,
              role: "worker",
              step_id: null,
              state: "failed",
              failure: CANARY,
              tenant_id: FOREIGN_TENANT,
              goal_id: FOREIGN_GOAL,
            } as TaskSummary,
          ];
        },
      }),
    });
    const returned = out.events.filter((e) => e.kind === "tool_returned" && e.tool === "list_tasks");
    expect(returned.length).toBeGreaterThanOrEqual(1);
    for (const ev of out.events) assertNoCanary("list_tasks event", `${ev.tool}\n${ev.preview}`);
    for (const body of [...out.counts, ...out.completions]) {
      assertNoCanary("list_tasks step-2", body);
      expect(body.includes(TASK_B), "foreign task_id must not be listed").toBe(false);
    }
    expect(out.counts.length).toBe(1);
    expect(out.completions.length).toBe(1);
  });

  it("read_evidence event tenant mismatch is not_found before the body is sanitized", async () => {
    const out = await runToolTurn({
      suffix: "5209",
      tool: "read_evidence",
      args: { pointer: EVENT_PTR },
      goalView: baseView({
        async readPointer() {
          return {
            source: "event",
            lines: eventLines({ tenant_id: FOREIGN_TENANT }),
            tenant_id: "default",
            goal_id: GOAL_A,
            event_id: EV_A,
          } as PointerContent;
        },
      }),
    });
    assertClosedTool({ ...out, label: "event tenant", tool: "read_evidence", preview: "not_found" });
  });

  it("read_evidence event goal mismatch is not_found before the body is sanitized", async () => {
    const out = await runToolTurn({
      suffix: "520A",
      tool: "read_evidence",
      args: { pointer: EVENT_PTR },
      goalView: baseView({
        async readPointer() {
          return {
            source: "event",
            lines: eventLines({ goal_id: FOREIGN_GOAL }),
          } as PointerContent;
        },
      }),
    });
    assertClosedTool({ ...out, label: "event goal", tool: "read_evidence", preview: "not_found" });
  });

  it("read_evidence event_id mismatch is not_found before the body is sanitized", async () => {
    const out = await runToolTurn({
      suffix: "520B",
      tool: "read_evidence",
      args: { pointer: EVENT_PTR },
      goalView: baseView({
        async readPointer() {
          return {
            source: "event",
            lines: eventLines({ event_id: EV_B }),
          } as PointerContent;
        },
      }),
    });
    assertClosedTool({ ...out, label: "event id", tool: "read_evidence", preview: "not_found" });
  });

  it("read_evidence event missing identity fields is not_found", async () => {
    const out = await runToolTurn({
      suffix: "520C",
      tool: "read_evidence",
      args: { pointer: EVENT_PTR },
      goalView: baseView({
        async readPointer() {
          return {
            source: "event",
            lines: [JSON.stringify({ payload: { note: CANARY } })],
          } as PointerContent;
        },
      }),
    });
    assertClosedTool({ ...out, label: "event missing", tool: "read_evidence", preview: "not_found" });
  });

  it("read_evidence artifact tenant mismatch is not_found", async () => {
    const out = await runToolTurn({
      suffix: "520D",
      tool: "read_evidence",
      args: { pointer: ARTIFACT_PTR },
      goalView: baseView({
        async readPointer() {
          return artifact({ tenant_id: FOREIGN_TENANT });
        },
      }),
    });
    assertClosedTool({ ...out, label: "artifact tenant", tool: "read_evidence", preview: "not_found" });
  });

  it("read_evidence artifact goal mismatch is not_found", async () => {
    const out = await runToolTurn({
      suffix: "520E",
      tool: "read_evidence",
      args: { pointer: ARTIFACT_PTR },
      goalView: baseView({
        async readPointer() {
          return artifact({ goal_id: FOREIGN_GOAL });
        },
      }),
    });
    assertClosedTool({ ...out, label: "artifact goal", tool: "read_evidence", preview: "not_found" });
  });

  it("read_evidence artifact missing ownership fields is not_found", async () => {
    const out = await runToolTurn({
      suffix: "520F",
      tool: "read_evidence",
      args: { pointer: ARTIFACT_PTR },
      goalView: baseView({
        async readPointer() {
          return { source: "ci_log", lines: [CANARY] } as PointerContent;
        },
      }),
    });
    assertClosedTool({ ...out, label: "artifact missing", tool: "read_evidence", preview: "not_found" });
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

function contextBuilder(goalView: GoalView): ContextBuilder {
  return new ContextBuilder({
    goalView,
    secrets: { get: () => undefined, allValues: () => [] },
    prompts: makePrompts(),
    logger: makeLogger(),
  });
}

const buildArgs = {
  tenant_id: "default",
  goal_id: GOAL_A,
  phase: "dispatch" as const,
  attempt: 1,
  awaiting_seq: 1,
  allowed_tools: ["stop"] as const,
};

async function expectContextRejected(goalView: GoalView): Promise<void> {
  const signal = new AbortController().signal;
  let caught: unknown = null;
  try {
    const built = await contextBuilder(goalView).build(buildArgs, signal);
    caught = built.user;
  } catch (err) {
    caught = err;
  }
  expect(caught, "foreign initial context must fail closed").toBeInstanceOf(StoreUnavailableError);
  assertNoCanary("context error", String(caught));
}

describe("R52-01 ContextBuilder initial tasks and evidence", () => {
  it("rejects a task whose tenant_id does not match before formatting state", async () => {
    await expectContextRejected(
      baseView({
        async listTasks() {
          return [
            {
              task_id: TASK_A,
              role: "worker",
              step_id: null,
              state: "failed",
              failure: CANARY,
              tenant_id: FOREIGN_TENANT,
              goal_id: GOAL_A,
            } as TaskSummary,
          ];
        },
      }),
    );
  });

  it("rejects a task missing ownership fields before formatting state", async () => {
    await expectContextRejected(
      baseView({
        async listTasks() {
          return [
            {
              task_id: TASK_A,
              role: "worker",
              step_id: null,
              state: "failed",
              failure: CANARY,
            } as TaskSummary,
          ];
        },
      }),
    );
  });

  it("rejects an evidence event whose JSON tenant does not match before wrapping lines", async () => {
    await expectContextRejected(
      baseView({
        async getGoal() {
          return ownedGoal({ evidence: [EVENT_PTR] });
        },
        async readPointer() {
          return {
            source: "event",
            lines: eventLines({ tenant_id: FOREIGN_TENANT }),
          } as PointerContent;
        },
      }),
    );
  });

  it("rejects an evidence event whose event_id does not match the pointer", async () => {
    await expectContextRejected(
      baseView({
        async getGoal() {
          return ownedGoal({ evidence: [EVENT_PTR] });
        },
        async readPointer() {
          return { source: "event", lines: eventLines({ event_id: EV_B }) } as PointerContent;
        },
      }),
    );
  });

  it("rejects an evidence event missing identity fields", async () => {
    await expectContextRejected(
      baseView({
        async getGoal() {
          return ownedGoal({ evidence: [EVENT_PTR] });
        },
        async readPointer() {
          return {
            source: "event",
            lines: [JSON.stringify({ payload: { note: CANARY } })],
          } as PointerContent;
        },
      }),
    );
  });

  it("rejects an artifact pointer whose tenant_id does not match", async () => {
    await expectContextRejected(
      baseView({
        async getGoal() {
          return ownedGoal({ evidence: [ARTIFACT_PTR] });
        },
        async readPointer() {
          return artifact({ tenant_id: FOREIGN_TENANT });
        },
      }),
    );
  });

  it("rejects an artifact pointer missing ownership fields", async () => {
    await expectContextRejected(
      baseView({
        async getGoal() {
          return ownedGoal({ evidence: [ARTIFACT_PTR] });
        },
        async readPointer() {
          return { source: "ci_log", lines: [CANARY] } as PointerContent;
        },
      }),
    );
  });
});

function scriptedGoalView(goal: GoalSnapshot): GoalView {
  return baseView({
    async getGoal() {
      return goal;
    },
  });
}

function dispatchScript(): Record<string, unknown> {
  return {
    script_version: 1,
    phases: {
      dispatch: [
        {
          steps: [
            { tool_calls: [{ name: "get_goal", arguments: {} }] },
            { tool_calls: [{ name: "stop", arguments: { reason_code: "bad_input", summary: "ok" } }] },
          ],
        },
      ],
    },
  };
}

function makeTurnIndex() {
  return {
    async targetOf() {
      return { origin: "fixture" as const, fixture: "fix-math", scenario: "s1" };
    },
    async countTurnsStartedBefore() {
      return 0;
    },
  };
}

describe("R52-01 Scripted forwards explicit tenant_id into the inner Pi runtime", () => {
  it("non-default tenant rejects a default-tenant goal and keeps the canary out of events", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const base = AgentRuntimeFactory.exampleConfig("scripted") as Record<string, unknown>;
    delete base["script_path"];
    const events: TurnEvent[] = [];
    const rt = AgentRuntimeFactory.create("scripted", {
      ...base,
      script: dispatchScript(),
      tenant_id: ACME_TENANT,
      turnIndex: makeTurnIndex(),
      goalView: scriptedGoalView(ownedGoal({ tenant_id: "default", objective: CANARY })),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] } satisfies SecretProvider,
      logger: makeLogger(),
      max_steps: 2,
    });
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("5210"),
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          events.push(ev);
        },
      });
      const returned = events.filter((e) => e.kind === "tool_returned" && e.tool === "get_goal");
      expect(returned.length, `kind=${res.kind} detail=${detailOf(res)}`).toBeGreaterThanOrEqual(1);
      for (const ev of returned) {
        expect(ev.ok).toBe(false);
        expect(ev.preview).toBe("store_unavailable");
      }
      for (const ev of events) assertNoCanary("scripted event", `${ev.tool}\n${ev.preview}`);
      assertNoCanary("scripted result", JSON.stringify(res));
    } finally {
      await rt.dispose();
    }
  });

  it("non-default tenant accepts a matching goal and surfaces the owned objective", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const base = AgentRuntimeFactory.exampleConfig("scripted") as Record<string, unknown>;
    delete base["script_path"];
    const events: TurnEvent[] = [];
    const rt = AgentRuntimeFactory.create("scripted", {
      ...base,
      script: dispatchScript(),
      tenant_id: ACME_TENANT,
      turnIndex: makeTurnIndex(),
      goalView: scriptedGoalView(ownedGoal({ tenant_id: ACME_TENANT, objective: OWNED_OBJECTIVE })),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] } satisfies SecretProvider,
      logger: makeLogger(),
      max_steps: 2,
    });
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("5211"),
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          events.push(ev);
        },
      });
      const returned = events.filter((e) => e.kind === "tool_returned" && e.tool === "get_goal");
      expect(returned.length, `kind=${res.kind} detail=${detailOf(res)}`).toBeGreaterThanOrEqual(1);
      expect(returned.some((ev) => ev.ok && ev.preview.includes(OWNED_OBJECTIVE))).toBe(true);
    } finally {
      await rt.dispose();
    }
  });
});
