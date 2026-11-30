import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  ContextBuilder,
  StoreUnavailableError,
  createStoreGoalView,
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
const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const ARTIFACT_PTR = `artifact:${SHA_A}`;
const CANARY = "ARTIFACT_FINGERPRINT_CANARY_R53";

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
    hostKey: "r53-01-fingerprint.local",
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
  goalView: GoalView;
}): Promise<{ res: TurnResult; events: TurnEvent[]; counts: string[]; completions: string[] }> {
  vi.stubEnv("NODE_ENV", "test");
  const events: TurnEvent[] = [];
  const sink = { counts: [] as string[], completions: [] as string[] };
  const rt = AgentRuntimeFactory.create("pi", {
    provider: capturingProvider(sink, { pointer: ARTIFACT_PTR }),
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

function assertClosedArtifact(input: {
  label: string;
  res: TurnResult;
  events: TurnEvent[];
  counts: string[];
  completions: string[];
}): void {
  const eventSummary = input.events.map((e) => `${e.kind}:${e.tool}:ok=${String(e.ok)}`).join("|");
  const toolReturned = input.events.filter(
    (e) => e.kind === "tool_returned" && e.tool === "read_evidence",
  );
  expect(
    toolReturned.length,
    `${input.label} kind=${input.res.kind} detail=${detailOf(input.res)} events=${eventSummary}`,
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

function artifact(overrides: Record<string, unknown>): PointerContent {
  return {
    source: "ci_log",
    lines: [CANARY],
    tenant_id: "default",
    goal_id: GOAL_A,
    ...overrides,
  } as PointerContent;
}

describe("R53-01: read_evidence requires a verifiable artifact fingerprint, not just tenant/goal", () => {
  it("matching tenant/goal with missing artifact_id and sha256 is not_found with 0 unverified bytes", async () => {
    const out = await runToolTurn({
      suffix: "5301",
      goalView: baseView({
        async readPointer() {
          return artifact({});
        },
      }),
    });
    assertClosedArtifact({ ...out, label: "missing fingerprint" });
  });

  it("matching tenant/goal with a wrong artifact_id is not_found with 0 unverified bytes", async () => {
    const out = await runToolTurn({
      suffix: "5302",
      goalView: baseView({
        async readPointer() {
          return artifact({ artifact_id: SHA_B });
        },
      }),
    });
    assertClosedArtifact({ ...out, label: "wrong artifact_id" });
  });

  it("matching tenant/goal with a wrong sha256 and no artifact_id is not_found with 0 unverified bytes", async () => {
    const out = await runToolTurn({
      suffix: "5303",
      goalView: baseView({
        async readPointer() {
          return artifact({ sha256: SHA_B });
        },
      }),
    });
    assertClosedArtifact({ ...out, label: "wrong sha256" });
  });

  it("matching tenant/goal with the correct artifact_id and sha256 still delivers the owned bytes", async () => {
    const out = await runToolTurn({
      suffix: "5304",
      goalView: baseView({
        async readPointer() {
          return artifact({ artifact_id: SHA_A, sha256: SHA_A });
        },
      }),
    });
    const returned = out.events.filter(
      (e) => e.kind === "tool_returned" && e.tool === "read_evidence",
    );
    expect(returned.length, `kind=${out.res.kind} detail=${detailOf(out.res)}`).toBeGreaterThanOrEqual(1);
    expect(returned.some((ev) => ev.ok && ev.preview.includes(CANARY))).toBe(true);
    expect(out.counts.length).toBe(1);
    expect(out.completions.length).toBe(1);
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

async function expectContextRejected(content: PointerContent): Promise<void> {
  const goalView = baseView({
    async getGoal() {
      return ownedGoal({ evidence: [ARTIFACT_PTR] });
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
  expect(caught, "unverified artifact must fail closed in the initial context").toBeInstanceOf(
    StoreUnavailableError,
  );
  assertNoCanary("context error", String(caught));
}

describe("R53-01: ContextBuilder requires a verifiable artifact fingerprint", () => {
  it("rejects matching tenant/goal when artifact_id and sha256 are both missing", async () => {
    await expectContextRejected(artifact({}));
  });

  it("rejects matching tenant/goal when artifact_id points at different bytes", async () => {
    await expectContextRejected(artifact({ artifact_id: SHA_B }));
  });

  it("rejects matching tenant/goal when only sha256 is present and wrong", async () => {
    await expectContextRejected(artifact({ sha256: SHA_B }));
  });
});

describe("R53-01: createStoreGoalView attaches verifiable artifact identity", () => {
  it("artifact pointer results carry both artifact_id and sha256 equal to the pointer sha", async () => {
    // R54-02: the store binds sha256 to the verified raw bytes, so the positive fixture's
    // pointer sha is the ACTUAL digest of its payload bytes.
    const payload = Buffer.from("owned artifact bytes", "utf8");
    const actualSha = createHash("sha256").update(payload).digest("hex");
    const pointer = `artifact:${actualSha}`;
    const received: EventEnvelope = {
      event_id: "e_01ARZ3NDEKTSV4RRFFQ69G5FE1",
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
        evidence: [pointer],
        budget: { max_tokens: 50000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 600 },
      },
    };
    const events: EventStorePort = {
      async listByGoal() {
        return [received];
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
    expect((content as PointerContent & { sha256?: string }).artifact_id).toBe(actualSha);
    expect((content as PointerContent & { sha256?: string }).sha256).toBe(actualSha);
  });
});