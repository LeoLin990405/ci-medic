import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  formatInvalidArgsPreview,
  formatToolCalledPreview,
  jcs,
  validateDecisionCall,
  type BuiltContext,
  type DecisionToolName,
  type GoalView,
  type LLMProvider,
  type Logger,
  type MonotonicClock,
  type SecretProvider,
  type TurnEvent,
  type TurnRequest,
} from "../../../src/reasoning/index.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const PTR_A = `artifact:${"a".repeat(64)}#L1-L20`;
const PTR_B = `artifact:${"b".repeat(64)}#L5-L30`;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function runawayGuardSignature(tool: string, argsPreview: string): string {
  return createHash("sha256").update(`${tool}\n${argsPreview}`, "utf8").digest("hex");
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

function makeGoalView(goalId: string): GoalView {
  return {
    async getGoal() {
      return {
        goal_id: goalId,
        tenant_id: "default",
        fixture: "fix-math",
        scenario: "s1",
        origin: "fixture",
        state: "verify",
        objective: "fix test",
        allowed_scope: ["src/**"],
        evidence: [PTR_A, PTR_B],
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

function makeTurnReq(
  goalId: string,
  turnSuffix: string,
  allowedTools: TurnRequest["allowed_tools"],
): TurnRequest {
  const context: BuiltContext = {
    prompt_version: "p1",
    system: "SYS",
    user: "ordinary prompt",
  };
  return {
    goal_id: goalId,
    turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${turnSuffix}`,
    phase: "verify",
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: allowedTools,
    context,
    budget_remaining_tokens: 100000,
    deadline_ms: 10_000,
  };
}

async function runSingleDecisionAndCaptureCalledPreview(
  toolName: DecisionToolName,
  rawArgs: Record<string, unknown>,
  turnSuffix: string,
  known: readonly string[] = [],
): Promise<{ resultKind: string; preview: string; signature: string }> {
  const provider: LLMProvider = {
    providerId: "anthropic",
    hostKey: `r26-03-${turnSuffix}.local`,
    model: "claude-test",
    maxOutputTokens: 2048,
    marginPct: 10,
    marginAbs: 512,
    guardTokens: 2048,
    countTimeoutMs: 5000,
    attemptTimeoutMs: 30000,
    requiresApiKey: false,
    countInputTokens: async () => ({ ok: true, input_tokens: 50 }),
    stream: async () => ({
      ok: true,
      text: "",
      tool_calls: [{ id: `tc_${turnSuffix}`, name: toolName, raw_arguments: rawArgs }],
      usage: { input_tokens: 50, output_tokens: 20 },
      usage_present: true,
      stop_reason: "tool_use",
    }),
  };

  const clock: MonotonicClock = { now: () => performance.now() };
  const secrets: SecretProvider = { get: () => undefined, allValues: () => [...known] };
  const rt = AgentRuntimeFactory.create("pi", {
    provider,
    goalView: makeGoalView(GOAL_A),
    breakers: new BreakerRegistry(clock),
    clock,
    secrets,
    logger: makeLogger(),
    max_steps: 2,
  });
  await rt.start();

  const events: TurnEvent[] = [];
  try {
    const res = await rt.runtime.runTurn({
      ...makeTurnReq(GOAL_A, turnSuffix, [toolName]),
      signal: new AbortController().signal,
      onEvent: async (ev) => {
        events.push(ev);
      },
    });
    const calledEv = events.find((e) => e.kind === "tool_called");
    expect(calledEv, "expected tool_called event").toBeDefined();
    const preview = calledEv!.preview;
    return {
      resultKind: res.kind,
      preview,
      signature: runawayGuardSignature(toolName, preview),
    };
  } finally {
    await rt.dispose();
  }
}

describe("R26-03 (A1 #3 / A2 #1): canonical RFC 8785 JCS key-order preview projection (C5-GRD-01b [key-order])", () => {
  it("emits byte-for-byte identical args_preview and runaway-guard signature for C1-valid > 8 KiB stop calls differing only in top-level key order", async () => {
    const longSummary = "S".repeat(17_500);
    const stopOrderA: Record<string, unknown> = {
      reason_code: "bad_input",
      summary: longSummary,
    };
    const stopOrderB: Record<string, unknown> = {
      summary: longSummary,
      reason_code: "bad_input",
    };

    expect(Buffer.byteLength(JSON.stringify(stopOrderA), "utf8")).toBeGreaterThan(8192);
    expect(jcs(stopOrderA)).toBe(jcs(stopOrderB));
    expect(validateDecisionCall("stop", stopOrderA, []).ok).toBe(true);
    expect(validateDecisionCall("stop", stopOrderB, []).ok).toBe(true);

    // Direct sync previews (both 8 KiB tool_called and 2 KiB invalid_args)
    const syncCalledA = formatToolCalledPreview("stop", stopOrderA, []);
    const syncCalledB = formatToolCalledPreview("stop", stopOrderB, []);
    expect(Buffer.byteLength(syncCalledA, "utf8")).toBeLessThanOrEqual(8192);
    expect(syncCalledB).toBe(syncCalledA);
    expect(runawayGuardSignature("stop", syncCalledB)).toBe(
      runawayGuardSignature("stop", syncCalledA),
    );
    expect(formatInvalidArgsPreview("stop", stopOrderB, [])).toBe(
      formatInvalidArgsPreview("stop", stopOrderA, []),
    );

    // End-to-end runTurn tool_called.preview & R25 runaway-guard signature
    const runA = await runSingleDecisionAndCaptureCalledPreview("stop", stopOrderA, "63S1");
    const runB = await runSingleDecisionAndCaptureCalledPreview("stop", stopOrderB, "63S2");
    expect(runA.resultKind).toBe("decision");
    expect(runB.resultKind).toBe("decision");
    expect(Buffer.byteLength(runA.preview, "utf8")).toBeLessThanOrEqual(8192);
    expect(runB.preview).toBe(runA.preview);
    expect(runB.signature).toBe(runA.signature);
  });

  it("emits byte-for-byte identical args_preview and runaway-guard signature for C1-valid > 8 KiB finish calls differing only in top-level key order", async () => {
    const longSummary = "F".repeat(17_500);
    const finishOrderA: Record<string, unknown> = {
      evidence: [PTR_A, PTR_B],
      outcome: "fixed",
      summary: longSummary,
    };
    const finishOrderB: Record<string, unknown> = {
      summary: longSummary,
      outcome: "fixed",
      evidence: [PTR_A, PTR_B],
    };

    expect(Buffer.byteLength(JSON.stringify(finishOrderA), "utf8")).toBeGreaterThan(8192);
    expect(jcs(finishOrderA)).toBe(jcs(finishOrderB));
    expect(validateDecisionCall("finish", finishOrderA, []).ok).toBe(true);
    expect(validateDecisionCall("finish", finishOrderB, []).ok).toBe(true);

    // Direct sync previews
    const syncCalledA = formatToolCalledPreview("finish", finishOrderA, []);
    const syncCalledB = formatToolCalledPreview("finish", finishOrderB, []);
    expect(Buffer.byteLength(syncCalledA, "utf8")).toBeLessThanOrEqual(8192);
    expect(syncCalledB).toBe(syncCalledA);
    expect(runawayGuardSignature("finish", syncCalledB)).toBe(
      runawayGuardSignature("finish", syncCalledA),
    );

    // End-to-end runTurn tool_called.preview & R25 runaway-guard signature
    const runA = await runSingleDecisionAndCaptureCalledPreview("finish", finishOrderA, "63F1");
    const runB = await runSingleDecisionAndCaptureCalledPreview("finish", finishOrderB, "63F2");
    expect(runA.resultKind).toBe("decision");
    expect(runB.resultKind).toBe("decision");
    expect(Buffer.byteLength(runA.preview, "utf8")).toBeLessThanOrEqual(8192);
    expect(runB.preview).toBe(runA.preview);
    expect(runB.signature).toBe(runA.signature);
  });

  it("emits byte-for-byte identical args_preview and runaway-guard signature for C1-valid > 8 KiB submit_plan calls differing only in nested step object key order", async () => {
    const longAcceptance = "all unit tests pass";
    const longObjective = "O".repeat(17_500);
    const planOrderA: Record<string, unknown> = {
      steps: [
        {
          acceptance: longAcceptance,
          depends_on: [],
          id: "s1",
          objective: longObjective,
          scope_globs: ["src/a.ts"],
        },
        {
          acceptance: "tests pass",
          depends_on: ["s1"],
          id: "s2",
          objective: "verify",
          scope_globs: ["src/b.ts"],
        },
      ],
    };
    const planOrderB: Record<string, unknown> = {
      steps: [
        {
          scope_globs: ["src/a.ts"],
          objective: longObjective,
          id: "s1",
          depends_on: [],
          acceptance: longAcceptance,
        },
        {
          scope_globs: ["src/b.ts"],
          objective: "verify",
          id: "s2",
          depends_on: ["s1"],
          acceptance: "tests pass",
        },
      ],
    };

    expect(Buffer.byteLength(JSON.stringify(planOrderA), "utf8")).toBeGreaterThan(8192);
    expect(jcs(planOrderA)).toBe(jcs(planOrderB));
    expect(validateDecisionCall("submit_plan", planOrderA, []).ok).toBe(true);
    expect(validateDecisionCall("submit_plan", planOrderB, []).ok).toBe(true);

    const syncCalledA = formatToolCalledPreview("submit_plan", planOrderA, []);
    const syncCalledB = formatToolCalledPreview("submit_plan", planOrderB, []);
    expect(syncCalledB).toBe(syncCalledA);
    expect(runawayGuardSignature("submit_plan", syncCalledB)).toBe(
      runawayGuardSignature("submit_plan", syncCalledA),
    );

    const runA = await runSingleDecisionAndCaptureCalledPreview("submit_plan", planOrderA, "63P1");
    const runB = await runSingleDecisionAndCaptureCalledPreview("submit_plan", planOrderB, "63P2");
    expect(runA.resultKind).toBe("decision");
    expect(runB.resultKind).toBe("decision");
    expect(Buffer.byteLength(runA.preview, "utf8")).toBeLessThanOrEqual(8192);
    expect(runB.preview).toBe(runA.preview);
    expect(runB.signature).toBe(runA.signature);
  });
});
