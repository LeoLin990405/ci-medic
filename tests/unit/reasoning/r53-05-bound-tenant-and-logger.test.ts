import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  ArtifactCorruptError,
  BreakerRegistry,
  StoreUnavailableError,
  createStoreGoalView,
  createStoreTurnIndex,
  type BuiltContext,
  type EventEnvelope,
  type EventStorePort,
  type GoalView,
  type LLMProvider,
  type Logger,
  type SecretProvider,
  type TurnEvent,
  type TurnRequest,
} from "../../../src/reasoning/index.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const EV_A = "e_01ARZ3NDEKTSV4RRFFQ69G5FE1";
const SHA_A = "a".repeat(64);
const TENANT = "tenant_R53_COMPOSITION";
const FOREIGN_BOUND = "tenant_R53_FOREIGN_BOUND";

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

function ownedEvent(): EventEnvelope {
  return {
    event_id: EV_A,
    tenant_id: TENANT,
    goal_id: GOAL_A,
    goal_seq: 1,
    ts: "2026-11-30T00:00:00.000Z",
    type: "goal.received",
    v: 1,
    actor: "trigger",
    payload: {
      objective: "o",
      target: { origin: "fixture", fixture: "fix-math", scenario: "s1", allowed_scope: ["src/**"] },
      evidence: [`artifact:${SHA_A}`],
      budget: { max_tokens: 50000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 600 },
    },
  };
}

function foreignBoundStore(): {
  events: EventStorePort;
  calls: { listByGoal: number; getBySeq: number; readSnapshot: number; readEvents: number };
  artifactCalls: number;
} {
  const calls = { listByGoal: 0, getBySeq: 0, readSnapshot: 0, readEvents: 0 };
  let artifactCalls = 0;
  const events: EventStorePort = {
    bound_tenant_id: FOREIGN_BOUND,
    async listByGoal() {
      calls.listByGoal += 1;
      return [ownedEvent()];
    },
    async getBySeq() {
      calls.getBySeq += 1;
      return ownedEvent();
    },
    async readSnapshot() {
      calls.readSnapshot += 1;
      return { events: [ownedEvent()] };
    },
    async readEvents() {
      calls.readEvents += 1;
      return [];
    },
  };
  return {
    events,
    calls,
    get artifactCalls() {
      return artifactCalls;
    },
  };
}

function zeroArtifactStore(): { getArtifact: () => Promise<null> } {
  return {
    async getArtifact() {
      return null;
    },
  };
}

