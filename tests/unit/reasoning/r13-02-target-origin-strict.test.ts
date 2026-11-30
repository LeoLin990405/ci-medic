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
  it } from "vitest";
import {
  BreakerRegistry,
  createFileTrustedLockReader,
  createStoreGoalView,
  createStoreTurnIndex,
  type BuiltContext,
  type EventEnvelope,
  type EventStorePort,
  type GoalView,
  type Logger,
  type MonotonicClock,
  type TurnEvent,
  type TurnRequest,
} from "../../../src/reasoning/index.js";
import {
  createScriptedAgentRuntime,
} from "../../../src/reasoning/testing.js";

const GOAL_MISSING = "g_01ARZ3NDEKTSV4RRFFQ69G5FM1";
const GOAL_INVALID = "g_01ARZ3NDEKTSV4RRFFQ69G5FM2";
const GOAL_NONSTR = "g_01ARZ3NDEKTSV4RRFFQ69G5FM3";
const GOAL_VALID = "g_01ARZ3NDEKTSV4RRFFQ69G5FM4";

const TURN_1 = "turn_01ARZ3NDEKTSV4RRFFQ69G5FT1";
const TURN_2 = "turn_01ARZ3NDEKTSV4RRFFQ69G5FT2";
const TURN_3 = "turn_01ARZ3NDEKTSV4RRFFQ69G5FT3";
const TURN_4 = "turn_01ARZ3NDEKTSV4RRFFQ69G5FT4";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "c5-r13-02-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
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

function makeClock(now = 1000): MonotonicClock {
  return { now: () => now };
}

function makeGoalReceivedEvent(
  goalId: string,
  eventId: string,
  target: Record<string, unknown>,
): EventEnvelope {
  return {
    event_id: eventId,
    tenant_id: "default",
    goal_id: goalId,
    goal_seq: 1,
    ts: "2026-11-28T00:00:00.000Z",
    type: "goal.received",
    v: 1,
    actor: "trigger",
    payload: {
      objective: "fix test",
      target,
      evidence: [],
      budget: { max_tokens: 50000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 600 },
    },
  };
}

function makeGoalView(): GoalView {
  return {
    async getGoal(goal_id) {
      return {
        goal_id,
        tenant_id: "default",
        fixture: "fix-math",
        scenario: "s1",
        origin: "external",
        state: "classify",
        objective: "fix test",
        allowed_scope: ["src/**"],
        evidence: [],
        budget: { max_tokens: 50000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 600 },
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

function makeTurnReq(goal_id: string, turn_id: string): TurnRequest {
  const context: BuiltContext = {
    prompt_version: "p1",
    system: "SYS",
    user: "USR",
  };
  return {
    goal_id,
    turn_id,
    phase: "classify",
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: ["classify", "stop"],
    context,
    budget_remaining_tokens: 50000,
    deadline_ms: 30000,
  };
}

describe("R13-02 (Auditor 1 #3): strict target.origin === 'fixture' in TurnIndexReader and scripted runtime", () => {
  it("never upgrades missing or unrecognized target.origin to 'fixture' and returns script_exhausted with 0 sends", async () => {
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
            id: "s1",
            prd_scenario: "PRD-S1",
            base_commit: baseCommit,
            description: "origin strict scenario",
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
                  tool_calls: [
                    { name: "classify", arguments: { size: "small", reason: "from cached fixture script" } },
                  ],
                },
              ],
            },
          ],
        },
      }),
    );
    writeFileSync(join(fixtureDir, "mocks", "s1.json"), JSON.stringify({ mode: "noop" }));

    const trustedLock = createFileTrustedLockReader(fixturesRoot, repo);

    const stored: Record<string, EventEnvelope[]> = {
      [GOAL_MISSING]: [
        makeGoalReceivedEvent(GOAL_MISSING, "e_01ARZ3NDEKTSV4RRFFQ69G5FE1", {
          fixture: "fix-math",
          scenario: "s1",
          allowed_scope: ["src/**"],
        }),
      ],
      [GOAL_INVALID]: [
        makeGoalReceivedEvent(GOAL_INVALID, "e_01ARZ3NDEKTSV4RRFFQ69G5FE2", {
          origin: "imported-untrusted",
          fixture: "fix-math",
          scenario: "s1",
          allowed_scope: ["src/**"],
        }),
      ],
      [GOAL_NONSTR]: [
        makeGoalReceivedEvent(GOAL_NONSTR, "e_01ARZ3NDEKTSV4RRFFQ69G5FE3", {
          origin: 42,
          fixture: "fix-math",
          scenario: "s1",
          allowed_scope: ["src/**"],
        }),
      ],
      [GOAL_VALID]: [
        makeGoalReceivedEvent(GOAL_VALID, "e_01ARZ3NDEKTSV4RRFFQ69G5FE4", {
          origin: "fixture",
          fixture: "fix-math",
          scenario: "s1",
          allowed_scope: ["src/**"],
        }),
      ],
    };

    const eventsPort: EventStorePort = {
      async listByGoal(_tenant, goalId) {
        return stored[goalId] ?? [];
      },
    };

    const turnIndex = createStoreTurnIndex({
      tenant_id: "default",
      events: eventsPort,
    });
    const goalViewFromStore = createStoreGoalView({
      tenant_id: "default",
      events: eventsPort,
      artifacts: { async getArtifact() { return null; } },
      secrets: { get: () => undefined, allValues: () => [] },
    });

    // 1. Direct projection checks: missing / invalid origins MUST NOT coerce to "fixture".
    const ac = new AbortController();
    const tMissing = await turnIndex.targetOf(GOAL_MISSING, ac.signal);
    const tInvalid = await turnIndex.targetOf(GOAL_INVALID, ac.signal);
    const tNonStr = await turnIndex.targetOf(GOAL_NONSTR, ac.signal);
    const tValid = await turnIndex.targetOf(GOAL_VALID, ac.signal);

    expect(tMissing.origin).toBeUndefined();
    expect(tInvalid.origin).toBeUndefined();
    expect(tNonStr.origin).toBeUndefined();
    expect(tValid.origin).toBe("fixture");

    expect((await goalViewFromStore.getGoal(GOAL_MISSING, ac.signal)).origin).toBe("external");
    expect((await goalViewFromStore.getGoal(GOAL_INVALID, ac.signal)).origin).toBe("external");
    expect((await goalViewFromStore.getGoal(GOAL_VALID, ac.signal)).origin).toBe("fixture");

    // 2. End-to-end scripted runtime: missing / invalid origins return script_exhausted with 0 events / 0 usage.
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

    for (const [goalId, turnId] of [
      [GOAL_MISSING, TURN_1],
      [GOAL_INVALID, TURN_2],
      [GOAL_NONSTR, TURN_3],
    ] as const) {
      const events: TurnEvent[] = [];
      const res = await created.runtime.runTurn({
        ...makeTurnReq(goalId, turnId),
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          events.push(ev);
        },
      });
      expect(res.kind).toBe("failed");
      if (res.kind === "failed") {
        expect(res.failure).toBe("llm_unavailable");
        expect(res.detail).toBe("script_exhausted");
        expect(res.usage).toEqual({ input_tokens: 0, output_tokens: 0 });
      }
      expect(events).toHaveLength(0);
    }

    // Control: explicit origin="fixture" selects the cached scenario script.
    const validRes = await created.runtime.runTurn({
      ...makeTurnReq(GOAL_VALID, TURN_4),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    expect(validRes.kind).toBe("decision");
    if (validRes.kind === "decision") {
      expect(validRes.decision.tool).toBe("classify");
    }

    await created.dispose();
  });
});
