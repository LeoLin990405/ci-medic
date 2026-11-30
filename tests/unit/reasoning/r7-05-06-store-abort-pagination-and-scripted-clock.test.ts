import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  ReasoningAbortError,
  createFileTrustedLockReader,
  createStoreGoalView,
  createStoreTurnIndex,
  type ArtifactStorePort,
  type BuiltContext,
  type EventEnvelope,
  type EventStorePort,
  type GoalView,
  type Logger,
  type MonotonicClock,
  type TurnRequest,
} from "../../../src/reasoning/index.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const ART_SHA = "a".repeat(64);

function turnId(n: number): string {
  return `turn_01ARZ3NDEKTSV4RRFFQ69GA${String(n).padStart(2, "0")}`;
}

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "c5-r7-b3-"));
  tempDirs.push(dir);
  return dir;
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

function makeTurnReq(idNum: number, overrides: Partial<TurnRequest> = {}): TurnRequest {
  return {
    goal_id: GOAL_A,
    turn_id: turnId(idNum),
    phase: "classify",
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: ["classify", "stop"],
    context: makeContext(),
    budget_remaining_tokens: 100000,
    deadline_ms: 2000,
    ...overrides,
  };
}

function makePageOf500Events(): EventEnvelope[] {
  const items: EventEnvelope[] = [];
  for (let seq = 1; seq <= 500; seq += 1) {
    items.push({
      event_id: `ev_${String(seq).padStart(4, "0")}`,
      tenant_id: "default",
      goal_id: GOAL_A,
      goal_seq: seq,
      ts: "2026-11-28T00:00:00Z",
      type: seq === 1 ? "goal.received" : "note",
      v: 1,
      actor: "system",
      payload:
        seq === 1
          ? {
              target: { origin: "fixture", fixture: "fix-math", scenario: "s1" },
              objective: "fix bug",
              allowed_scope: ["src/**"],
              evidence: [`artifact:${ART_SHA}`],
              budget: { max_tokens: 100000, max_agent_turns: 5, max_worker_runs: 2, max_wall_clock_s: 300 },
            }
          : { seq },
    });
  }
  return items;
}

describe("R7-05 (A2-C5): check signal.aborted before and immediately after every await in store-view/index.ts", () => {
  it("stops background readEvents pagination immediately after abort even when the underlying port ignores AbortSignal and resolves a full 500-item page late", async () => {
    let readEventsCalls = 0;
    let resolvePage1!: (items: EventEnvelope[]) => void;
    const page1Promise = new Promise<EventEnvelope[]>((resolve) => {
      resolvePage1 = resolve;
    });

    // Cancel-ignoring tenant-bound EventStorePort implementing ONLY paginated readEvents
    const eventsPort: EventStorePort & { bound_tenant_id?: string } = {
      bound_tenant_id: "default",
      async readEvents(_goalId, _afterSeq, _limit) {
        readEventsCalls += 1;
        if (readEventsCalls === 1) {
          return page1Promise;
        }
        return [];
      },
    };
    const artifactsPort: ArtifactStorePort = {
      async getArtifact() {
        return null;
      },
    };

    const view = createStoreGoalView({
      tenant_id: "default",
      events: eventsPort,
      artifacts: artifactsPort,
    });

    const ac = new AbortController();
    const pending = view.getGoal(GOAL_A, ac.signal);

    // Abort while page 1 is in-flight, then resolve page 1 late with 500 items!
    ac.abort("kill");
    await expect(pending).rejects.toThrow(ReasoningAbortError);

    resolvePage1(makePageOf500Events());
    await new Promise((r) => setTimeout(r, 40));

    // Zero post-abort page-2 queries!
    expect(readEventsCalls).toBe(1);

    // Also verify createStoreTurnIndex shares the exact same non-continuing pagination guarantee
    let idxReadEventsCalls = 0;
    let resolveIdxPage1!: (items: EventEnvelope[]) => void;
    const idxPage1Promise = new Promise<EventEnvelope[]>((resolve) => {
      resolveIdxPage1 = resolve;
    });
    const idxEventsPort: EventStorePort & { bound_tenant_id?: string } = {
      bound_tenant_id: "default",
      async readEvents() {
        idxReadEventsCalls += 1;
        if (idxReadEventsCalls === 1) return idxPage1Promise;
        return [];
      },
    };
    const turnIndex = createStoreTurnIndex({
      tenant_id: "default",
      events: idxEventsPort,
    });
    const acIdx = new AbortController();
    const pendingIdx = turnIndex.targetOf(GOAL_A, acIdx.signal);
    acIdx.abort("kill");
    await expect(pendingIdx).rejects.toThrow(ReasoningAbortError);
    resolveIdxPage1(makePageOf500Events());
    await new Promise((r) => setTimeout(r, 40));
    expect(idxReadEventsCalls).toBe(1);
  });

  it("never starts getArtifact after loadEvents aborts inside readPointer", async () => {
    let artifactCalls = 0;
    let resolveList!: (items: EventEnvelope[]) => void;
    const listPromise = new Promise<EventEnvelope[]>((resolve) => {
      resolveList = resolve;
    });

    const view = createStoreGoalView({
      tenant_id: "default",
      events: {
        async listByGoal() {
          return listPromise;
        },
      },
      artifacts: {
        async getArtifact() {
          artifactCalls += 1;
          return "hello\n";
        },
      },
    });

    const ac = new AbortController();
    const pending = view.readPointer(GOAL_A, `artifact:${ART_SHA}`, ac.signal);
    ac.abort("kill");
    await expect(pending).rejects.toThrow(ReasoningAbortError);

    resolveList(makePageOf500Events().slice(0, 1));
    await new Promise((r) => setTimeout(r, 30));
    expect(artifactCalls).toBe(0);
  });
});

