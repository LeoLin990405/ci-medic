import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ContextBuilder,
  StoreUnavailableError,
  createStoreGoalView,
  executeReadOnlyTool,
  type EventEnvelope,
  type EventStorePort,
  type GoalSnapshot,
  type GoalView,
  type Logger,
  type PointerContent,
  type PromptStore,
} from "../../../src/reasoning/index.js";

const GOAL = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const EV_A = "e_01ARZ3NDEKTSV4RRFFQ69G5FE1";
const EV_B = "e_01ARZ3NDEKTSV4RRFFQ69G5FE2";
const CANARY = "R56_02_CONFLICT_CANARY";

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

function ownedGoal(evidence: string[] = []): GoalSnapshot {
  return {
    goal_id: GOAL,
    tenant_id: "default",
    fixture: "fix-math",
    scenario: "s1",
    origin: "fixture",
    state: "dispatch",
    objective: "owned-objective",
    allowed_scope: ["src/**"],
    evidence,
    budget: { max_tokens: 100000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 600 },
    spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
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
  goal_id: GOAL,
  phase: "dispatch" as const,
  attempt: 1,
  awaiting_seq: 1,
  allowed_tools: ["stop"] as const,
};

/** A same-tenant/same-goal event body whose canonical `id` and legacy `event_id` disagree. */
function conflictingBody(): string {
  return JSON.stringify({
    id: EV_A,
    event_id: EV_B,
    tenant_id: "default",
    goal_id: GOAL,
    goal_seq: 2,
    type: "worker.output",
    v: 1,
    actor: "worker:mock",
    payload: { note: CANARY },
  });
}

function conflictingResult(pointerEventId: string): PointerContent {
  return {
    source: "event",
    lines: [conflictingBody()],
    tenant_id: "default",
    goal_id: GOAL,
    event_id: pointerEventId,
  };
}

async function readEvidence(goalView: GoalView, pointer: string): Promise<{ ok: boolean; content: string }> {
  return executeReadOnlyTool(
    "read_evidence",
    { pointer },
    { goal_id: GOAL, goalView, known: [], logger: makeLogger() },
    new AbortController().signal,
  );
}

describe("R56-02: conflicting event identities fail closed in read_evidence (consumer boundary)", () => {
  it("a matching legacy event_id never masks a contradictory canonical id (pointer = event_id)", async () => {
    const goalView = baseView({
      async readPointer() {
        return conflictingResult(EV_B);
      },
    });
    const res = await readEvidence(goalView, `event:${EV_B}`);
    expect(res.ok, "conflicting id vs event_id must fail closed").toBe(false);
    expect(res.content).toBe("not_found");
    expect(res.content.includes(CANARY), "0 conflicting bytes outbound").toBe(false);
  });

  it("a matching canonical id never masks a contradictory legacy event_id (pointer = id)", async () => {
    const goalView = baseView({
      async readPointer() {
        return conflictingResult(EV_B);
      },
    });
    const res = await readEvidence(goalView, `event:${EV_A}`);
    expect(res.ok).toBe(false);
    expect(res.content.includes(CANARY)).toBe(false);
  });

  it("control: an unconflicted canonical-id body still reads", async () => {
    const goalView = baseView({
      async readPointer() {
        return {
          source: "event",
          lines: [
            JSON.stringify({
              id: EV_A,
              tenant_id: "default",
              goal_id: GOAL,
              goal_seq: 2,
              type: "worker.output",
              v: 1,
              actor: "worker:mock",
              payload: { note: CANARY },
            }),
          ],
          tenant_id: "default",
          goal_id: GOAL,
          event_id: EV_A,
        };
      },
    });
    const res = await readEvidence(goalView, `event:${EV_A}`);
    expect(res.ok, "unconflicted canonical body must still read").toBe(true);
    expect(res.content.includes(CANARY)).toBe(true);
  });
});

describe("R56-02: conflicting event identities fail closed in ContextBuilder (consumer boundary)", () => {
  it("a conflicting id vs event_id body is rejected before any context bytes", async () => {
    const goalView = baseView({
      async getGoal() {
        return ownedGoal([`event:${EV_B}`]);
      },
      async readPointer() {
        return conflictingResult(EV_B);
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
    expect(caught, "conflicting evidence must fail closed").toBeInstanceOf(StoreUnavailableError);
    expect(String(caught).includes(CANARY), "0 conflicting bytes in the error").toBe(false);
  });
});

function receivedEvent(evidence: string[]): EventEnvelope {
  return {
    event_id: "e_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    tenant_id: "default",
    goal_id: GOAL,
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

/** A stored row carrying BOTH a canonical id and a different legacy event_id (same tenant/goal). */
function conflictingStoredRow(): EventEnvelope {
  return {
    event_id: EV_B,
    id: EV_A,
    tenant_id: "default",
    goal_id: GOAL,
    goal_seq: 2,
    ts: "2026-11-30T00:00:01.000Z",
    type: "worker.output",
    v: 1,
    actor: "worker:mock",
    payload: { note: CANARY },
  };
}

function storeWithConflict(evidence: string[]): ReturnType<typeof createStoreGoalView> {
  const events: EventStorePort = {
    async listByGoal() {
      return [receivedEvent(evidence), conflictingStoredRow()];
    },
  };
  return createStoreGoalView({
    events,
    artifacts: {
      async getArtifact() {
        return null;
      },
    },
    tenant_id: "default",
  });
}

describe("R56-02: createStoreGoalView quarantines a row whose id and event_id conflict", () => {
  it("read_evidence(event:<event_id>) returns not_found with 0 conflicting bytes", async () => {
    const res = await readEvidence(storeWithConflict([]), `event:${EV_B}`);
    expect(res.ok, "the conflicting row must never be projected under its legacy event_id").toBe(false);
    expect(res.content).toBe("not_found");
    expect(res.content.includes(CANARY)).toBe(false);
  });

  it("read_evidence(event:<id>) returns not_found with 0 conflicting bytes", async () => {
    const res = await readEvidence(storeWithConflict([]), `event:${EV_A}`);
    expect(res.ok, "the conflicting row must never be projected under its canonical id either").toBe(false);
    expect(res.content.includes(CANARY)).toBe(false);
  });

  it("ContextBuilder skips the conflicting evidence block and builds without its bytes", async () => {
    const warns: string[] = [];
    const logger = makeLogger();
    logger.warn = (_obj, msg) => {
      warns.push(String(msg));
    };
    const builder = new ContextBuilder({
      goalView: storeWithConflict([`event:${EV_B}`]),
      secrets: { get: () => undefined, allValues: () => [] },
      prompts: makePrompts(),
      logger,
    });
    const built = await builder.build(buildArgs, new AbortController().signal);
    expect(built.user.includes(CANARY), "0 conflicting bytes in the context").toBe(false);
    expect(warns.includes("ci_log_missing"), "the quarantined block is warned and skipped").toBe(true);
  });
});
