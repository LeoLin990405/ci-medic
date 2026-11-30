import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  ContextBuilder,
  ReasoningAbortError,
  createStoreGoalView,
  type BuiltContext,
  type GoalSnapshot,
  type GoalView,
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
const PTR_1 = `artifact:${SHA_A}`;
const PTR_2 = `artifact:${SHA_B}`;
const SETTLE_LIMIT_MS = 1_000;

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

function makeTurnReq(suffix: string, phase: TurnRequest["phase"]): TurnRequest {
  const context: BuiltContext = { prompt_version: "p1", system: "SYS", user: "u" };
  return {
    goal_id: GOAL_A,
    turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${suffix}`,
    phase,
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: phase === "classify" ? ["classify", "stop"] : ["stop"],
    context,
    budget_remaining_tokens: 100000,
    deadline_ms: 8_000,
  };
}

function detailOf(res: TurnResult): string {
  if (res.kind === "failed") return res.detail;
  if (res.kind === "aborted") return res.abort_reason;
  return "";
}

/** Caller signal with an observer FIRST and an external stopImmediatePropagation listener SECOND. */
function stoppedCaller(): { ac: AbortController; abortObserved: () => boolean } {
  const ac = new AbortController();
  let observed = false;
  ac.signal.addEventListener(
    "abort",
    () => {
      observed = true;
    },
    { once: true },
  );
  ac.signal.addEventListener("abort", (e) => e.stopImmediatePropagation(), { once: true });
  return { ac, abortObserved: () => observed };
}

function enteredGate(): { entered: Promise<void>; enter: () => void } {
  let enter: () => void = () => {};
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  return { entered, enter };
}

async function awaitEntered(entered: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      entered,
      new Promise<void>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("hung port was never entered")), 1_000);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function settleWithinLimit<T>(pending: Promise<T>): Promise<{ value: T; elapsed: number }> {
  const abortAt = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const value = await Promise.race([
      pending,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error("kill did not settle the wait within 1000ms")),
          SETTLE_LIMIT_MS,
        );
        timer.unref?.();
      }),
    ]);
    return { value, elapsed: performance.now() - abortAt };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function drainLateResolution(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 30));
  await new Promise<void>((resolve) => {
    setTimeout(() => {
      queueMicrotask(() => resolve());
    }, 0);
  });
}

describe("R54-01: Scripted hung lookups settle on a caller kill behind stopImmediatePropagation", () => {
  it("(a) hung targetOf: aborted(kill) in < 1000ms, query signal aborted, late target starts 0 index reads", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const gate = enteredGate();
    const { ac, abortObserved } = stoppedCaller();
    let querySignal: AbortSignal | undefined;
    let lateResolve: (value: { origin: "fixture"; fixture: string; scenario: string }) => void =
      () => {};
    let indexCalls = 0;
    const eventsAfter: TurnEvent[] = [];
    const rt = AgentRuntimeFactory.create("scripted", {
      trusted_lock: {
        async listTrustedScenarios() {
          return [];
        },
      },
      turnIndex: {
        async targetOf(_goalId, signal) {
          querySignal = signal;
          // The port registers BEFORE the runtime's wait listener on the same internal signal.
          signal.addEventListener("abort", (e) => e.stopImmediatePropagation(), { once: true });
          gate.enter();
          return new Promise((resolve) => {
            lateResolve = resolve;
          });
        },
        async countTurnsStartedBefore() {
          indexCalls += 1;
          return 0;
        },
      },
      goalView: baseView(),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] } satisfies SecretProvider,
      logger: makeLogger(),
    });
    await rt.start();
    try {
      const pending = rt.runtime.runTurn({
        ...makeTurnReq("5411", "classify"),
        signal: ac.signal,
        onEvent: async (ev) => {
          if (abortObserved()) eventsAfter.push(ev);
        },
      });
      await awaitEntered(gate.entered);
      ac.abort("kill");
      const { value: res, elapsed } = await settleWithinLimit(pending);
      expect(elapsed, "caller kill must settle the hung targetOf in < 1000ms").toBeLessThan(
        SETTLE_LIMIT_MS,
      );
      expect(res.kind, `kind=${res.kind} detail=${detailOf(res)}`).toBe("aborted");
      if (res.kind === "aborted") {
        expect(res.abort_reason, "kill must not be misreported as turn_timeout").toBe("kill");
      }
      expect(querySignal?.aborted, "downstream query signal must be aborted").toBe(true);
      lateResolve({ origin: "fixture", fixture: "fix-math", scenario: "s1" });
      await drainLateResolution();
      expect(indexCalls, "late target must not start an index query").toBe(0);
      expect(eventsAfter, "0 events after the caller abort").toEqual([]);
    } finally {
      lateResolve({ origin: "fixture", fixture: "fix-math", scenario: "s1" });
      await rt.dispose();
    }
  }, 15_000);

  it("(b) hung countTurnsStartedBefore: aborted(kill) in < 1000ms, query signal aborted, late index delivers 0 events", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const gate = enteredGate();
    const { ac, abortObserved } = stoppedCaller();
    let querySignal: AbortSignal | undefined;
    let lateResolve: (value: number) => void = () => {};
    const eventsAfter: TurnEvent[] = [];
    const rt = AgentRuntimeFactory.create("scripted", {
      script: {
        script_version: 1,
        phases: {
          classify: [
            {
              steps: [
                { tool_calls: [{ name: "classify", arguments: { size: "small", reason: "ok" } }] },
              ],
            },
          ],
        },
      },
      turnIndex: {
        async targetOf() {
          return { origin: "fixture", fixture: "fix-math", scenario: "s1" };
        },
        async countTurnsStartedBefore(_goalId, _phase, _turnId, signal) {
          querySignal = signal;
          signal.addEventListener("abort", (e) => e.stopImmediatePropagation(), { once: true });
          gate.enter();
          return new Promise<number>((resolve) => {
            lateResolve = resolve;
          });
        },
      },
      goalView: baseView(),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] } satisfies SecretProvider,
      logger: makeLogger(),
    });
    await rt.start();
    try {
      const pending = rt.runtime.runTurn({
        ...makeTurnReq("5412", "classify"),
        signal: ac.signal,
        onEvent: async (ev) => {
          if (abortObserved()) eventsAfter.push(ev);
        },
      });
      await awaitEntered(gate.entered);
      ac.abort("kill");
      const { value: res, elapsed } = await settleWithinLimit(pending);
      expect(elapsed, "caller kill must settle the hung index query in < 1000ms").toBeLessThan(
        SETTLE_LIMIT_MS,
      );
      expect(res.kind, `kind=${res.kind} detail=${detailOf(res)}`).toBe("aborted");
      if (res.kind === "aborted") {
        expect(res.abort_reason).toBe("kill");
      }
      expect(querySignal?.aborted, "downstream query signal must be aborted").toBe(true);
      lateResolve(0);
      await drainLateResolution();
      expect(eventsAfter, "late index must not deliver an event").toEqual([]);
    } finally {
      lateResolve(0);
      await rt.dispose();
    }
  }, 15_000);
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

describe("R54-01: ContextBuilder.build hung pointer read settles on a caller kill behind stopImmediatePropagation", () => {
  it("(c) hung readPointer rejects AbortError in < 1000ms and the late content starts 0 subsequent reads", async () => {
    const gate = enteredGate();
    const { ac } = stoppedCaller();
    let querySignal: AbortSignal | undefined;
    let lateResolve: (value: PointerContent) => void = () => {};
    const reads: string[] = [];
    const goalView = baseView({
      async getGoal() {
        return ownedGoal({ evidence: [PTR_1, PTR_2] });
      },
      async readPointer(_goalId, pointer, signal) {
        reads.push(pointer);
        if (pointer === PTR_1) {
          querySignal = signal;
          gate.enter();
          return new Promise<PointerContent>((resolve) => {
            lateResolve = resolve;
          });
        }
        return {
          source: "ci_log",
          lines: ["second pointer body"],
          tenant_id: "default",
          goal_id: GOAL_A,
          artifact_id: SHA_B,
          sha256: SHA_B,
        } as PointerContent;
      },
    });
    const builder = new ContextBuilder({
      goalView,
      secrets: { get: () => undefined, allValues: () => [] },
      prompts: makePrompts(),
      logger: makeLogger(),
    });
    const pending = builder.build(buildArgs, ac.signal);
    await awaitEntered(gate.entered);
    ac.abort("kill");
    let caught: unknown = null;
    let elapsed = SETTLE_LIMIT_MS;
    try {
      const settled = await settleWithinLimit(
        pending.then(
          () => null,
          (err: unknown) => err,
        ),
      );
      caught = settled.value;
      elapsed = settled.elapsed;
    } catch (err) {
      caught = err;
    }
    expect(elapsed, "caller kill must reject the hung build in < 1000ms").toBeLessThan(
      SETTLE_LIMIT_MS,
    );
    expect(caught, "hung build must reject with ReasoningAbortError").toBeInstanceOf(
      ReasoningAbortError,
    );
    expect((caught as Error).name).toBe("AbortError");
    expect(querySignal?.aborted, "downstream read signal must be aborted").toBe(true);
    lateResolve({
      source: "ci_log",
      lines: ["late first pointer body"],
      tenant_id: "default",
      goal_id: GOAL_A,
      artifact_id: SHA_A,
      sha256: SHA_A,
    } as PointerContent);
    await drainLateResolution();
    expect(reads, "late content must not start a subsequent evidence read").toEqual([PTR_1]);
  }, 15_000);
});

describe("R54-01: createStoreGoalView hung store query settles on a caller kill behind stopImmediatePropagation", () => {
  it("(d) hung listByGoal rejects AbortError in < 1000ms, query signal aborted, late rows start 0 subsequent queries", async () => {
    const gate = enteredGate();
    const { ac } = stoppedCaller();
    let querySignal: AbortSignal | undefined;
    let lateResolve: (value: never[]) => void = () => {};
    let queryCalls = 0;
    let artifactCalls = 0;
    const goalView = createStoreGoalView({
      events: {
        async listByGoal(_tenantId, _goalId, opts) {
          queryCalls += 1;
          querySignal = opts?.signal;
          opts?.signal?.addEventListener("abort", (e) => e.stopImmediatePropagation(), {
            once: true,
          });
          gate.enter();
          return new Promise<never[]>((resolve) => {
            lateResolve = resolve;
          });
        },
      },
      artifacts: {
        async getArtifact() {
          artifactCalls += 1;
          return null;
        },
      },
      tenant_id: "default",
    });
    const pending = goalView.getGoal(GOAL_A, ac.signal);
    await awaitEntered(gate.entered);
    ac.abort("kill");
    let caught: unknown = null;
    let elapsed = SETTLE_LIMIT_MS;
    try {
      const settled = await settleWithinLimit(
        pending.then(
          () => null,
          (err: unknown) => err,
        ),
      );
      caught = settled.value;
      elapsed = settled.elapsed;
    } catch (err) {
      caught = err;
    }
    expect(elapsed, "caller kill must reject the hung store query in < 1000ms").toBeLessThan(
      SETTLE_LIMIT_MS,
    );
    expect(caught, "hung store query must reject with ReasoningAbortError").toBeInstanceOf(
      ReasoningAbortError,
    );
    expect(querySignal?.aborted, "downstream query signal must be aborted").toBe(true);
    lateResolve([]);
    await drainLateResolution();
    expect(queryCalls, "late rows must not start a subsequent store query").toBe(1);
    expect(artifactCalls, "late rows must not start an artifact read").toBe(0);
  }, 15_000);
});
