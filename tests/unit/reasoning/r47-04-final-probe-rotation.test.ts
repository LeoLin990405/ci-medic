import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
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
const SECRET = ["r47", "final", "probe", "rotate"].join("-");
const REDACTED = "[REDACTED:known_secret]";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function makeLogger(): Logger {
  const logger: Logger = { debug() {}, info() {}, warn() {}, error() {}, child() { return logger; }, flush: async () => {} };
  return logger;
}
function makeGoalView(): GoalView {
  return {
    async getGoal() {
      return { goal_id: GOAL_A, tenant_id: "default", fixture: "fix-math", scenario: "s1", origin: "fixture", state: "dispatch", objective: "o", allowed_scope: ["src/**"], evidence: [], budget: { max_tokens: 100000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 600 }, spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 } };
    },
    async listTasks() { return []; },
    async getTaskResult() { return null; },
    async readPointer() { return null; },
    async readEvent() { return null; },
    async listEvents() { return []; },
  };
}
function makeTurnReq(suffix: string, tools: TurnRequest["allowed_tools"], phase: TurnRequest["phase"]): TurnRequest {
  const context: BuiltContext = { prompt_version: "p1", system: "SYS", user: "u" };
  return { goal_id: GOAL_A, turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${suffix}`, phase, attempt: 1, awaiting_seq: 1, allowed_tools: tools, context, budget_remaining_tokens: 100000, deadline_ms: 15_000 };
}
function clock(): MonotonicClock {
  return { now: () => performance.now() };
}
function stopProvider(summary: string, invalid = false): LLMProvider {
  return {
    providerId: "anthropic",
    hostKey: "r47-04-probe.local",
    model: "claude-test",
    maxOutputTokens: 2048,
    marginPct: 10,
    marginAbs: 512,
    guardTokens: 2048,
    countTimeoutMs: 5000,
    attemptTimeoutMs: 30000,
    requiresApiKey: false,
    countInputTokens: async () => ({ ok: true, input_tokens: 10 }),
    stream: async () => ({
      ok: true,
      text: "",
      tool_calls: [{
        id: "s1",
        name: "stop",
        raw_arguments: invalid
          ? { reason_code: "bad_input", summary, extra: 42 }
          : { reason_code: "bad_input", summary },
      }],
      usage: { input_tokens: 10, output_tokens: 5 },
      usage_present: true,
      stop_reason: "tool_use",
    }),
  };
}

// Rotatable, no snapshotSync. Version stays undefined through the earlier coherence reads.
// The final allValues() probe — the one in the onEvent delivery frame — returns the stale
// empty set and only then publishes version 2. A consistent re-read sees the rotated value.
function probeRotatingSecrets(): SecretProvider {
  let version: number | undefined;
  return {
    rotatable: true,
    get: () => undefined,
    getVersion: () => version,
    allValues: () => {
      const stack = new Error().stack ?? "";
      const finalProbe = stack.includes("final-delivery-secret-coherence.ts") && stack.includes("emitEvent");
      if (finalProbe && version === undefined) {
        version = 2;
        return [];
      }
      if (version === 2) return [SECRET];
      return [];
    },
  } as SecretProvider;
}
function detailOf(res: { kind: string; detail?: string; abort_reason?: string }): string {
  if (res.kind === "failed") return res.detail ?? "";
  if (res.kind === "aborted") return res.abort_reason ?? "";
  return "";
}
function assertExactOutcome(
  res: { kind: string; detail?: string; invalid_args_preview?: string | null },
  events: TurnEvent[],
  expected: "decision" | "invalid_arguments",
): void {
  const eventsBlob = JSON.stringify(events);
  const resultBlob = JSON.stringify(res);
  expect(
    eventsBlob.includes(SECRET) || resultBlob.includes(SECRET),
    `kind=${res.kind} detail=${detailOf(res)} events=${events.length} stale probe delivered plaintext`,
  ).toBe(false);
  expect(eventsBlob, "redacted marker in events").toContain(REDACTED);
  if (expected === "decision") {
    expect(res.kind, `kind=${res.kind} detail=${detailOf(res)}`).toBe("decision");
    expect(resultBlob, "redacted marker in the Decision").toContain(REDACTED);
    return;
  }
  expect(res.kind, `kind=${res.kind} detail=${detailOf(res)}`).toBe("failed");
  if (res.kind === "failed") {
    expect(res.detail, "failure preview is invalid_arguments").toBe("invalid_arguments");
    expect(res.detail).not.toBe("adapter_internal_error");
    expect(res.invalid_args_preview ?? "", "redacted marker in the failure preview").toContain(REDACTED);
  }
}

describe("R47-04 (A2 #4): the final allValues() probe on a rotatable provider is bracketed by version reads", () => {
  it("(a) Pi: undefined/undefined then the final probe advances to 2 -> Decision and events are not the stale set", async () => {
    const events: TurnEvent[] = [];
    const rt = AgentRuntimeFactory.create("pi", {
      provider: stopProvider(`saw ${SECRET}`),
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(clock()),
      clock: clock(),
      secrets: probeRotatingSecrets(),
      logger: makeLogger(),
      max_steps: 1,
    });
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("474A", ["stop"], "dispatch"),
        signal: new AbortController().signal,
        onEvent: async (ev) => { events.push(ev); },
      });
      assertExactOutcome(res, events, "decision");
    } finally {
      await rt.dispose();
    }
  });

  it("(b) Pi: undefined/undefined then the final probe advances to 2 -> failure preview is not the stale set", async () => {
    const events: TurnEvent[] = [];
    const rt = AgentRuntimeFactory.create("pi", {
      provider: stopProvider(`saw ${SECRET}`, true),
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(clock()),
      clock: clock(),
      secrets: probeRotatingSecrets(),
      logger: makeLogger(),
      max_steps: 1,
    });
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("474B", ["stop"], "dispatch"),
        signal: new AbortController().signal,
        onEvent: async (ev) => { events.push(ev); },
      });
      assertExactOutcome(res, events, "invalid_arguments");
    } finally {
      await rt.dispose();
    }
  });

  it("(c) Scripted: undefined/undefined then the final probe advances to 2 -> result and events are not the stale set", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const events: TurnEvent[] = [];
    const rt = AgentRuntimeFactory.create("scripted", {
      script: {
        script_version: 1,
        phases: {
          classify: [{ steps: [{ tool_calls: [{ name: "classify", arguments: { size: "small", reason: `saw ${SECRET}` } }] }] }],
        },
      },
      turnIndex: {
        async targetOf() { return { origin: "fixture", fixture: "fix-math", scenario: "s1" }; },
        async countTurnsStartedBefore() { return 0; },
      },
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(clock()),
      secrets: probeRotatingSecrets(),
      logger: makeLogger(),
      clock: clock(),
    });
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("474C", ["classify", "stop"], "classify"),
        signal: new AbortController().signal,
        onEvent: async (ev) => { events.push(ev); },
      });
      assertExactOutcome(res, events, "decision");
    } finally {
      await rt.dispose();
    }
  });
});
