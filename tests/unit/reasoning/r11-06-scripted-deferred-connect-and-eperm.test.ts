import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  listenLoopbackOrSkip,
  listenLoopbackServer,
  type LoopbackListenTarget,
} from "./loopback-listen-helper.js";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  type BuiltContext,
  type GoalView,
  type Logger,
  type ScriptDocument,
  type Telemetry,
  type TurnIndexReader,
  type TurnRequest,
} from "../../../src/reasoning/index.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const tempDirs: string[] = [];

function writeScriptFile(doc: ScriptDocument, name: string): string {
  const dir = mkdtempSync(join(tmpdir(), "c5-r11-06-"));
  tempDirs.push(dir);
  const filePath = join(dir, `${name}.json`);
  writeFileSync(filePath, JSON.stringify(doc, null, 2), "utf8");
  return filePath;
}

function turnId(n: number): string {
  return `turn_01ARZ3NDEKTSV4RRFFQ69GR${String(n).padStart(2, "0")}`;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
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

interface RecordedSpan {
  name: string;
  attrs: Record<string, unknown>;
}

function makeTelemetry(): { telemetry: Telemetry; spans: RecordedSpan[] } {
  const spans: RecordedSpan[] = [];
  const telemetry: Telemetry = {
    startSpan(name, attrs) {
      const rec: RecordedSpan = { name, attrs: { ...(attrs ?? {}) } };
      spans.push(rec);
      return {
        setAttr(k, v) {
          rec.attrs[k] = v;
        },
        recordError() {},
        end() {},
      };
    },
    counter() {
      return { inc() {} };
    },
    histogram() {
      return { observe() {} };
    },
    flush: async () => {},
  };
  return { telemetry, spans };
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

function makeTurnIndex(): TurnIndexReader {
  return {
    async countTurnsStartedBefore() {
      return 0;
    },
    async targetOf() {
      return { origin: "fixture", fixture: "fix-math", scenario: "s1" };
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
    deadline_ms: 15_000,
    signal: new AbortController().signal,
    onEvent: async () => {},
    ...overrides,
  };
}

const SCRIPTED_BREAKER_KEY = { providerId: "scripted", hostKey: "scripted" } as const;

function openBreakerAt(breakers: BreakerRegistry, now: number): void {
  for (let i = 0; i < 5; i += 1) {
    const claimed = breakers.tryClaimSendSlot(SCRIPTED_BREAKER_KEY, now + i);
    expect(claimed.ok).toBe(true);
    if (claimed.ok) {
      breakers.recordFailure(SCRIPTED_BREAKER_KEY, claimed, "http_5xx", now + i);
    }
  }
  expect(breakers.getState(SCRIPTED_BREAKER_KEY)).toBe("open");
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("R11-06: Scripted deferred pre-send connection gate & fast listen error handling (C5-LLM-02 / C5-SCR-04 / C5-TURN-05)", () => {
  it("does not occupy half-open probe slot or pre-charge usage during a scripted delayed pre-send connection failure, while transmitted probes still hold the slot", async () => {
    let now = 100_000;
    const clock = { now: () => now };
    const breakers = new BreakerRegistry(clock);
    openBreakerAt(breakers, now);
    // Advance past 30s open cooldown so breaker is eligible for half-open probe
    now += 30_005;

    const delayedConnScript: ScriptDocument = {
      script_version: 1,
      phases: {
        classify: [
          {
            steps: [
              {
                attempts: [
                  { delay_ms: 300, error: "connection" },
                  { tool_calls: [{ name: "classify", arguments: { size: "small", reason: "never_reached" } }] },
                ],
              },
            ],
          },
        ],
      },
    };
    const fastProbeScript: ScriptDocument = {
      script_version: 1,
      phases: {
        classify: [
          {
            steps: [
              {
                tool_calls: [{ name: "classify", arguments: { size: "small", reason: "concurrent probe closed breaker" } }],
              },
            ],
          },
        ],
      },
    };

    const delayedConnPath = writeScriptFile(delayedConnScript, "delayed-conn");
    const fastProbePath = writeScriptFile(fastProbeScript, "fast-probe");

    const tel1 = makeTelemetry();
    const rt1 = AgentRuntimeFactory.create("scripted", {
      script_path: delayedConnPath,
      goalView: makeGoalView(),
      turnIndex: makeTurnIndex(),
      breakers,
      clock,
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      telemetry: tel1.telemetry,
    });
    const rt2 = AgentRuntimeFactory.create("scripted", {
      script_path: fastProbePath,
      goalView: makeGoalView(),
      turnIndex: makeTurnIndex(),
      breakers,
      clock,
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      telemetry: makeTelemetry().telemetry,
    });
    await rt1.start();
    await rt2.start();

    // 1. Start Turn 1 (delayed pre-send connection failure)
    const ac1 = new AbortController();
    const turn1Promise = rt1.runtime.runTurn(makeTurnReq(1, { signal: ac1.signal }));
    await sleepMs(40);

    // 2. While Turn 1 is waiting in pre-send connection delay, concurrent Turn 2 MUST claim half-open probe & succeed
    const res2 = await rt2.runtime.runTurn(makeTurnReq(2));
    expect(res2.kind).toBe("decision");
    expect(breakers.getState(SCRIPTED_BREAKER_KEY)).toBe("closed");

    // 3. Kill Turn 1 while still inside its pre-send connection delay -> 0 usage, 0 transmitted attempts
    ac1.abort("kill");
    const res1 = await turn1Promise;
    expect(res1.kind).toBe("aborted");
    if (res1.kind === "aborted") {
      expect(res1.abort_reason).toBe("kill");
    }
    expect(res1.usage).toEqual({ input_tokens: 0, output_tokens: 0 });
    const turn1Span = tel1.spans.find((s) => s.name === "reasoning.turn");
    expect(turn1Span?.attrs["request_attempts"]).toBe(0);
    expect(turn1Span?.attrs["logical_steps"]).toBe(0);

    await rt1.dispose();
    await rt2.dispose();

    // 4. Contrast: a transmitted delayed probe MUST hold the half-open slot, block concurrent Turn 4 with circuit_open,
    //    and retain conservative pre-charge usage if killed mid-flight.
    openBreakerAt(breakers, now);
    now += 30_005;

    const delayedProbeScript: ScriptDocument = {
      script_version: 1,
      phases: {
        classify: [
          {
            steps: [
              {
                attempts: [
                  {
                    delay_ms: 300,
                    tool_calls: [{ name: "classify", arguments: { size: "small", reason: "real probe" } }],
                  },
                ],
              },
            ],
          },
        ],
      },
    };
    const delayedProbePath = writeScriptFile(delayedProbeScript, "delayed-probe");
    const rt3 = AgentRuntimeFactory.create("scripted", {
      script_path: delayedProbePath,
      goalView: makeGoalView(),
      turnIndex: makeTurnIndex(),
      breakers,
      clock,
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      telemetry: makeTelemetry().telemetry,
    });
    const rt4 = AgentRuntimeFactory.create("scripted", {
      script_path: fastProbePath,
      goalView: makeGoalView(),
      turnIndex: makeTurnIndex(),
      breakers,
      clock,
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      telemetry: makeTelemetry().telemetry,
    });
    await rt3.start();
    await rt4.start();

    const ac3 = new AbortController();
    const turn3Promise = rt3.runtime.runTurn(makeTurnReq(3, { signal: ac3.signal }));
    await sleepMs(40);

    const res4 = await rt4.runtime.runTurn(makeTurnReq(4));
    expect(res4.kind).toBe("failed");
    if (res4.kind === "failed") {
      expect(res4.failure).toBe("llm_unavailable");
      expect(res4.detail).toBe("circuit_open");
    }

    ac3.abort("kill");
    const res3 = await turn3Promise;
    expect(res3.kind).toBe("aborted");
    expect(res3.usage.input_tokens).toBeGreaterThan(0);
    expect(res3.usage.output_tokens).toBeGreaterThan(0);
    expect(breakers.getState(SCRIPTED_BREAKER_KEY)).toBe("open");

    await rt3.dispose();
    await rt4.dispose();

    // 5. Closed-state 5 delayed connection failures still open the shared breaker (C5-LLM-02a [connection])
    const closedBreakers = new BreakerRegistry(clock);
    const fiveConnScript: ScriptDocument = {
      script_version: 1,
      phases: {
        classify: [
          {
            steps: [
              {
                attempts: [
                  { delay_ms: 2, error: "connection" },
                  { delay_ms: 2, error: "connection" },
                  { delay_ms: 2, error: "connection" },
                ],
              },
            ],
          },
        ],
      },
    };
    const fiveConnPath = writeScriptFile(fiveConnScript, "five-conn");
    const rt5 = AgentRuntimeFactory.create("scripted", {
      script_path: fiveConnPath,
      goalView: makeGoalView(),
      turnIndex: makeTurnIndex(),
      breakers: closedBreakers,
      clock,
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      telemetry: makeTelemetry().telemetry,
      sleep: async () => {},
    });
    await rt5.start();

    const r5a = await rt5.runtime.runTurn(makeTurnReq(5));
    expect(r5a.kind).toBe("failed");
    expect(r5a.usage).toEqual({ input_tokens: 0, output_tokens: 0 });
    expect(closedBreakers.getState(SCRIPTED_BREAKER_KEY)).toBe("closed");

    const r5b = await rt5.runtime.runTurn(makeTurnReq(6));
    expect(r5b.kind).toBe("failed");
    expect(r5b.usage).toEqual({ input_tokens: 0, output_tokens: 0 });
    expect(closedBreakers.getState(SCRIPTED_BREAKER_KEY)).toBe("open");

    await rt5.dispose();
  });

  it("propagates loopback listen EPERM and non-permission errors immediately via shared listenLoopbackOrSkip helper", async () => {
    // Exercise the actual shared listenLoopbackServer / listenLoopbackOrSkip helper used by r10-03-05
    const makeStubServer = (errCode: string): { target: LoopbackListenTarget; wasClosed: () => boolean } => {
      const ee = new EventEmitter();
      let closed = false;
      const target: LoopbackListenTarget = {
        once: ee.once.bind(ee) as LoopbackListenTarget["once"],
        off: ee.off.bind(ee) as LoopbackListenTarget["off"],
        listen: () => {
          queueMicrotask(() => {
            const err = new Error(`listen ${errCode}: 127.0.0.1`) as NodeJS.ErrnoException;
            err.code = errCode;
            ee.emit("error", err);
          });
        },
        close: () => {
          closed = true;
        },
      };
      return { target, wasClosed: () => closed };
    };

    const epermStub = makeStubServer("EPERM");
    const t0 = performance.now();
    await expect(listenLoopbackServer(epermStub.target)).rejects.toMatchObject({ code: "EPERM" });
    expect(performance.now() - t0).toBeLessThan(100);

    let skipped = false;
    const eaccesStub = makeStubServer("EACCES");
    await expect(
      listenLoopbackOrSkip(eaccesStub.target, () => {
        skipped = true;
        throw new Error("SKIP_SENTINEL");
      }),
    ).rejects.toThrow("SKIP_SENTINEL");
    expect(skipped).toBe(true);
    expect(eaccesStub.wasClosed()).toBe(true);

    const otherStub = makeStubServer("EADDRINUSE");
    let otherSkipped = false;
    await expect(
      listenLoopbackOrSkip(otherStub.target, () => {
        otherSkipped = true;
        throw new Error("SHOULD_NOT_SKIP");
      }),
    ).rejects.toMatchObject({ code: "EADDRINUSE" });
    expect(otherSkipped).toBe(false);
    expect(otherStub.wasClosed()).toBe(true);
  });
});
