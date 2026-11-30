import {
  createHash } from "node:crypto";
import { mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach,
  describe,
  expect,
  it,
  vi } from "vitest";
import { createScriptedAgentRuntimeInternal } from "../../../src/reasoning/adapters/pi/scripted.js";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  createFileTrustedLockReader,
  createStoreGoalView,
  type BuiltContext,
  type EventEnvelope,
  type EventStorePort,
  type GoalView,
  type LLMProvider,
  type Logger,
  type TurnRequest,
  } from "../../../src/reasoning/index.js";
import { createPiAgentRuntime,
  createScriptedAgentRuntime,
  createScriptedProvider,
} from "../../../src/reasoning/testing.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const TURN_1 = "turn_01ARZ3NDEKTSV4RRFFQ69G5FD1";
const TURN_2 = "turn_01ARZ3NDEKTSV4RRFFQ69G5FD2";
const TURN_3 = "turn_01ARZ3NDEKTSV4RRFFQ69G5FD3";

const tempDirs: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "c5-r2-b3-"));
  tempDirs.push(d);
  return d;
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
    async getGoal() {
      return {
        goal_id: GOAL_A,
        tenant_id: "default",
        fixture: "fix-math",
        scenario: "s1",
        origin: "fixture",
        state: "classify",
        objective: "fix",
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

function makeTurnReq(overrides: Partial<TurnRequest> = {}): TurnRequest {
  const context: BuiltContext = {
    prompt_version: "p1",
    system: "SYS",
    user: "USR",
  };
  return {
    goal_id: GOAL_A,
    turn_id: TURN_1,
    phase: "classify",
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: ["classify", "stop"],
    context,
    budget_remaining_tokens: 100000,
    deadline_ms: 30000,
    ...overrides,
  };
}

function makeEv(
  seq: number,
  type: string,
  payload: Record<string, unknown>,
  extra: Partial<EventEnvelope> = {},
): EventEnvelope {
  return {
    event_id: `e_01ARZ3NDEKTSV4RRFFQ69G5F${String(seq).padStart(2, "0")}`,
    tenant_id: "t1",
    goal_id: GOAL_A,
    goal_seq: seq,
    ts: "2026-11-28T00:00:00.000Z",
    type,
    v: 1,
    actor: "orchestrator",
    payload,
    ...extra,
  };
}

function makeGoalReceivedEv(): EventEnvelope {
  return makeEv(1, "goal.received", {
    objective: "fix",
    target: { origin: "fixture", fixture: "fix-math", scenario: "s1", allowed_scope: ["src/**"] },
    evidence: [],
    budget: { max_tokens: 200000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 600 },
  });
}

describe("R2-05 (A1#5/A2-C6): per-turn_id R24 spent.tokens ledger handles late and duplicate settlements", () => {
  it("does not double-count late decision after timer-reconciled reservation, adds only excess delta, and ignores duplicates", async () => {
    // Case A: timer kept 60,000; late decision reports 40 -> stays 60,000 (not 60,040).
    const eventsA: EventEnvelope[] = [
      makeGoalReceivedEv(),
      makeEv(2, "agent.turn.started", { turn_id: TURN_1, phase: "classify", reserved_tokens: 60000 }),
      makeEv(3, "timer.fired", { purpose: "turn_timeout", ref: TURN_1 }),
      makeEv(
        4,
        "agent.turn.failed",
        { turn_id: TURN_1, kind: "turn_timeout", usage: { input_tokens: 0, output_tokens: 0 } },
        { causation_id: "e_01ARZ3NDEKTSV4RRFFQ69G5F03" },
      ),
      makeEv(5, "agent.decision", {
        turn_id: TURN_1,
        decision: { tool: "classify", args: { size: "small", reason: "late" } },
        usage: { input_tokens: 30, output_tokens: 10 },
      }),
    ];

    const storeA: EventStorePort = { listByGoal: async () => eventsA };
    const gvA = createStoreGoalView({
      events: storeA,
      artifacts: { getArtifact: async () => null },
      tenant_id: "t1",
    });
    const snapA = await gvA.getGoal(GOAL_A, new AbortController().signal);
    expect(snapA.spent.tokens).toBe(60000);

    // Case B: timer kept 500; late decision reports 700 -> adds only +200 excess -> 700 (not 1200).
    const eventsB: EventEnvelope[] = [
      makeGoalReceivedEv(),
      makeEv(2, "agent.turn.started", { turn_id: TURN_2, phase: "classify", reserved_tokens: 500 }),
      makeEv(3, "timer.fired", { purpose: "turn_timeout", ref: TURN_2 }),
      makeEv(
        4,
        "agent.turn.failed",
        { turn_id: TURN_2, kind: "turn_timeout", usage: { input_tokens: 0, output_tokens: 0 } },
        { causation_id: "e_01ARZ3NDEKTSV4RRFFQ69G5F03" },
      ),
      makeEv(5, "agent.decision", {
        turn_id: TURN_2,
        decision: { tool: "classify", args: { size: "small", reason: "late-bigger" } },
        usage: { input_tokens: 400, output_tokens: 300 },
      }),
    ];
    const gvB = createStoreGoalView({
      events: { listByGoal: async () => eventsB },
      artifacts: { getArtifact: async () => null },
      tenant_id: "t1",
    });
    const snapB = await gvB.getGoal(GOAL_A, new AbortController().signal);
    expect(snapB.spent.tokens).toBe(700);

    // Case C: duplicate settlement for same turn_id (40 twice) -> stays 40 (not 80).
    const eventsC: EventEnvelope[] = [
      makeGoalReceivedEv(),
      makeEv(2, "agent.turn.started", { turn_id: TURN_3, phase: "classify", reserved_tokens: 1000 }),
      makeEv(3, "agent.decision", {
        turn_id: TURN_3,
        decision: { tool: "classify", args: { size: "small", reason: "ok" } },
        usage: { input_tokens: 30, output_tokens: 10 },
      }),
      makeEv(4, "agent.decision", {
        turn_id: TURN_3,
        decision: { tool: "classify", args: { size: "small", reason: "dup" } },
        usage: { input_tokens: 30, output_tokens: 10 },
      }),
    ];
    const gvC = createStoreGoalView({
      events: { listByGoal: async () => eventsC },
      artifacts: { getArtifact: async () => null },
      tenant_id: "t1",
    });
    const snapC = await gvC.getGoal(GOAL_A, new AbortController().signal);
    expect(snapC.spent.tokens).toBe(40);
  });
});

describe("R2-06 (A1#6/A2-C2): AgentRuntimeFactory.exampleConfig('scripted') loads a deliverable script resource", () => {
  it("completes create() -> start() -> dispose() for scripted exampleConfig without skipping", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const cfg = AgentRuntimeFactory.exampleConfig("scripted");
    const created = AgentRuntimeFactory.create("scripted", cfg);
    await created.start();
    await created.dispose();
  });
});

describe("R2-09 (A2-C3) & R2-IMP-03: scripted factory rejects public createProvider and requires explicit origin='fixture'", () => {
  it("rejects createProvider in AgentRuntimeFactory('scripted') config", () => {
    vi.stubEnv("NODE_ENV", "test");
    const baseCfg = AgentRuntimeFactory.exampleConfig("scripted") as Record<string, unknown>;
    expect(() =>
      AgentRuntimeFactory.create("scripted", {
        ...baseCfg,
        createProvider: () => {
          throw new Error("should never be accepted");
        },
      }),
    ).toThrow(/createProvider/);
  });

  it("refuses fixture script lookup when target.origin is omitted (must explicitly be 'fixture')", async () => {
    const repo = makeTempDir();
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
            { steps: [{ tool_calls: [{ name: "classify", arguments: { size: "small", reason: "ok" } }] }] },
          ],
        },
      }),
    );
    writeFileSync(join(fixtureDir, "mocks", "s1.json"), JSON.stringify({ mode: "noop" }));
    const manifestPath = join(fixtureDir, "cimedic.json");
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
            description: "origin check",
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
    writeFileSync(manifestPath, manifestText);
    const sha = createHash("sha256").update(manifestText).digest("hex");
    writeFileSync(
      join(fixturesRoot, "TRUSTED.lock"),
      `${JSON.stringify(
        {
          entries: [
            {
              name: "fix-math",
              manifest_sha256: sha,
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

    const created = createScriptedAgentRuntime({
      trusted_lock: createFileTrustedLockReader(fixturesRoot, repo),
      turnIndex: {
        countTurnsStartedBefore: async () => 0,
        // Intentionally omit origin!
        targetOf: async () => ({ fixture: "fix-math", scenario: "s1" }),
      },
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
    });
    await created.start();
    const res = await created.runtime.runTurn({
      ...makeTurnReq({ turn_id: TURN_1 }),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await created.dispose();

    expect(res).toEqual({
      kind: "failed",
      failure: "llm_unavailable",
      detail: "script_exhausted",
      invalid_args_preview: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    });
  });

  it("contains hanging/throwing provider.start() and throwing provider.dispose() within turn abort and error boundaries", async () => {
    const dir = makeTempDir();
    const scriptPath = join(dir, "script.json");
    writeFileSync(
      scriptPath,
      JSON.stringify({
        script_version: 1,
        phases: {
          classify: [
            { steps: [{ tool_calls: [{ name: "classify", arguments: { size: "small", reason: "ok" } }] }] },
          ],
        },
      }),
    );
    const baseCfg = {
      script_path: scriptPath,
      turnIndex: {
        countTurnsStartedBefore: async () => 0,
        targetOf: async () => ({ origin: "fixture" as const, fixture: "fix-math", scenario: "s1" }),
      },
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
    };

    // 1. Hanging provider.start() aborts in < 250ms on kill
    const hanging = createScriptedAgentRuntimeInternal(baseCfg, (cfg) => {
      const inner = createScriptedProvider(cfg);
      return {
        provider: inner.provider,
        async start() {
          await new Promise((r) => setTimeout(r, 1500));
        },
        dispose: () => inner.dispose(),
      };
    });
    await hanging.start();
    const ac = new AbortController();
    const t0 = performance.now();
    setTimeout(() => ac.abort("kill"), 25);
    const resHang = await hanging.runtime.runTurn({
      ...makeTurnReq({ turn_id: TURN_1 }),
      signal: ac.signal,
      onEvent: async () => {},
    });
    expect(performance.now() - t0).toBeLessThan(250);
    expect(resHang).toEqual({
      kind: "aborted",
      abort_reason: "kill",
      usage: { input_tokens: 0, output_tokens: 0 },
    });
    await hanging.dispose();

    // 2. Rejecting provider.start() returns adapter_internal_error (no rejection)
    const startThrows = createScriptedAgentRuntimeInternal(baseCfg, (cfg) => {
      const inner = createScriptedProvider(cfg);
      return {
        provider: inner.provider,
        async start() {
          throw new Error("start boom");
        },
        dispose: () => inner.dispose(),
      };
    });
    await startThrows.start();
    const resStartErr = await startThrows.runtime.runTurn({
      ...makeTurnReq({ turn_id: TURN_2 }),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    expect(resStartErr).toEqual({
      kind: "failed",
      failure: "llm_unavailable",
      detail: "adapter_internal_error",
      invalid_args_preview: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    });
    await startThrows.dispose();

    // 3. Throwing provider.dispose() never rejects runTurn
    const disposeThrows = createScriptedAgentRuntimeInternal(baseCfg, (cfg) => {
      const inner = createScriptedProvider(cfg);
      return {
        provider: inner.provider,
        start: () => inner.start(),
        async dispose() {
          await inner.dispose();
          throw new Error("dispose boom");
        },
      };
    });
    await disposeThrows.start();
    const resDispErr = await disposeThrows.runtime.runTurn({
      ...makeTurnReq({ turn_id: TURN_3 }),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    expect(resDispErr.kind).toBe("decision");
    await disposeThrows.dispose();
  });
});

describe("R2-IMP-01 (A2-Imp#4): unadvertised decision tool calls count as refused decisions", () => {
  it("ends with invalid_decision/invalid_arguments when step limit is exhausted after calling an unadvertised decision tool", async () => {
    const provider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r2-imp-01-unadvertised",
      model: "claude",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 2048,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 60000,
      requiresApiKey: false,
      async countInputTokens() {
        return { ok: true, input_tokens: 40 };
      },
      async stream() {
        return {
          ok: true,
          text: "",
          tool_calls: [
            {
              id: "c1",
              name: "dispatch",
              raw_arguments: { objective: "do work", scope_globs: ["src/**"] },
            },
          ],
          usage: { input_tokens: 40, output_tokens: 8 },
          stop_reason: "tool_use",
        };
      },
    };

    const rt = createPiAgentRuntime({
      provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      max_steps: 2,
    });

    const res = await rt.runTurn({
      ...makeTurnReq({ turn_id: TURN_1, allowed_tools: ["classify", "stop"] }),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });

    expect(res).toMatchObject({
      kind: "failed",
      failure: "invalid_decision",
      detail: "invalid_arguments",
    });
    if (res.kind === "failed") {
      expect(res.invalid_args_preview).not.toBeNull();
    }
  });
});