describe("R7-06 (A2-C6): check clock.now() >= deadlineAt and signal.aborted after every async lookup and before all returns in scripted.ts", () => {
  it("returns aborted(turn_timeout) with zero countTurnsStartedBefore calls when monotonic clock reaches 2001ms inside targetOf (both missing script and lookup error) or inside countTurnsStartedBefore", async () => {
    const repo = makeTempDir();
    const fixturesRoot = join(repo, "fixtures");
    const fixtureDir = join(fixturesRoot, "fix-math");
    mkdirSync(join(fixtureDir, "scripts"), { recursive: true });
    mkdirSync(join(fixtureDir, "mocks"), { recursive: true });
    const baseCommit = "a".repeat(40);
    const baseTree = "b".repeat(40);
    const manifestPath = join(fixtureDir, "cimedic.json");
    const scriptPath = join(fixtureDir, "scripts", "s1.json");
    const scriptText = JSON.stringify({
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
    });
    writeFileSync(scriptPath, scriptText);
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
            description: "clock scenario",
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

    const trustedLock = createFileTrustedLockReader(fixturesRoot, repo);

    // Case 1: targetOf advances clock to 2001ms and returns external/no-script -> MUST abort(turn_timeout), NOT script_exhausted!
    let now1 = 0;
    const clock1: MonotonicClock = { now: () => now1 };
    let countBeforeCalls1 = 0;
    const rt1 = AgentRuntimeFactory.create("scripted", {
      trusted_lock: trustedLock,
      turnIndex: {
        async targetOf() {
          now1 = 2001;
          return { origin: "external", fixture: "none", scenario: null };
        },
        async countTurnsStartedBefore() {
          countBeforeCalls1 += 1;
          return 0;
        },
      },
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      clock: clock1,
    });
    await rt1.start();

    const res1 = await rt1.runtime.runTurn({
      ...makeTurnReq(1, { deadline_ms: 2000 }),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rt1.dispose();

    expect(countBeforeCalls1).toBe(0);
    expect(res1).toEqual({
      kind: "aborted",
      abort_reason: "turn_timeout",
      usage: { input_tokens: 0, output_tokens: 0 },
    });

    // Case 2: targetOf advances clock to 2001ms and rejects -> MUST abort(turn_timeout), NOT script_exhausted!
    let now2 = 0;
    const clock2: MonotonicClock = { now: () => now2 };
    let countBeforeCalls2 = 0;
    const rt2 = AgentRuntimeFactory.create("scripted", {
      trusted_lock: trustedLock,
      turnIndex: {
        async targetOf() {
          now2 = 2001;
          throw new Error("store failure after deadline");
        },
        async countTurnsStartedBefore() {
          countBeforeCalls2 += 1;
          return 0;
        },
      },
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      clock: clock2,
    });
    await rt2.start();

    const res2 = await rt2.runtime.runTurn({
      ...makeTurnReq(2, { deadline_ms: 2000 }),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rt2.dispose();

    expect(countBeforeCalls2).toBe(0);
    expect(res2).toEqual({
      kind: "aborted",
      abort_reason: "turn_timeout",
      usage: { input_tokens: 0, output_tokens: 0 },
    });

    // Case 3: targetOf returns valid fixture/scenario at now=2001 -> MUST NOT invoke countTurnsStartedBefore!
    let now3 = 0;
    const clock3: MonotonicClock = { now: () => now3 };
    let countBeforeCalls3 = 0;
    const rt3 = AgentRuntimeFactory.create("scripted", {
      trusted_lock: trustedLock,
      turnIndex: {
        async targetOf() {
          now3 = 2001;
          return { origin: "fixture", fixture: "fix-math", scenario: "s1" };
        },
        async countTurnsStartedBefore() {
          countBeforeCalls3 += 1;
          return 0;
        },
      },
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      clock: clock3,
    });
    await rt3.start();

    const res3 = await rt3.runtime.runTurn({
      ...makeTurnReq(3, { deadline_ms: 2000 }),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rt3.dispose();

    expect(countBeforeCalls3).toBe(0);
    expect(res3).toEqual({
      kind: "aborted",
      abort_reason: "turn_timeout",
      usage: { input_tokens: 0, output_tokens: 0 },
    });

    // Case 4: countTurnsStartedBefore advances clock to 2001ms and returns out-of-range index 99 -> MUST abort(turn_timeout), NOT script_exhausted!
    let now4 = 0;
    const clock4: MonotonicClock = { now: () => now4 };
    const rt4 = AgentRuntimeFactory.create("scripted", {
      script_path: scriptPath,
      turnIndex: {
        async targetOf() {
          return { origin: "fixture", fixture: "fix-math", scenario: "s1" };
        },
        async countTurnsStartedBefore() {
          now4 = 2001;
          return 99;
        },
      },
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      clock: clock4,
    });
    await rt4.start();

    const res4 = await rt4.runtime.runTurn({
      ...makeTurnReq(4, { deadline_ms: 2000 }),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rt4.dispose();

    expect(res4).toEqual({
      kind: "aborted",
      abort_reason: "turn_timeout",
      usage: { input_tokens: 0, output_tokens: 0 },
    });
  });
});
