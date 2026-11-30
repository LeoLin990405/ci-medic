import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createScriptedAgentRuntimeInternal } from "../../../src/reasoning/adapters/pi/scripted.js";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  createFileTrustedLockReader,
  createStoreTurnIndex,
  StoreUnavailableError,
  type BuiltContext,
  type EventEnvelope,
  type EventStorePort,
  type GoalView,
  type Logger,
  type MonotonicClock,
  type TurnEvent,
  type TurnIndexReader,
  type TurnRequest,
} from "../../../src/reasoning/index.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const tempDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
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

function makeGoalView(): GoalView {
  return {
    async getGoal() {
      return {
        goal_id: GOAL_A,
        tenant_id: "default",
        fixture: "fix-math",
        scenario: "s1",
        origin: "fixture",
        state: "classify",
        objective: "fix test",
        allowed_scope: ["classify", "stop"],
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

function makeTurnReq(turnSuffix: string, overrides?: Partial<TurnRequest>): TurnRequest {
  const context: BuiltContext = {
    prompt_version: "p1",
    system: "SYS",
    user: "ordinary prompt",
  };
  return {
    goal_id: GOAL_A,
    turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${turnSuffix}`,
    phase: "classify",
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: ["classify", "stop"],
    context,
    budget_remaining_tokens: 100000,
    deadline_ms: 5_000,
    ...overrides,
  };
}

function createLockedFixtureRepo(): {
  repo: string;
  fixturesRoot: string;
  trustedLock: ReturnType<typeof createFileTrustedLockReader>;
} {
  const repo = mkdtempSync(join(tmpdir(), "c5-r25-03-"));
  tempDirs.push(repo);
  const fixturesRoot = join(repo, "fixtures");
  const fixtureDir = join(fixturesRoot, "fix-math");
  mkdirSync(join(fixtureDir, "scripts"), { recursive: true });
  mkdirSync(join(fixtureDir, "mocks"), { recursive: true });

  const baseCommit = "a".repeat(40);
  const baseTree = "b".repeat(40);
  const scriptPath = join(fixtureDir, "scripts", "s1.json");
  writeFileSync(
    scriptPath,
    JSON.stringify({
      script_version: 1,
      phases: {
        classify: [
          {
            steps: [
              {
                tool_calls: [{ name: "classify", arguments: { size: "small", reason: "ok" } }],
              },
            ],
          },
        ],
      },
    }),
  );
  writeFileSync(join(fixtureDir, "mocks", "s1.json"), JSON.stringify({ mode: "noop" }));

  const manifestText = `${JSON.stringify(
    {
      name: "fix-math",
      allowed_scope: ["src/**"],
      acceptance: { command_id: "unit-test", argv: ["npm", "test"], report: "tap" },
      scenarios: [
        {
          id: "s1",
          prd_scenario: "PRD-S1",
          base_commit: baseCommit,
          description: "r25-03 scenario",
          flags: {
            "worker.real": false,
            "sandbox.container": false,
            "review.llm": false,
            "trigger.github": false,
            "workflow.large": false,
            "telemetry.otlp": false,
          },
          script: "scripts/s1.json",
          mock: "mocks/s1.json",
          expected: { state: "finished", outcome: "fixed", stop_reason: null },
        },
      ],
    },
    null,
    2,
  )}\n`;
  writeFileSync(join(fixtureDir, "cimedic.json"), manifestText);
  const manifestSha = createHash("sha256").update(manifestText).digest("hex");

  writeFileSync(
    join(fixturesRoot, "TRUSTED.lock"),
    `${JSON.stringify(
      {
        entries: [
          {
            name: "fix-math",
            manifest_sha256: manifestSha,
            scenarios: [
              {
                id: "s1",
                base_commit: baseCommit,
                base_tree: baseTree,
                trusted_trees: [],
                expected: { [baseTree]: { ids_sha256: "c".repeat(64), all_ok: true } },
              },
            ],
          },
        ],
      },
      null,
      2,
    )}\n`,
  );

  return { repo, fixturesRoot, trustedLock: createFileTrustedLockReader(fixturesRoot, repo) };
}

function makeGoalReceivedEvent(target: {
  origin?: "fixture" | "external";
  fixture: string;
  scenario: string | null;
}): EventEnvelope {
  return {
    event_id: "e_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    tenant_id: "default",
    goal_id: GOAL_A,
    goal_seq: 1,
    ts: "2026-11-28T00:00:00.000Z",
    type: "goal.received",
    v: 1,
    actor: "orchestrator",
    payload: { target },
  };
}

describe("R25-03 (A2 Imp #2): map targetOf store query rejections to adapter_internal_error instead of script_exhausted", () => {
  it("maps targetOf rejections (StoreUnavailableError, DB error, sync throw, and failing createStoreTurnIndex) to failed(llm_unavailable, adapter_internal_error) with 0 completion calls", async () => {
    const { trustedLock } = createLockedFixtureRepo();

    // 1) Direct TurnIndexReader.targetOf rejections (async StoreUnavailableError, generic DB Error, sync throw)
    const rejectionFactories: Array<{ label: string; makeTargetOf: () => TurnIndexReader["targetOf"] }> = [
      {
        label: "async StoreUnavailableError",
        makeTargetOf: () => async () => {
          throw new StoreUnavailableError();
        },
      },
      {
        label: "async DB connection error",
        makeTargetOf: () => async () => {
          throw new Error("ECONNRESET: postgres unavailable");
        },
      },
      {
        label: "synchronous throw",
        makeTargetOf: () => () => {
          throw new Error("sync store lookup failure");
        },
      },
    ];

    for (let i = 0; i < rejectionFactories.length; i += 1) {
      const { label, makeTargetOf } = rejectionFactories[i]!;
      let countTurnsCalls = 0;
      let providerFactoryCalls = 0;
      const emitted: TurnEvent[] = [];

      const rt = createScriptedAgentRuntimeInternal(
        {
          trusted_lock: trustedLock,
          turnIndex: {
            targetOf: makeTargetOf(),
            async countTurnsStartedBefore() {
              countTurnsCalls += 1;
              return 0;
            },
          },
          goalView: makeGoalView(),
          breakers: new BreakerRegistry({ now: () => 1_000 }),
          clock: { now: () => 1_000 },
          secrets: { get: () => undefined, allValues: () => [] },
          logger: makeLogger(),
        },
        () => {
          providerFactoryCalls += 1;
          throw new Error("must not instantiate scripted provider when targetOf fails");
        },
      );
      await rt.start();

      const res = await rt.runtime.runTurn({
        ...makeTurnReq(`3A0${i}`),
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          emitted.push(ev);
        },
      });
      await rt.dispose();

      expect(res, `${label}: structured adapter_internal_error`).toEqual({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "adapter_internal_error",
        invalid_args_preview: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      });
      expect(countTurnsCalls, `${label}: 0 countTurnsStartedBefore calls`).toBe(0);
      expect(providerFactoryCalls, `${label}: 0 provider/completion calls`).toBe(0);
      expect(emitted, `${label}: 0 turn events emitted`).toEqual([]);
    }

    // 2) Real createStoreTurnIndex backed by a failing EventStorePort AND missing goal.received
    for (const storeMode of ["db_error", "missing_goal_received"] as const) {
      const eventsPort: EventStorePort = {
        async listByGoal() {
          if (storeMode === "db_error") {
            throw new Error("pg pool exhausted");
          }
          return [];
        },
      };
      const turnIndex = createStoreTurnIndex({ tenant_id: "default", events: eventsPort });
      let providerFactoryCalls = 0;
      const emitted: TurnEvent[] = [];

      const rt = createScriptedAgentRuntimeInternal(
        {
          trusted_lock: trustedLock,
          turnIndex,
          goalView: makeGoalView(),
          breakers: new BreakerRegistry({ now: () => 1_000 }),
          clock: { now: () => 1_000 },
          secrets: { get: () => undefined, allValues: () => [] },
          logger: makeLogger(),
        },
        () => {
          providerFactoryCalls += 1;
          throw new Error("must not instantiate scripted provider when store query fails");
        },
      );
      await rt.start();

      const res = await rt.runtime.runTurn({
        ...makeTurnReq(storeMode === "db_error" ? "3B01" : "3B02"),
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          emitted.push(ev);
        },
      });
      await rt.dispose();

      expect(res, `createStoreTurnIndex/${storeMode}: adapter_internal_error`).toEqual({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "adapter_internal_error",
        invalid_args_preview: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      });
      expect(providerFactoryCalls, `createStoreTurnIndex/${storeMode}: 0 completion calls`).toBe(0);
      expect(emitted, `createStoreTurnIndex/${storeMode}: 0 events`).toEqual([]);
    }

    // 3) Symmetry check: countTurnsStartedBefore rejection also maps to adapter_internal_error with 0 completions
    {
      let providerFactoryCalls = 0;
      const rt = createScriptedAgentRuntimeInternal(
        {
          trusted_lock: trustedLock,
          turnIndex: {
            async targetOf() {
              return { origin: "fixture", fixture: "fix-math", scenario: "s1" };
            },
            async countTurnsStartedBefore() {
              throw new StoreUnavailableError();
            },
          },
          goalView: makeGoalView(),
          breakers: new BreakerRegistry({ now: () => 1_000 }),
          clock: { now: () => 1_000 },
          secrets: { get: () => undefined, allValues: () => [] },
          logger: makeLogger(),
        },
        () => {
          providerFactoryCalls += 1;
          throw new Error("must not instantiate scripted provider when countTurnsStartedBefore fails");
        },
      );
      await rt.start();

      const res = await rt.runtime.runTurn({
        ...makeTurnReq("3C01"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      await rt.dispose();

      expect(res).toEqual({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "adapter_internal_error",
        invalid_args_preview: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      });
      expect(providerFactoryCalls).toBe(0);
    }
  });

  it("keeps script_exhausted strictly for successful targetOf lookups with missing/external/exhausted scripts (0 completion calls) while executing healthy locked scripts", async () => {
    const { trustedLock } = createLockedFixtureRepo();

    const makeRuntimeForEvents = (events: EventEnvelope[]) => {
      const turnIndex = createStoreTurnIndex({
        tenant_id: "default",
        events: {
          async listByGoal() {
            return events;
          },
        },
      });
      return AgentRuntimeFactory.create("scripted", {
        trusted_lock: trustedLock,
        turnIndex,
        goalView: makeGoalView(),
        breakers: new BreakerRegistry({ now: () => 1_000 }),
        clock: { now: () => 1_000 },
        secrets: { get: () => undefined, allValues: () => [] },
        logger: makeLogger(),
      });
    };

    // 1) Successful targetOf returning an unlisted scenario -> script_exhausted (0 completions)
    {
      const rt = makeRuntimeForEvents([
        makeGoalReceivedEvent({ origin: "fixture", fixture: "fix-math", scenario: "unlisted" }),
      ]);
      await rt.start();
      const emitted: TurnEvent[] = [];
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("3D01"),
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          emitted.push(ev);
        },
      });
      await rt.dispose();

      expect(res).toEqual({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "script_exhausted",
        invalid_args_preview: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      });
      expect(emitted).toEqual([]);
    }

    // 2) Successful targetOf returning external origin -> script_exhausted (0 completions)
    {
      const rt = makeRuntimeForEvents([
        makeGoalReceivedEvent({ origin: "external", fixture: "fix-math", scenario: "s1" }),
      ]);
      await rt.start();
      const emitted: TurnEvent[] = [];
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("3D02"),
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          emitted.push(ev);
        },
      });
      await rt.dispose();

      expect(res).toEqual({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "script_exhausted",
        invalid_args_preview: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      });
      expect(emitted).toEqual([]);
    }

    // 3) Successful targetOf resolving valid locked scenario whose phase entries are exhausted -> script_exhausted
    {
      const rt = makeRuntimeForEvents([
        makeGoalReceivedEvent({ origin: "fixture", fixture: "fix-math", scenario: "s1" }),
        {
          event_id: "e_01ARZ3NDEKTSV4RRFFQ69G5FAW",
          tenant_id: "default",
          goal_id: GOAL_A,
          goal_seq: 2,
          ts: "2026-11-28T00:00:01.000Z",
          type: "agent.turn.started",
          v: 1,
          actor: "orchestrator",
          payload: { phase: "classify", turn_id: "turn_01ARZ3NDEKTSV4RRFFQ69G0000" },
        },
      ]);
      await rt.start();
      const emitted: TurnEvent[] = [];
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("3D03"),
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          emitted.push(ev);
        },
      });
      await rt.dispose();

      expect(res).toEqual({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "script_exhausted",
        invalid_args_preview: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      });
      expect(emitted).toEqual([]);
    }

    // 4) Positive control: healthy locked scenario at index 0 produces classify decision
    {
      const rt = makeRuntimeForEvents([
        makeGoalReceivedEvent({ origin: "fixture", fixture: "fix-math", scenario: "s1" }),
      ]);
      await rt.start();
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("3D04"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      await rt.dispose();

      expect(res).toMatchObject({
        kind: "decision",
        decision: { tool: "classify", args: { size: "small", reason: "ok" } },
      });
    }
  });

  it("preserves kill and turn_timeout abort precedence when targetOf rejects concurrently with abort or deadline expiry", async () => {
    const { trustedLock } = createLockedFixtureRepo();

    // 1) Caller kill during rejecting targetOf -> aborted(kill), NOT adapter_internal_error
    {
      const ac = new AbortController();
      let providerFactoryCalls = 0;
      const rt = createScriptedAgentRuntimeInternal(
        {
          trusted_lock: trustedLock,
          turnIndex: {
            async targetOf() {
              ac.abort("kill");
              throw new StoreUnavailableError();
            },
            async countTurnsStartedBefore() {
              return 0;
            },
          },
          goalView: makeGoalView(),
          breakers: new BreakerRegistry({ now: () => 1_000 }),
          clock: { now: () => 1_000 },
          secrets: { get: () => undefined, allValues: () => [] },
          logger: makeLogger(),
        },
        () => {
          providerFactoryCalls += 1;
          throw new Error("must not instantiate provider");
        },
      );
      await rt.start();

      const res = await rt.runtime.runTurn({
        ...makeTurnReq("3E01"),
        signal: ac.signal,
        onEvent: async () => {},
      });
      await rt.dispose();

      expect(res).toEqual({
        kind: "aborted",
        abort_reason: "kill",
        usage: { input_tokens: 0, output_tokens: 0 },
      });
      expect(providerFactoryCalls).toBe(0);
    }

    // 2) Monotonic deadline expiry inside rejecting targetOf -> aborted(turn_timeout), NOT adapter_internal_error
    {
      let now = 0;
      const clock: MonotonicClock = { now: () => now };
      let providerFactoryCalls = 0;
      const rt = createScriptedAgentRuntimeInternal(
        {
          trusted_lock: trustedLock,
          turnIndex: {
            async targetOf() {
              now = 5_001;
              throw new StoreUnavailableError();
            },
            async countTurnsStartedBefore() {
              return 0;
            },
          },
          goalView: makeGoalView(),
          breakers: new BreakerRegistry(clock),
          clock,
          secrets: { get: () => undefined, allValues: () => [] },
          logger: makeLogger(),
        },
        () => {
          providerFactoryCalls += 1;
          throw new Error("must not instantiate provider");
        },
      );
      await rt.start();

      const res = await rt.runtime.runTurn({
        ...makeTurnReq("3E02", { deadline_ms: 5_000 }),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      await rt.dispose();

      expect(res).toEqual({
        kind: "aborted",
        abort_reason: "turn_timeout",
        usage: { input_tokens: 0, output_tokens: 0 },
      });
      expect(providerFactoryCalls).toBe(0);
    }
  });
});
