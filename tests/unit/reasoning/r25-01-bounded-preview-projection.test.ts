import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  formatInvalidArgsPreview,
  formatToolCalledPreview,
  projectArgsForReplay,
  type BuiltContext,
  type GoalView,
  type LLMProvider,
  type Logger,
  type MonotonicClock,
  type SecretProvider,
  type TurnEvent,
  type TurnRequest,
} from "../../../src/reasoning/index.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const GOAL_B = "g_01ARZ3NDEKTSV4RRFFQ69G5FAW";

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

function makeGoalView(goalId: string, allowedScope: string[]): GoalView {
  return {
    async getGoal() {
      return {
        goal_id: goalId,
        tenant_id: "default",
        fixture: "fix-math",
        scenario: "s1",
        origin: "fixture",
        state: "dispatch",
        objective: "fix test",
        allowed_scope: allowedScope,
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

function makeTurnReq(goalId: string, turnSuffix: string, allowedTools: TurnRequest["allowed_tools"], deadlineMs = 1500): TurnRequest {
  const context: BuiltContext = {
    prompt_version: "p1",
    system: "SYS",
    user: "ordinary prompt",
  };
  return {
    goal_id: goalId,
    turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${turnSuffix}`,
    phase: "classify",
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: allowedTools,
    context,
    budget_remaining_tokens: 100000,
    deadline_ms: deadlineMs,
  };
}

function buildOversizedDispatchArgs(count: number, secret: string): Record<string, unknown> {
  const scopeGlobs = new Array<string>(count);
  scopeGlobs[0] = `src/${secret}.ts`;
  for (let i = 1; i < count; i += 1) {
    scopeGlobs[i] = "a.ts";
  }
  return {
    objective: `fix issue with ${secret}`,
    scope_globs: scopeGlobs,
  };
}

describe("R25-01 (A1 #1): bounded O(1)-budget preview & replay projection never blocks event loop on large rejected arrays", () => {
  it("projects 120,000-element rejected dispatch.scope_globs preview & replay in < 25 ms without stalling a 10 ms event-loop timer, redacting active secrets and capping preview <= 2 KiB", async () => {
    const secret = "sk-r25-01-preview-secret-99887766";
    const hugeArgs = buildOversizedDispatchArgs(120_000, secret);

    let timerElapsedMs = -1;
    const tTimerStart = performance.now();
    const timerDone = new Promise<void>((resolve) => {
      setTimeout(() => {
        timerElapsedMs = performance.now() - tTimerStart;
        resolve();
      }, 10);
    });

    const t0 = performance.now();
    const invalidPreview = formatInvalidArgsPreview("dispatch", hugeArgs, [secret]);
    const calledPreview = formatToolCalledPreview("dispatch", hugeArgs, [secret]);
    const replayProj = projectArgsForReplay("dispatch", hugeArgs, [secret]);
    const syncMs = performance.now() - t0;

    await timerDone;

    expect(syncMs, `synchronous projection ms=${syncMs.toFixed(1)}`).toBeLessThan(25);
    expect(timerElapsedMs, `10ms timer stalled to ${timerElapsedMs.toFixed(1)}ms`).toBeLessThan(100);
    expect(Buffer.byteLength(invalidPreview, "utf8")).toBeLessThanOrEqual(2048);
    expect(Buffer.byteLength(calledPreview, "utf8")).toBeLessThanOrEqual(2048);
    expect(invalidPreview).not.toContain(secret);
    expect(calledPreview).not.toContain(secret);
    expect(invalidPreview).toContain("[omitted:");
    expect(calledPreview).toContain("[omitted:");
    expect(replayProj).toHaveProperty("_omitted");
    expect(String((replayProj as Record<string, unknown>)["_omitted"])).toMatch(/^\d+ bytes$/);
  });

  it("handles a 120,000-element rejected decision tool call inside runTurn without starving external kill, deadline timers, or a concurrent sibling turn (0 extra outbound calls, 0 decisions)", async () => {
    const secret = "sk-r25-01-turn-secret-55443322";
    const hugeArgs = buildOversizedDispatchArgs(120_000, secret);
    let largeProviderCountCalls = 0;
    let largeProviderStreamCalls = 0;
    let killTimerFiredAtMs = -1;
    let payloadDeliveredAtMs = -1;
    const ac = new AbortController();
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const largeRejectedProvider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r25-01-large.local",
      model: "claude-test",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 2048,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 30000,
      requiresApiKey: false,
      countInputTokens: async () => {
        largeProviderCountCalls += 1;
        return { ok: true, input_tokens: 45 };
      },
      stream: async () => {
        largeProviderStreamCalls += 1;
        if (largeProviderStreamCalls === 1) {
          payloadDeliveredAtMs = performance.now();
          killTimer = setTimeout(() => {
            killTimerFiredAtMs = performance.now() - payloadDeliveredAtMs;
            ac.abort("kill");
          }, 25);
        }
        return {
          ok: true,
          text: "",
          tool_calls: [{ id: "tc_huge", name: "dispatch", raw_arguments: hugeArgs }],
          usage: { input_tokens: 45, output_tokens: 12 },
          usage_present: true,
          stop_reason: "tool_use",
        };
      },
    };

    const siblingProvider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r25-01-sibling.local",
      model: "claude-test",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 2048,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 30000,
      requiresApiKey: false,
      countInputTokens: async () => ({ ok: true, input_tokens: 45 }),
      stream: async () => {
        await new Promise<void>((r) => setTimeout(r, 15));
        return {
          ok: true,
          text: "",
          tool_calls: [
            {
              id: "tc_sib",
              name: "classify",
              raw_arguments: { size: "small", reason: "sibling ran cleanly" },
            },
          ],
          usage: { input_tokens: 45, output_tokens: 12 },
          usage_present: true,
          stop_reason: "tool_use",
        };
      },
    };

    const clock: MonotonicClock = { now: () => performance.now() };
    const secrets: SecretProvider = {
      get: (k) => (k === "ANTHROPIC_API_KEY" ? secret : undefined),
      allValues: () => [secret],
    };
    const rtLarge = AgentRuntimeFactory.create("pi", {
      provider: largeRejectedProvider,
      goalView: makeGoalView(GOAL_A, ["dispatch", "stop"]),
      breakers: new BreakerRegistry(clock),
      clock,
      secrets,
      logger: makeLogger(),
      max_steps: 2,
    });
    const rtSibling = AgentRuntimeFactory.create("pi", {
      provider: siblingProvider,
      goalView: makeGoalView(GOAL_B, ["classify", "stop"]),
      breakers: new BreakerRegistry(clock),
      clock,
      secrets,
      logger: makeLogger(),
    });
    await rtLarge.start();
    await rtSibling.start();

    const events: TurnEvent[] = [];
    const t0 = performance.now();

    try {
      const [largeRes, siblingRes] = await Promise.all([
        rtLarge.runtime.runTurn({
          ...makeTurnReq(GOAL_A, "51A1", ["dispatch", "stop"], 5_000),
          signal: ac.signal,
          onEvent: async (ev, sinkSignal) => {
            events.push(ev);
            // Hold event sink briefly (abort-aware) so the 25 ms external kill timer
            // deterministically fires before step 2 while verifying zero event-loop starvation.
            await new Promise<void>((resolve) => {
              if (sinkSignal.aborted) {
                resolve();
                return;
              }
              const t = setTimeout(resolve, 120);
              sinkSignal.addEventListener(
                "abort",
                () => {
                  clearTimeout(t);
                  resolve();
                },
                { once: true },
              );
            });
          },
        }),
        rtSibling.runtime.runTurn({
          ...makeTurnReq(GOAL_B, "51B1", ["classify", "stop"], 5_000),
          signal: new AbortController().signal,
          onEvent: async () => {},
        }),
      ]);
      const elapsedMs = performance.now() - t0;

      expect(elapsedMs, `combined turn elapsed=${elapsedMs.toFixed(1)}ms`).toBeLessThan(800);
      expect(killTimerFiredAtMs, `kill timer fired at ${killTimerFiredAtMs.toFixed(1)}ms`).toBeGreaterThanOrEqual(0);
      expect(killTimerFiredAtMs, `kill timer stalled to ${killTimerFiredAtMs.toFixed(1)}ms`).toBeLessThan(400);
      expect(siblingRes.kind).toBe("decision");
      expect(largeRes.kind).toBe("aborted");
      if (largeRes.kind === "aborted") {
        expect(largeRes.abort_reason).toBe("kill");
      }
      expect(largeProviderCountCalls).toBe(1);
      expect(largeProviderStreamCalls).toBe(1);
      // Bounded preview in every emitted tool_called event (<= 8 KiB, redacted)
      for (const ev of events) {
        if (ev.kind === "tool_called") {
          expect(Buffer.byteLength(ev.preview, "utf8")).toBeLessThanOrEqual(8192);
          expect(ev.preview).not.toContain(secret);
        }
      }
      // After abort/completion, zero extra outbound calls occur.
      await new Promise<void>((r) => setTimeout(r, 30));
      expect(largeProviderCountCalls).toBe(1);
      expect(largeProviderStreamCalls).toBe(1);
    } finally {
      if (killTimer !== undefined) clearTimeout(killTimer);
      await rtLarge.dispose();
      await rtSibling.dispose();
    }
  });

  it("aborts a 120,000-element rejected decision tool call with turn_timeout promptly on deadline with strictly 1 provider call and 0 Decisions", async () => {
    const secret = "sk-r25-01-deadline-secret-11223344";
    const hugeArgs = buildOversizedDispatchArgs(120_000, secret);
    let countCalls = 0;
    let streamCalls = 0;
    let postDeadlineCalls = 0;
    let deadlineWallMs = 0;

    const provider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r25-01-deadline.local",
      model: "claude-test",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 2048,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 30000,
      requiresApiKey: false,
      countInputTokens: async () => {
        countCalls += 1;
        if (deadlineWallMs > 0 && performance.now() >= deadlineWallMs) {
          postDeadlineCalls += 1;
        }
        return { ok: true, input_tokens: 45 };
      },
      stream: async () => {
        streamCalls += 1;
        if (deadlineWallMs > 0 && performance.now() >= deadlineWallMs) {
          postDeadlineCalls += 1;
        }
        if (streamCalls === 1) {
          await new Promise<void>((r) => setTimeout(r, 1000));
        }
        return {
          ok: true,
          text: "",
          tool_calls: [{ id: "tc_huge_to", name: "dispatch", raw_arguments: hugeArgs }],
          usage: { input_tokens: 45, output_tokens: 12 },
          usage_present: true,
          stop_reason: "tool_use",
        };
      },
    };

    const clock: MonotonicClock = { now: () => performance.now() };
    const secrets: SecretProvider = {
      get: (k) => (k === "ANTHROPIC_API_KEY" ? secret : undefined),
      allValues: () => [secret],
    };
    const rt = AgentRuntimeFactory.create("pi", {
      provider,
      goalView: makeGoalView(GOAL_A, ["dispatch", "stop"]),
      breakers: new BreakerRegistry(clock),
      clock,
      secrets,
      logger: makeLogger(),
      max_steps: 2,
    });
    await rt.start();

    try {
      const startWallMs = performance.now();
      deadlineWallMs = startWallMs + 1150;
      const res = await rt.runtime.runTurn({
        ...makeTurnReq(GOAL_A, "51T1", ["dispatch", "stop"], 1150),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      const overshootMs = performance.now() - deadlineWallMs;

      expect(res.kind).toBe("aborted");
      if (res.kind === "aborted") {
        expect(res.abort_reason).toBe("turn_timeout");
      }
      expect(overshootMs, `overshoot=${overshootMs.toFixed(1)}ms`).toBeLessThan(400);
      expect(postDeadlineCalls).toBe(0);
      expect(countCalls).toBe(1);
      expect(streamCalls).toBe(1);
    } finally {
      await rt.dispose();
    }
  });
});
