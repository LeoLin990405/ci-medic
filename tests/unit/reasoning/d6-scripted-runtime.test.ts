import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { afterEach,
  describe,
  expect,
  it } from "vitest";
import {
  BreakerRegistry,
  createFileTrustedLockReader,
  type BuiltContext,
  type GoalView,
  type Logger,
  type MonotonicClock,
  type TrustedLockReader,
  type TurnEvent,
  type TurnIndexReader,
  type TurnRequest,
} from "../../../src/reasoning/index.js";
import {
  createScriptedAgentRuntime,
} from "../../../src/reasoning/testing.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const GOAL_B = "g_01ARZ3NDEKTSV4RRFFQ69G5FAW";
const TURN_1 = "turn_01ARZ3NDEKTSV4RRFFQ69G5FA1";
const TURN_2 = "turn_01ARZ3NDEKTSV4RRFFQ69G5FA2";
const TURN_3 = "turn_01ARZ3NDEKTSV4RRFFQ69G5FA3";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "c5-d6-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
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

function makeClock(now = 1000): MonotonicClock {
  return { now: () => now };
}

describe("D6: scripted runtime (C5-SCR-01..04)", () => {
  it("runs without any API key through real pi adapter + strict validation (C5-SCR-01a)", async () => {
    const dir = makeTempDir();
    const scriptPath = join(dir, "script.json");
    writeFileSync(
      scriptPath,
      JSON.stringify({
        script_version: 1,
        phases: {
          classify: [
            {
              steps: [
                { tool_calls: [{ name: "classify", arguments: { size: "medium", reason: "bad" } }] },
                { tool_calls: [{ name: "classify", arguments: { size: "small", reason: "ok" } }] },
              ],
            },
          ],
        },
      }),
    );

    const turnIndex: TurnIndexReader = {
      countTurnsStartedBefore: async () => 0,
      targetOf: async () => ({ origin: "fixture", fixture: "fix-math", scenario: "s1" }),
    };

    const created = createScriptedAgentRuntime({
      script_path: scriptPath,
      turnIndex,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(makeClock()),
      clock: makeClock(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      sleep: async () => {},
    });
    await created.start();

    const events: TurnEvent[] = [];
    const res = await created.runtime.runTurn({
      ...makeTurnReq(),
      signal: new AbortController().signal,
      onEvent: async (e) => {
        events.push(e);
      },
    });
    expect(res.kind).toBe("decision");
    if (res.kind === "decision") {
      expect(res.decision).toEqual({ tool: "classify", args: { size: "small", reason: "ok" } });
    }
    const step1Ret = events.find((e) => e.step === 1 && e.kind === "tool_returned");
    expect(step1Ret?.ok).toBe(false);
    await created.dispose();
  });

  it("validates scripts and TRUSTED.lock manifests in start() with exact error tokens (C5-SCR-02a)", async () => {
    const dir = makeTempDir();

    // 1. missing script -> script unreadable (no absolute path in message)
    const missingPath = join(dir, "does-not-exist.json");
    const rtMissing = createScriptedAgentRuntime({
      script_path: missingPath,
      turnIndex: {
        countTurnsStartedBefore: async () => 0,
        targetOf: async () => ({ fixture: "f", scenario: "s" }),
      },
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(makeClock()),
      clock: makeClock(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
    });
    await expect(rtMissing.start()).rejects.toThrow(/script unreadable/);
    await expect(rtMissing.start()).rejects.not.toThrow(dir);

    // 2. bad-error http_418 -> invalid script + JSON path
    const badPath = join(dir, "bad.json");
    writeFileSync(
      badPath,
      JSON.stringify({
        script_version: 1,
        phases: {
          classify: [{ steps: [{ attempts: [{ error: "http_418" }] }] }],
        },
      }),
    );
    const rtBad = createScriptedAgentRuntime({
      script_path: badPath,
      turnIndex: {
        countTurnsStartedBefore: async () => 0,
        targetOf: async () => ({ fixture: "f", scenario: "s" }),
      },
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(makeClock()),
      clock: makeClock(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
    });
    await expect(rtBad.start()).rejects.toThrow(/invalid script/);

    // 3. lock-mismatch -> script manifest mismatch
    const manifestPath = join(dir, "manifest.json");
    writeFileSync(manifestPath, '{"name":"f"}');
    const lockMismatch: TrustedLockReader = {
      resolveScenarioScript: async () => null,
      listTrustedScenarios: async () => [
        {
          fixture: "f",
          scenario: "s1",
          manifestPath,
          expectedSha256: "0".repeat(64),
          scriptPath: null,
        },
      ],
    };
    const rtLock = createScriptedAgentRuntime({
      trusted_lock: lockMismatch,
      turnIndex: {
        countTurnsStartedBefore: async () => 0,
        targetOf: async () => ({ fixture: "f", scenario: "s1" }),
      },
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(makeClock()),
      clock: makeClock(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
    });
    await expect(rtLock.start()).rejects.toThrow(/script manifest mismatch/);
  });

  it("selects entries deterministically by turn_id index, attempt mismatch, exhausted, and per-scenario lookup (C5-SCR-03a)", async () => {
    const repo = makeTempDir();
    const fixturesRoot = join(repo, "fixtures");
    const fixtureDir = join(fixturesRoot, "fix-math");
    mkdirSync(join(fixtureDir, "scripts"), { recursive: true });
    mkdirSync(join(fixtureDir, "mocks"), { recursive: true });
    const baseCommit = "a".repeat(40);
    const baseTree = "b".repeat(40);
    const manifestPath = join(fixtureDir, "cimedic.json");
    const manifestContent = `${JSON.stringify(
      {
        name: "fix-math",
        allowed_scope: ["src/**"],
        acceptance: { command_id: "unit-test", argv: ["npm", "test"], report: "tap" },
        scenarios: [
          {
            id: "x",
            prd_scenario: "PRD-S1",
            base_commit: baseCommit,
            description: "scenario x",
            flags: {
              "worker.real": false,
              "sandbox.container": false,
              "review.llm": false,
              "trigger.github": false,
              "workflow.large": false,
              "telemetry.otlp": false,
            },
            script: "scripts/x.json",
            mock: "mocks/x.json",
            expected: { state: "finished", outcome: "fixed", stop_reason: null },
          },
          {
            id: "y",
            prd_scenario: "PRD-S1",
            base_commit: baseCommit,
            description: "scenario y",
            flags: {
              "worker.real": false,
              "sandbox.container": false,
              "review.llm": false,
              "trigger.github": false,
              "workflow.large": false,
              "telemetry.otlp": false,
            },
            script: "scripts/y.json",
            mock: "mocks/y.json",
            expected: { state: "finished", outcome: "fixed", stop_reason: null },
          },
        ],
      },
      null,
      2,
    )}\n`;
    writeFileSync(manifestPath, manifestContent);
    const manifestSha = createHash("sha256").update(manifestContent).digest("hex");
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
                  id: "x",
                  base_commit: baseCommit,
                  base_tree: baseTree,
                  trusted_trees: [],
                  expected: { [baseTree]: { ids_sha256: "c".repeat(64), all_ok: true } },
                },
                {
                  id: "y",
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

    const scriptX = join(fixtureDir, "scripts", "x.json");
    writeFileSync(
      scriptX,
      JSON.stringify({
        script_version: 1,
        phases: {
          classify: [
            { attempt: 1, steps: [{ tool_calls: [{ name: "classify", arguments: { size: "small", reason: "first" } }] }] },
            { attempt: 2, steps: [{ tool_calls: [{ name: "classify", arguments: { size: "large", reason: "second" } }] }] },
          ],
          dispatch: [
            { attempt: 2, steps: [{ tool_calls: [{ name: "stop", arguments: { reason_code: "bad_input", summary: "x" } }] }] },
          ],
        },
      }),
    );
    writeFileSync(join(fixtureDir, "mocks", "x.json"), JSON.stringify({ mode: "noop" }));

    const scriptY = join(fixtureDir, "scripts", "y.json");
    writeFileSync(
      scriptY,
      JSON.stringify({
        script_version: 1,
        phases: {
          classify: [
            { steps: [{ tool_calls: [{ name: "classify", arguments: { size: "large", reason: "from-y" } }] }] },
          ],
        },
      }),
    );
    writeFileSync(join(fixtureDir, "mocks", "y.json"), JSON.stringify({ mode: "noop" }));

    const trustedLock = createFileTrustedLockReader(fixturesRoot, repo);

    const indexByTurn: Record<string, number> = { [TURN_1]: 0, [TURN_2]: 1 };
    const turnIndex: TurnIndexReader = {
      countTurnsStartedBefore: async (_g, _p, turn_id) => indexByTurn[turn_id] ?? 0,
      targetOf: async (goal_id) =>
        goal_id === GOAL_A
          ? { origin: "fixture", fixture: "fix-math", scenario: "x" }
          : goal_id === GOAL_B
            ? { origin: "fixture", fixture: "fix-math", scenario: "y" }
            : { origin: "fixture", fixture: "fix-math", scenario: "none" },
    };

    const created = createScriptedAgentRuntime({
      trusted_lock: trustedLock,
      turnIndex,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(makeClock()),
      clock: makeClock(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      sleep: async () => {},
    });
    await created.start();

    // T1 (index 0) & T2 (index 1) select entry 0 and 1 independently
    const [r1, r2] = await Promise.all([
      created.runtime.runTurn({ ...makeTurnReq({ goal_id: GOAL_A, turn_id: TURN_1, attempt: 1 }), signal: new AbortController().signal, onEvent: async () => {} }),
      created.runtime.runTurn({ ...makeTurnReq({ goal_id: GOAL_A, turn_id: TURN_2, attempt: 2 }), signal: new AbortController().signal, onEvent: async () => {} }),
    ]);
    expect(r1.kind === "decision" && r1.decision.tool === "classify" && r1.decision.args.size).toBe("small");
    expect(r2.kind === "decision" && r2.decision.tool === "classify" && r2.decision.args.size).toBe("large");

    // by-scenario: Goal B points to y -> classify(large, from-y)
    const rY = await created.runtime.runTurn({
      ...makeTurnReq({ goal_id: GOAL_B, turn_id: TURN_3, attempt: 1 }),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    expect(rY.kind === "decision" && rY.decision.tool === "classify" && rY.decision.args.reason).toBe("from-y");

    // attempt mismatch (dispatch entry requires attempt 2, request sends attempt 1)
    const rMismatch = await created.runtime.runTurn({
      ...makeTurnReq({ goal_id: GOAL_A, turn_id: TURN_1, phase: "dispatch", attempt: 1, allowed_tools: ["dispatch", "stop"] }),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    expect(rMismatch).toMatchObject({ kind: "failed", failure: "llm_unavailable", detail: "script_mismatch" });

    // exhausted phase (replan has no entries)
    const rExh = await created.runtime.runTurn({
      ...makeTurnReq({ goal_id: GOAL_A, turn_id: TURN_1, phase: "plan", allowed_tools: ["submit_plan", "stop"] }),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    expect(rExh).toMatchObject({ kind: "failed", failure: "llm_unavailable", detail: "script_exhausted" });
    await created.dispose();
  });

  it("drives real retry, usage, delay_ms, and provider_down -> circuit_open via shared BreakerRegistry (C5-SCR-04a)", async () => {
    const dir = makeTempDir();
    const downScript = join(dir, "down.json");
    writeFileSync(
      downScript,
      JSON.stringify({
        script_version: 1,
        provider_down: true,
        phases: {
          classify: [
            { steps: [{ tool_calls: [{ name: "classify", arguments: { size: "small", reason: "ok" } }] }] },
          ],
        },
      }),
    );

    const clock = makeClock(1000);
    const breakers = new BreakerRegistry(clock);
    const created = createScriptedAgentRuntime({
      script_path: downScript,
      turnIndex: {
        countTurnsStartedBefore: async () => 0,
        targetOf: async () => ({ origin: "fixture", fixture: "fix-math", scenario: "s1" }),
      },
      goalView: makeGoalView(),
      breakers,
      clock,
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      sleep: async () => {},
    });
    await created.start();

    // Turn 1: 4 x 503 -> retries_exhausted (breaker count = 4)
    const r1 = await created.runtime.runTurn({ ...makeTurnReq({ turn_id: TURN_1 }), signal: new AbortController().signal, onEvent: async () => {} });
    expect(r1).toMatchObject({ kind: "failed", failure: "llm_unavailable", detail: "retries_exhausted" });

    // Turn 2: 1 x 503 -> 5th failure opens breaker -> circuit_open immediately
    const r2 = await created.runtime.runTurn({ ...makeTurnReq({ turn_id: TURN_2 }), signal: new AbortController().signal, onEvent: async () => {} });
    expect(r2).toMatchObject({ kind: "failed", failure: "llm_unavailable", detail: "circuit_open" });

    // Turn 3: short-circuits with circuit_open & usage (0, 0)
    const r3 = await created.runtime.runTurn({ ...makeTurnReq({ turn_id: TURN_3 }), signal: new AbortController().signal, onEvent: async () => {} });
    expect(r3).toEqual({
      kind: "failed",
      failure: "llm_unavailable",
      detail: "circuit_open",
      invalid_args_preview: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    });
    await created.dispose();
  });
});