describe("R53-05: explicit foreign bound_tenant_id is refused before EVERY store query", () => {
  it("every GoalView read path rejects with StoreUnavailableError and 0 store calls", async () => {
    const store = foreignBoundStore();
    const goalView = createStoreGoalView({
      events: store.events,
      artifacts: zeroArtifactStore(),
      tenant_id: TENANT,
    });
    const signal = new AbortController().signal;
    const reads: Array<[string, () => Promise<unknown>]> = [
      ["getGoal", () => goalView.getGoal(GOAL_A, signal)],
      ["listTasks", () => goalView.listTasks(GOAL_A, signal)],
      ["getTaskResult", () => goalView.getTaskResult(GOAL_A, "t_01ARZ3NDEKTSV4RRFFQ69G5FA1", signal)],
      ["readPointer(event)", () => goalView.readPointer(GOAL_A, `event:${EV_A}`, signal)],
      ["readPointer(artifact)", () => goalView.readPointer(GOAL_A, `artifact:${SHA_A}`, signal)],
      ["readEvent", () => goalView.readEvent(GOAL_A, 1, signal)],
      ["listEvents", () => goalView.listEvents(GOAL_A, signal)],
    ];
    for (const [label, read] of reads) {
      let caught: unknown = null;
      try {
        await read();
      } catch (err) {
        caught = err;
      }
      expect(caught, `${label} must fail closed on a foreign bound_tenant_id`).toBeInstanceOf(
        StoreUnavailableError,
      );
    }
    expect(store.calls.listByGoal, "0 listByGoal calls").toBe(0);
    expect(store.calls.getBySeq, "0 getBySeq calls").toBe(0);
    expect(store.calls.readSnapshot, "0 readSnapshot calls").toBe(0);
    expect(store.calls.readEvents, "0 readEvents calls").toBe(0);
    expect(store.artifactCalls, "0 getArtifact calls").toBe(0);
  });

  it("TurnIndex reads reject with StoreUnavailableError and 0 store calls", async () => {
    const store = foreignBoundStore();
    const turnIndex = createStoreTurnIndex({ events: store.events, tenant_id: TENANT });
    const signal = new AbortController().signal;
    for (const read of [
      () => turnIndex.countTurnsStartedBefore(GOAL_A, "classify", "turn_01ARZ3NDEKTSV4RRFFQ69G5351", signal),
      () => turnIndex.targetOf(GOAL_A, signal),
    ]) {
      let caught: unknown = null;
      try {
        await read();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(StoreUnavailableError);
    }
    expect(store.calls.listByGoal, "0 listByGoal calls").toBe(0);
    expect(store.calls.getBySeq, "0 getBySeq calls").toBe(0);
    expect(store.calls.readSnapshot, "0 readSnapshot calls").toBe(0);
    expect(store.calls.readEvents, "0 readEvents calls").toBe(0);
  });

  it("a minimal { readSnapshot, readEvents } store without bound_tenant_id still reads cleanly", async () => {
    const snapshotCalls: Array<{ tenant_id: unknown }> = [];
    const events: EventStorePort = {
      async readSnapshot(_goalId, opts) {
        snapshotCalls.push({ tenant_id: opts?.tenant_id });
        return { events: [ownedEvent()] };
      },
      async readEvents() {
        return [];
      },
    };
    const goalView = createStoreGoalView({
      events,
      artifacts: zeroArtifactStore(),
      tenant_id: TENANT,
    });
    const goal = await goalView.getGoal(GOAL_A, new AbortController().signal);
    expect(goal.tenant_id).toBe(TENANT);
    expect(snapshotCalls.length).toBeGreaterThan(0);
    expect(snapshotCalls[0]?.tenant_id).toBe(TENANT);
  });
});

function thrown(fn: () => unknown): { code: string; message: string } {
  try {
    fn();
    return { code: "", message: "(no error)" };
  } catch (err) {
    const error = err as { code?: string; message?: string };
    return { code: error.code ?? "", message: error.message ?? "" };
  }
}

function without(source: object, key: string): object {
  const copy = { ...source };
  delete (copy as Record<string, unknown>)[key];
  return copy;
}

describe("R53-05: AgentRuntimeFactory.create validates every required Logger method", () => {
  for (const kind of ["pi", "scripted"] as const) {
    for (const method of ["debug", "info", "warn", "error", "child", "flush"] as const) {
      it(`${kind}: missing logger.${method} is factory_invalid_config /logger/${method}`, () => {
        vi.stubEnv("NODE_ENV", "test");
        const cfg = AgentRuntimeFactory.exampleConfig(kind) as { logger: Logger };
        const err = thrown(() =>
          AgentRuntimeFactory.create(kind, { ...cfg, logger: without(cfg.logger, method) }),
        );
        expect(err.code).toBe("factory_invalid_config");
        expect(err.message).toBe(`factory_invalid_config /logger/${method}`);
      });
    }
  }
});

describe("R53-05: artifact_corrupt handling is preserved with a complete Logger", () => {
  it("read_evidence on a corrupt artifact returns artifact_corrupt and logs via logger.warn", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const warnings: Array<{ msg?: string }> = [];
    const logger: Logger = {
      debug() {},
      info() {},
      warn(_obj, msg) {
        warnings.push({ msg });
      },
      error() {},
      child() {
        return logger;
      },
      flush: async () => {},
    };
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
      async readPointer() {
        throw new ArtifactCorruptError();
      },
      async readEvent() {
        return null;
      },
      async listEvents() {
        return [];
      },
    };
    let streams = 0;
    const provider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r53-05-corrupt.local",
      model: "claude-test",
      maxOutputTokens: 2048,
      marginPct: 0,
      marginAbs: 512,
      guardTokens: 0,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 30000,
      requiresApiKey: false,
      countInputTokens: async () => ({ ok: true, input_tokens: 10 }),
      stream: async () => {
        streams += 1;
        if (streams === 1) {
          return {
            ok: true,
            text: "",
            tool_calls: [
              { id: "t1", name: "read_evidence", raw_arguments: { pointer: `artifact:${SHA_A}` } },
            ],
            usage: { input_tokens: 10, output_tokens: 4 },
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
          usage: { input_tokens: 12, output_tokens: 4 },
          usage_present: true,
          stop_reason: "tool_use",
        };
      },
    };
    const events: TurnEvent[] = [];
    const rt = AgentRuntimeFactory.create("pi", {
      provider,
      goalView,
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] } satisfies SecretProvider,
      logger,
      max_steps: 2,
    });
    await rt.start();
    try {
      const context: BuiltContext = { prompt_version: "p1", system: "SYS", user: "u" };
      const req: TurnRequest = {
        goal_id: GOAL_A,
        turn_id: "turn_01ARZ3NDEKTSV4RRFFQ69G5352",
        phase: "dispatch",
        attempt: 1,
        awaiting_seq: 1,
        allowed_tools: ["stop"],
        context,
        budget_remaining_tokens: 100000,
        deadline_ms: 20_000,
      };
      const res = await rt.runtime.runTurn({
        ...req,
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          events.push(ev);
        },
      });
      const returned = events.filter(
        (e) => e.kind === "tool_returned" && e.tool === "read_evidence",
      );
      expect(returned.length, `kind=${res.kind}`).toBeGreaterThanOrEqual(1);
      for (const ev of returned) {
        expect(ev.ok).toBe(false);
        expect(ev.preview).toBe("artifact_corrupt");
      }
      expect(warnings.some((w) => w.msg === "artifact_corrupt")).toBe(true);
      expect(res.kind).toBe("decision");
    } finally {
      await rt.dispose();
    }
  });
});