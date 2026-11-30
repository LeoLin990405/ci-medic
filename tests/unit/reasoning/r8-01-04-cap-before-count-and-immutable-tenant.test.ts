import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  createStoreGoalView,
  createStoreTurnIndex,
  type ArtifactStorePort,
  type BuiltContext,
  type EventEnvelope,
  type EventStorePort,
  type GoalView,
  type LLMProvider,
  type Logger,
  type StoreGoalViewDeps,
  type StoreTurnIndexDeps,
  type TurnRequest,
} from "../../../src/reasoning/index.js";
import { setTestSleep } from "../../../src/reasoning/testing.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
// R54-02: the store verifies the raw-byte digest, so the pointer names the actual sha
// of the artifact content the port double returns.
const ART_SHA = createHash("sha256").update("artifact-a-content\n").digest("hex");

function turnId(n: number): string {
  return `turn_01ARZ3NDEKTSV4RRFFQ69GB${String(n).padStart(2, "0")}`;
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

function makeGoalView(): GoalView {
  return {
    async getGoal(goal_id) {
      return {
        goal_id,
        tenant_id: "default",
        fixture: "fix-math",
        scenario: "s1",
        origin: "fixture",
        state: "classify",
        objective: "fix bug",
        allowed_scope: ["src/**"],
        evidence: [],
        budget: { max_tokens: 200000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 600 },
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

function makeContext(): BuiltContext {
  return {
    prompt_version: "p1",
    system: "prompt_version: p1\nYou are CI Medic.",
    user: "state: classify",
  };
}

function makeTurnReq(idNum: number): TurnRequest {
  return {
    goal_id: GOAL_A,
    turn_id: turnId(idNum),
    phase: "classify",
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: ["classify", "stop"],
    context: makeContext(),
    budget_remaining_tokens: 100000,
    deadline_ms: 60_000,
  };
}

describe("R8-01 (A2-C2/A1-Imp1): enforce 16-attempt per-turn cap BEFORE countInputTokens or credential reads", () => {
  it("makes ZERO countInputTokens and ZERO credential reads on step 5 after 4 steps * (3 pre_send_connection + 1 OK) = 16 cap attempts (both count 200 and count 503)", async () => {
    for (const [idx, countFailOnStep5] of ([false, true] as const).entries()) {
      let countCalls = 0;
      let streamCalls = 0;
      let secretGetsAfterStep4 = 0;
      let completedSteps = 0;
      let attemptInStep = 0;

      const provider: LLMProvider = {
        providerId: `r8-cap-prov-${idx}`,
        hostKey: `r8-cap-host-${idx}`,
        model: "test-m",
        maxOutputTokens: 2048,
        marginPct: 10,
        marginAbs: 512,
        guardTokens: 0,
        countTimeoutMs: 5000,
        attemptTimeoutMs: 60000,
        requiresApiKey: true,
        secretName: "OPENAI_API_KEY",
        async countInputTokens() {
          countCalls += 1;
          attemptInStep = 0;
          if (countFailOnStep5 && completedSteps >= 4) {
            return { ok: false, error_kind: "http_5xx", http_status: 503 };
          }
          return { ok: true, input_tokens: 50 };
        },
        async stream() {
          streamCalls += 1;
          attemptInStep += 1;
          if (attemptInStep <= 3) {
            return { ok: false, error_kind: "pre_send_connection" };
          }
          completedSteps += 1;
          return {
            ok: true,
            text: "",
            tool_calls: [{ id: `g_${completedSteps}`, name: "get_goal", raw_arguments: {} }],
            usage: { input_tokens: 50, output_tokens: 10 },
            stop_reason: "tool_use",
          };
        },
      };

      const created = AgentRuntimeFactory.create("pi", {
        provider,
        goalView: makeGoalView(),
        breakers: new BreakerRegistry(),
        secrets: {
          get(name) {
            if (completedSteps >= 4) {
              secretGetsAfterStep4 += 1;
            }
            return name === "OPENAI_API_KEY" ? "sk-oai-r8-cap-test-123456" : undefined;
          },
          allValues: () => ["sk-oai-r8-cap-test-123456"],
        },
        logger: makeLogger(),
      });
      await created.start();
      setTestSleep(created.runtime, async () => {});

      const res = await created.runtime.runTurn({
        ...makeTurnReq(idx + 1),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      await created.dispose();

      // Step 5 MUST fail immediately at entry BEFORE any credential read or countInputTokens call!
      expect(countCalls).toBe(4);
      expect(streamCalls).toBe(16);
      expect(secretGetsAfterStep4).toBe(0);
      expect(res).toEqual({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "attempt_cap",
        invalid_args_preview: null,
        usage: { input_tokens: 200, output_tokens: 40 },
      });
    }
  });
});

describe("R8-04 (A2-C4): capture tenant_id and port references immutably at store-view creation time", () => {
  const makeGoalEvents = (tenantId: string, fixture: string, objective: string): EventEnvelope[] => [
    {
      event_id: `ev_${tenantId}_1`,
      tenant_id: tenantId,
      goal_id: GOAL_A,
      goal_seq: 1,
      ts: "2026-11-28T00:00:00Z",
      type: "goal.received",
      v: 1,
      actor: "system",
      payload: {
        target: { origin: "fixture", fixture, scenario: "s1" },
        objective,
        allowed_scope: ["src/**"],
        evidence: [`artifact:${ART_SHA}`],
        budget: { max_tokens: 100000, max_agent_turns: 5, max_worker_runs: 2, max_wall_clock_s: 300 },
      },
    },
    {
      event_id: `ev_${tenantId}_2`,
      tenant_id: tenantId,
      goal_id: GOAL_A,
      goal_seq: 2,
      ts: "2026-11-28T00:00:01Z",
      type: "agent.turn.started",
      v: 1,
      actor: "system",
      payload: { phase: "classify", turn_id: turnId(99) },
    },
  ];

  it("ignores post-creation mutation of deps.tenant_id, deps.events, and deps.artifacts in both createStoreGoalView and createStoreTurnIndex", async () => {
    const portAObservedTenants: string[] = [];
    const artAObservedTenants: string[] = [];
    let portBCalls = 0;
    let artBCalls = 0;

    const eventsA = makeGoalEvents("tenant-a", "fix-a", "objective-a");
    const eventsB = makeGoalEvents("tenant-b", "fix-b", "objective-b");

    const portA: EventStorePort = {
      async listByGoal(tenantId) {
        portAObservedTenants.push(tenantId);
        return [...eventsA, ...eventsB];
      },
      async getBySeq(tenantId, _goalId, seq) {
        portAObservedTenants.push(tenantId);
        return [...eventsA, ...eventsB].find((e) => e.tenant_id === tenantId && e.goal_seq === seq) ?? null;
      },
    };
    const portB: EventStorePort = {
      async listByGoal() {
        portBCalls += 1;
        return eventsB;
      },
      async getBySeq() {
        portBCalls += 1;
        return eventsB[0]!;
      },
    };
    const artA: ArtifactStorePort = {
      async getArtifact(_goalId, _sha, opts) {
        artAObservedTenants.push(opts?.tenant_id ?? "");
        return "artifact-a-content\n";
      },
    };
    const artB: ArtifactStorePort = {
      async getArtifact() {
        artBCalls += 1;
        return "artifact-b-content\n";
      },
    };

    const viewDeps: StoreGoalViewDeps = {
      tenant_id: "tenant-a",
      events: portA,
      artifacts: artA,
    };
    const idxDeps: StoreTurnIndexDeps = {
      tenant_id: "tenant-a",
      events: portA,
    };

    const view = createStoreGoalView(viewDeps);
    const turnIndex = createStoreTurnIndex(idxDeps);

    // Mutate caller-owned deps objects AFTER construction!
    viewDeps.tenant_id = "tenant-b";
    viewDeps.events = portB;
    viewDeps.artifacts = artB;
    idxDeps.tenant_id = "tenant-b";
    idxDeps.events = portB;

    const ac = new AbortController();
    const goal = await view.getGoal(GOAL_A, ac.signal);
    const ptr = await view.readPointer(GOAL_A, `artifact:${ART_SHA}`, ac.signal);
    const ev1 = await view.readEvent(GOAL_A, 1, ac.signal);
    const target = await turnIndex.targetOf(GOAL_A, ac.signal);
    const prior = await turnIndex.countTurnsStartedBefore(GOAL_A, "classify", turnId(98), ac.signal);

    expect(portBCalls).toBe(0);
    expect(artBCalls).toBe(0);
    expect(portAObservedTenants.every((t) => t === "tenant-a")).toBe(true);
    expect(artAObservedTenants).toEqual(["tenant-a"]);
    expect(goal.tenant_id).toBe("tenant-a");
    expect(goal.objective).toBe("objective-a");
    expect(ptr?.lines[0]).toBe("artifact-a-content");
    expect(ev1?.tenant_id).toBe("tenant-a");
    expect(target.fixture).toBe("fix-a");
    expect(prior).toBe(1);
  });

  it("ignores mid-flight mutation of deps.tenant_id while readEvents is awaiting", async () => {
    const eventsA = makeGoalEvents("tenant-a", "fix-a", "objective-a");
    const eventsB = makeGoalEvents("tenant-b", "fix-b", "objective-b");

    const viewEventsPort: EventStorePort & { bound_tenant_id?: string } = {
      bound_tenant_id: "tenant-a",
      async readEvents() {
        // Mutate deps.tenant_id MID-QUERY while awaiting!
        viewDeps.tenant_id = "tenant-b";
        return [...eventsA, ...eventsB];
      },
    };
    const viewDeps: StoreGoalViewDeps = {
      tenant_id: "tenant-a",
      events: viewEventsPort,
      artifacts: {
        async getArtifact() {
          return null;
        },
      },
    };
    const idxEventsPort: EventStorePort & { bound_tenant_id?: string } = {
      bound_tenant_id: "tenant-a",
      async readEvents() {
        idxDeps.tenant_id = "tenant-b";
        return [...eventsA, ...eventsB];
      },
    };
    const idxDeps: StoreTurnIndexDeps = {
      tenant_id: "tenant-a",
      events: idxEventsPort,
    };

    const view = createStoreGoalView(viewDeps);
    const turnIndex = createStoreTurnIndex(idxDeps);
    const ac = new AbortController();

    const goal = await view.getGoal(GOAL_A, ac.signal);
    const target = await turnIndex.targetOf(GOAL_A, ac.signal);

    expect(goal.tenant_id).toBe("tenant-a");
    expect(goal.objective).toBe("objective-a");
    expect(target.fixture).toBe("fix-a");
  });
});
