import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  ArtifactCorruptError,
  BreakerRegistry,
  ContextBuilder,
  StoreUnavailableError,
  createStoreGoalView,
  executeReadOnlyTool,
  type BuiltContext,
  type EventEnvelope,
  type EventStorePort,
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
const EV_B = "e_01ARZ3NDEKTSV4RRFFQ69G5FE2";
const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const ARTIFACT_PTR = `artifact:${SHA_A}`;
const EVENT_PTR = `event:${EV_A}`;
const CANARY = "POINTER_BOUND_OWNERSHIP_CANARY_R54";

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

function capturingProvider(
  sink: { counts: string[]; completions: string[] },
  args: Record<string, unknown>,
): LLMProvider {
  let streams = 0;
  return {
    providerId: "anthropic",
    hostKey: "r54-02-pointer.local",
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
          tool_calls: [{ id: "t1", name: "read_evidence", raw_arguments: args }],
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

async function runToolTurn(input: {
  suffix: string;
  pointer: string;
  goalView: GoalView;
}): Promise<{ res: TurnResult; events: TurnEvent[]; counts: string[]; completions: string[] }> {
  vi.stubEnv("NODE_ENV", "test");
  const events: TurnEvent[] = [];
  const sink = { counts: [] as string[], completions: [] as string[] };
  const rt = AgentRuntimeFactory.create("pi", {
    provider: capturingProvider(sink, { pointer: input.pointer }),
    goalView: input.goalView,
    breakers: new BreakerRegistry(),
    secrets: { get: () => undefined, allValues: () => [] } satisfies SecretProvider,
    logger: makeLogger(),
    max_steps: 2,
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

function assertNoCanary(label: string, text: string): void {
  expect(text.includes(CANARY), `${label} must not contain the unverified canary`).toBe(false);
}

function assertClosedTool(input: {
  label: string;
  res: TurnResult;
  events: TurnEvent[];
  counts: string[];
  completions: string[];
}): void {
  const toolReturned = input.events.filter(
    (e) => e.kind === "tool_returned" && e.tool === "read_evidence",
  );
  expect(
    toolReturned.length,
    `${input.label} kind=${input.res.kind} detail=${detailOf(input.res)}`,
  ).toBeGreaterThanOrEqual(1);
  for (const ev of input.events) {
    assertNoCanary(`${input.label} event ${ev.kind}/${ev.tool}`, `${ev.tool}\n${ev.preview}`);
  }
  for (const ev of toolReturned) {
    expect(ev.ok, `${input.label} must fail closed`).toBe(false);
    expect(ev.preview, `${input.label} preview`).toBe("not_found");
  }
  expect(input.counts.length, `${input.label} step-2 count calls`).toBe(1);
  expect(input.completions.length, `${input.label} step-2 completion calls`).toBe(1);
  for (const body of input.counts) {
    assertNoCanary(`${input.label} step-2 count`, body);
    expect(body.includes("not_found"), `${input.label} count carries not_found`).toBe(true);
  }
  for (const body of input.completions) {
    assertNoCanary(`${input.label} step-2 completion`, body);
    expect(body.includes("not_found"), `${input.label} completion carries not_found`).toBe(true);
  }
  assertNoCanary(`${input.label} turn result`, JSON.stringify(input.res));
}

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

async function expectContextRejected(pointer: string, content: PointerContent): Promise<void> {
  const goalView = baseView({
    async getGoal() {
      return ownedGoal({ evidence: [pointer] });
    },
    async readPointer() {
      return content;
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
  expect(caught, "contradictory evidence must fail closed in the initial context").toBeInstanceOf(
    StoreUnavailableError,
  );
  assertNoCanary("context error", String(caught));
}

function eventBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    event_id: EV_A,
    tenant_id: "default",
    goal_id: GOAL_A,
    payload: { note: CANARY },
    ...overrides,
  });
}

/** An `artifact:` request whose port result masquerades as a fully owned same-tenant event. */
function misclassifiedEventResult(): PointerContent {
  return {
    source: "event",
    lines: [eventBody()],
    tenant_id: "default",
    goal_id: GOAL_A,
    event_id: EV_A,
    artifact_id: SHA_A,
    sha256: SHA_A,
  } as PointerContent;
}

describe("R54-02: the requested pointer selects the validation branch, never the returned source", () => {
  it("artifact: pointer returning source=event with a valid same-tenant event_id is rejected by ContextBuilder", async () => {
    await expectContextRejected(ARTIFACT_PTR, misclassifiedEventResult());
  });

  it("artifact: pointer returning source=event with a valid same-tenant event_id is not_found in read_evidence", async () => {
    const out = await runToolTurn({
      suffix: "5421",
      pointer: ARTIFACT_PTR,
      goalView: baseView({
        async readPointer() {
          return misclassifiedEventResult();
        },
      }),
    });
    assertClosedTool({ ...out, label: "misclassified event" });
  });

  it("event: pointer returning source=ci_log with an otherwise owned body is rejected by ContextBuilder", async () => {
    await expectContextRejected(EVENT_PTR, {
      source: "ci_log",
      lines: [eventBody()],
      tenant_id: "default",
      goal_id: GOAL_A,
      event_id: EV_A,
    } as PointerContent);
  });

  it("event: pointer carrying artifact_id/sha256 cross-kind identity is rejected by ContextBuilder", async () => {
    await expectContextRejected(EVENT_PTR, {
      source: "event",
      lines: [eventBody()],
      tenant_id: "default",
      goal_id: GOAL_A,
      event_id: EV_A,
      artifact_id: SHA_A,
      sha256: SHA_A,
    } as PointerContent);
  });

  it("a matching artifact_id never masks a contradictory sha256 (ContextBuilder)", async () => {
    await expectContextRejected(ARTIFACT_PTR, {
      source: "ci_log",
      lines: [CANARY],
      tenant_id: "default",
      goal_id: GOAL_A,
      artifact_id: SHA_A,
      sha256: SHA_B,
    } as PointerContent);
  });

  it("a matching artifact_id never masks a contradictory sha256 (read_evidence)", async () => {
    const out = await runToolTurn({
      suffix: "5422",
      pointer: ARTIFACT_PTR,
      goalView: baseView({
        async readPointer() {
          return {
            source: "ci_log",
            lines: [CANARY],
            tenant_id: "default",
            goal_id: GOAL_A,
            artifact_id: SHA_A,
            sha256: SHA_B,
          } as PointerContent;
        },
      }),
    });
    assertClosedTool({ ...out, label: "contradictory sha256" });
  });

  it("a matching event_id never masks a contradictory side-channel id (read_evidence)", async () => {
    const out = await runToolTurn({
      suffix: "5423",
      pointer: EVENT_PTR,
      goalView: baseView({
        async readPointer() {
          return {
            source: "event",
            lines: [eventBody()],
            tenant_id: "default",
            goal_id: GOAL_A,
            event_id: EV_A,
            id: EV_B,
          } as PointerContent;
        },
      }),
    });
    assertClosedTool({ ...out, label: "contradictory side-channel id" });
  });

  it("a matching event_id never masks a contradictory side-channel id (ContextBuilder)", async () => {
    await expectContextRejected(EVENT_PTR, {
      source: "event",
      lines: [eventBody()],
      tenant_id: "default",
      goal_id: GOAL_A,
      event_id: EV_A,
      id: EV_B,
    } as PointerContent);
  });
});

describe("R54-02: well-formed pointer results still read (no over-rejection)", () => {
  it("event: pointer with source=event and matching identity builds into the context", async () => {
    const goalView = baseView({
      async getGoal() {
        return ownedGoal({ evidence: [EVENT_PTR] });
      },
      async readPointer() {
        return {
          source: "event",
          lines: [eventBody()],
          tenant_id: "default",
          goal_id: GOAL_A,
          event_id: EV_A,
        } as PointerContent;
      },
    });
    const builder = new ContextBuilder({
      goalView,
      secrets: { get: () => undefined, allValues: () => [] },
      prompts: makePrompts(),
      logger: makeLogger(),
    });
    const built = await builder.build(buildArgs, new AbortController().signal);
    expect(built.user.includes(CANARY), "owned event body reaches the context").toBe(true);
  });

  it("artifact: pointer with matching artifact_id and sha256 still delivers the owned bytes", async () => {
    const out = await runToolTurn({
      suffix: "5424",
      pointer: ARTIFACT_PTR,
      goalView: baseView({
        async readPointer() {
          return {
            source: "ci_log",
            lines: [CANARY],
            tenant_id: "default",
            goal_id: GOAL_A,
            artifact_id: SHA_A,
            sha256: SHA_A,
          } as PointerContent;
        },
      }),
    });
    const returned = out.events.filter(
      (e) => e.kind === "tool_returned" && e.tool === "read_evidence",
    );
    expect(returned.length, `kind=${out.res.kind} detail=${detailOf(out.res)}`).toBeGreaterThanOrEqual(1);
    expect(returned.some((ev) => ev.ok && ev.preview.includes(CANARY))).toBe(true);
  });
});

function receivedEvent(evidence: string[]): EventEnvelope {
  return {
    event_id: "e_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    tenant_id: "default",
    goal_id: GOAL_A,
    goal_seq: 1,
    ts: "2026-11-30T00:00:00.000Z",
    type: "goal.received",
    v: 1,
    actor: "trigger",
    payload: {
      objective: "o",
      target: { origin: "fixture", fixture: "fix-math", scenario: "s1", allowed_scope: ["src/**"] },
      evidence,
      budget: { max_tokens: 50000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 600 },
    },
  };
}

describe("R54-02: createStoreGoalView binds sha256 to the verified raw bytes", () => {
  it("corrupt blob bytes are rejected before any replay/context instead of stamped echoes", async () => {
    const events: EventStorePort = {
      async listByGoal() {
        return [receivedEvent([ARTIFACT_PTR])];
      },
    };
    const goalView = createStoreGoalView({
      events,
      artifacts: {
        async getArtifact() {
          return Buffer.from("corrupt bytes that do not hash to the pointer", "utf8");
        },
      },
      tenant_id: "default",
    });
    let caught: unknown = null;
    try {
      const content = await goalView.readPointer(
        GOAL_A,
        ARTIFACT_PTR,
        new AbortController().signal,
      );
      caught = content;
    } catch (err) {
      caught = err;
    }
    expect(caught, "corrupt artifact bytes must fail closed as artifact_corrupt, not store_unavailable").toBeInstanceOf(
      ArtifactCorruptError,
    );
    assertNoCanary("corrupt artifact error", String(caught));
  });

  it("matching raw bytes still read and carry the digest of those bytes", async () => {
    const payload = Buffer.from("owned artifact bytes for R54", "utf8");
    const actualSha = createHash("sha256").update(payload).digest("hex");
    const pointer = `artifact:${actualSha}`;
    const events: EventStorePort = {
      async listByGoal() {
        return [receivedEvent([pointer])];
      },
    };
    const goalView = createStoreGoalView({
      events,
      artifacts: {
        async getArtifact() {
          return payload;
        },
      },
      tenant_id: "default",
    });
    const content = await goalView.readPointer(GOAL_A, pointer, new AbortController().signal);
    expect(content).not.toBeNull();
    expect(content?.artifact_id).toBe(actualSha);
    expect(content?.sha256).toBe(actualSha);
    expect(content?.lines).toEqual(["owned artifact bytes for R54"]);
  });

  it("read_evidence returns artifact_corrupt + warn with 0 corrupt bytes for a self-detected SHA mismatch", async () => {
    const corruptBytes = Buffer.from("CORRUPT_CANARY_R55 not the pointer digest", "utf8");
    const events: EventStorePort = {
      async listByGoal() {
        return [receivedEvent([ARTIFACT_PTR])];
      },
    };
    const goalView = createStoreGoalView({
      events,
      artifacts: {
        async getArtifact() {
          return corruptBytes;
        },
      },
      tenant_id: "default",
    });
    const warns: string[] = [];
    const logger = makeLogger();
    logger.warn = (_obj, msg) => {
      warns.push(String(msg));
    };
    const ctx = { goal_id: GOAL_A, goalView, known: [], logger };
    const res = await executeReadOnlyTool(
      "read_evidence",
      { pointer: ARTIFACT_PTR },
      ctx,
      new AbortController().signal,
    );
    expect(res.ok, "self-detected corrupt blob must fail closed").toBe(false);
    expect(res.content, "classified artifact_corrupt, not store_unavailable").toBe("artifact_corrupt");
    expect(res.content.includes("CORRUPT_CANARY_R55"), "0 corrupt bytes outbound").toBe(false);
    expect(warns.includes("artifact_corrupt"), "a warn is logged").toBe(true);
  });

  it("ContextBuilder warns and skips ONLY the corrupt block, still building valid sibling evidence", async () => {
    const validText = "VALID_SIBLING_R55 owned bytes";
    const validSha = createHash("sha256").update(Buffer.from(validText, "utf8")).digest("hex");
    const validPtr = `artifact:${validSha}`;
    const corruptBytes = Buffer.from("CORRUPT_CANARY_R55 sibling", "utf8");
    const events: EventStorePort = {
      async listByGoal() {
        return [receivedEvent([ARTIFACT_PTR, validPtr])];
      },
    };
    const goalView = createStoreGoalView({
      events,
      artifacts: {
        async getArtifact(_goalId, sha) {
          if (sha === validSha) return Buffer.from(validText, "utf8");
          return corruptBytes;
        },
      },
      tenant_id: "default",
    });
    const warns: string[] = [];
    const logger = makeLogger();
    logger.warn = (_obj, msg) => {
      warns.push(String(msg));
    };
    const builder = new ContextBuilder({
      goalView,
      secrets: { get: () => undefined, allValues: () => [] },
      prompts: makePrompts(),
      logger,
    });
    const built = await builder.build(buildArgs, new AbortController().signal);
    expect(built.user.includes("VALID_SIBLING_R55"), "valid sibling block is still built").toBe(true);
    expect(built.user.includes("CORRUPT_CANARY_R55"), "0 corrupt bytes in the context").toBe(false);
    expect(warns.includes("ci_log_corrupt"), "the corrupt block is warned and skipped").toBe(true);
  });
});
