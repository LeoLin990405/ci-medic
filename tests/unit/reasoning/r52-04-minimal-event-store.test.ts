import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  createStoreGoalView,
  createStoreTurnIndex,
  type BuiltContext,
  type EventEnvelope,
  type EventStorePort,
  type GoalView,
  type LLMProvider,
  type Logger,
  type SecretProvider,
  type TurnRequest,
} from "../../../src/reasoning/index.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const EV_A = "e_01ARZ3NDEKTSV4RRFFQ69G5FE1";
const EV_FOREIGN = "e_01ARZ3NDEKTSV4RRFFQ69G5FE9";
const TENANT = "tenant_MINIMAL_STORE";
const OBJECTIVE = "minimal-store-owned-objective";
const CANARY = "MINIMAL_STORE_FOREIGN_CANARY_R52";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function ownedEvent(): EventEnvelope {
  return {
    event_id: EV_A,
    tenant_id: TENANT,
    goal_id: GOAL_A,
    goal_seq: 1,
    ts: "2026-11-29T00:00:00.000Z",
    type: "goal.received",
    v: 1,
    actor: "trigger",
    payload: {
      objective: OBJECTIVE,
      target: {
        kind: "local-fixture",
        origin: "fixture",
        fixture: "fix-math",
        scenario: "s1",
        allowed_scope: ["src/**"],
      },
      evidence: [],
      budget: { max_tokens: 50000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 600 },
    },
  };
}

function foreignEvent(): EventEnvelope {
  return {
    ...ownedEvent(),
    event_id: EV_FOREIGN,
    tenant_id: "tenant_FOREIGN_CANARY_X9",
    goal_seq: 2,
    payload: {
      ...ownedEvent().payload,
      objective: CANARY,
    },
  };
}

function minimalStore(): {
  events: EventStorePort;
  snapshotCalls: Array<{ goal_id: string; tenant_id: unknown }>;
  eventCalls: number;
} {
  const snapshotCalls: Array<{ goal_id: string; tenant_id: unknown }> = [];
  let eventCalls = 0;
  const events: EventStorePort = {
    async readSnapshot(goal_id, opts) {
      snapshotCalls.push({ goal_id, tenant_id: opts?.tenant_id });
      return { events: [ownedEvent(), foreignEvent()] };
    },
    async readEvents() {
      eventCalls += 1;
      return [];
    },
  };
  return {
    events,
    snapshotCalls,
    get eventCalls() {
      return eventCalls;
    },
  };
}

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

describe("R52-04: minimal { readSnapshot, readEvents } EventStore is a valid GoalView source", () => {
  it("createStoreGoalView binds the composition tenant and reads the snapshot", async () => {
    const store = minimalStore();
    const keys = Object.keys(store.events);
    expect(keys).not.toContain("listByGoal");
    expect(keys).not.toContain("bound_tenant_id");
    const goalView = createStoreGoalView({
      events: store.events,
      artifacts: {
        async getArtifact() {
          return null;
        },
      },
      tenant_id: TENANT,
    });
    const turnIndex = createStoreTurnIndex({
      events: store.events,
      tenant_id: TENANT,
    });
    const signal = new AbortController().signal;
    const goal = await goalView.getGoal(GOAL_A, signal);
    expect(store.snapshotCalls.length).toBeGreaterThan(0);
    expect(store.snapshotCalls[0]?.tenant_id).toBe(TENANT);
    expect(goal.objective).toBe(OBJECTIVE);
    expect(goal.tenant_id).toBe(TENANT);
    expect(JSON.stringify(goal).includes(CANARY)).toBe(false);
    const turns = await turnIndex.countTurnsStartedBefore(GOAL_A, "classify", "turn_01ARZ3NDEKTSV4RRFFQ69G5234", signal);
    expect(turns).toBe(0);
  });

  it("a public Pi turn can read get_goal through the minimal store", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const store = minimalStore();
    const goalView: GoalView = createStoreGoalView({
      events: store.events,
      artifacts: {
        async getArtifact() {
          return null;
        },
      },
      tenant_id: TENANT,
    });
    const context: BuiltContext = { prompt_version: "p1", system: "SYS", user: "u" };
    const req: TurnRequest = {
      goal_id: GOAL_A,
      turn_id: "turn_01ARZ3NDEKTSV4RRFFQ69G5241",
      phase: "dispatch",
      attempt: 1,
      awaiting_seq: 1,
      allowed_tools: ["stop"],
      context,
      budget_remaining_tokens: 100000,
      deadline_ms: 20_000,
    };
    let streams = 0;
    const provider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r52-04-store.local",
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
            tool_calls: [{ id: "g1", name: "get_goal", raw_arguments: {} }],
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
    const previews: string[] = [];
    const rt = AgentRuntimeFactory.create("pi", {
      provider,
      goalView,
      tenant_id: TENANT,
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] } satisfies SecretProvider,
      logger: makeLogger(),
      max_steps: 2,
    });
    await rt.start();
    try {
      await rt.runtime.runTurn({
        ...req,
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          if (ev.kind === "tool_returned" && ev.tool === "get_goal") previews.push(ev.preview);
        },
      });
      expect(store.snapshotCalls.length).toBeGreaterThan(0);
      expect(previews.some((preview) => preview.includes(OBJECTIVE))).toBe(true);
      for (const preview of previews) {
        expect(preview.includes(CANARY)).toBe(false);
      }
    } finally {
      await rt.dispose();
    }
  });
});
