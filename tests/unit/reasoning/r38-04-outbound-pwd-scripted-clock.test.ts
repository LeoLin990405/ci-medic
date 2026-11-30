import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  LLMProviderFactory,
  type BuiltContext,
  type GoalView,
  type Logger,
  type MonotonicClock,
  type SecretProvider,
  type TurnRequest,
} from "../../../src/reasoning/index.js";
import {
  countReply,
  isCountPath,
  providerReply,
  startRecordingServer,
  type RecordingServer,
} from "./raw-recording-server.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const KEY = ["sk", "ant", "r38", "out", "04"].join("-");
const tempDirs: string[] = [];
const openServers: RecordingServer[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (openServers.length > 0) await openServers.pop()!.close();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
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
function makeTurnReq(suffix: string, deadlineMs = 15_000): TurnRequest {
  const context: BuiltContext = { prompt_version: "p1", system: "SYS", user: "u" };
  return { goal_id: GOAL_A, turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${suffix}`, phase: "dispatch", attempt: 1, awaiting_seq: 1, allowed_tools: ["stop"], context, budget_remaining_tokens: 100000, deadline_ms: deadlineMs };
}

describe("R38-04 (A1 #4,5 + A2 #4): outbound paired projection & scripted kill over clock throw", () => {
  it("(a) scripted: clock.now() throw after sync kill -> aborted(kill) not adapter_internal_error", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const controller = new AbortController();
    let clockCalls = 0;
    const clock: MonotonicClock = {
      now: () => {
        clockCalls += 1;
        if (clockCalls >= 3) {
          controller.abort("kill");
          throw new Error("clock_fault_after_kill");
        }
        return performance.now();
      },
    };
    const secrets: SecretProvider = { get: () => undefined, allValues: () => [] };
    const rt = AgentRuntimeFactory.create("scripted", {
      script: { script_version: 1, phases: { classify: [{ steps: [{ tool_calls: [{ name: "classify", arguments: { size: "small", reason: "ok" } }] }] }] } },
      turnIndex: { async targetOf() { return { origin: "fixture", fixture: "fix-math", scenario: "s1" }; }, async countTurnsStartedBefore() { return 0; } },
      goalView: makeGoalView(), breakers: new BreakerRegistry(clock), secrets, logger: makeLogger(), clock,
    });
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("384B", ["classify", "stop"]),
        phase: "classify",
        signal: controller.signal,
        onEvent: async () => {},
      });
      expect(res.kind).toBe("aborted");
      if (res.kind === "aborted") expect(res.abort_reason).toBe("kill");
    } finally {
      await rt.dispose();
    }
  });

  it("(b) outbound count: injected advance during c2 past deadline -> 0 bytes (paired projection)", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const server = await startRecordingServer((req) =>
      isCountPath(req.path)
        ? countReply(10)
        : providerReply(req, { tool: { name: "stop", input: { reason_code: "bad_input", summary: "ok" } }, usage: { input: 10, output: 5 } }),
    );
    openServers.push(server);
    const breakers = new BreakerRegistry(undefined, 30_000);
    let samples = 0;
    let armed = false;
    let consumed = false;
    let gets = 0;
    const clock: MonotonicClock = {
      now: () => {
        samples += 1;
        if (armed && !consumed) { consumed = true; return 1_000_000_000; }
        return 40_000 + samples * 10;
      },
    };
    const secrets: SecretProvider = {
      get: (k) => { gets += 1; if (gets >= 8) armed = true; return k === "ANTHROPIC_API_KEY" ? KEY : undefined; },
      allValues: () => [KEY],
    };
    const prov = LLMProviderFactory.create("anthropic", { model: "claude-test", base_url: server.url, count_timeout_ms: 5000, attempt_timeout_ms: 30000 });
    await prov.start();
    const rt = AgentRuntimeFactory.create("pi", {
      provider: prov.provider,
      goalView: makeGoalView(),
      breakers,
      clock,
      secrets,
      logger: makeLogger(),
      max_steps: 1,
    });
    await rt.start();
    try {
      await rt.runtime.runTurn({ ...makeTurnReq("384C", 15_000), signal: new AbortController().signal, onEvent: async () => {} });
      expect(consumed, `gets=${gets} samples=${samples}`).toBe(true);
      expect(server.counts.count).toBe(0);
      expect(server.rawSocketBytes()).toBe(0);
    } finally {
      await rt.dispose();
      await prov.dispose();
    }
  });
});