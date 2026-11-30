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
  type TurnResult,
} from "../../../src/reasoning/index.js";
import {
  countReply,
  isCountPath,
  providerReply,
  startRecordingServer,
  type RecordingServer,
} from "./raw-recording-server.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const KEY = ["sk", "ant", "r55", "commit", "01"].join("-");
const openServers: RecordingServer[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  Error.stackTraceLimit = 10;
  while (openServers.length > 0) {
    const s = openServers.pop()!;
    await s.close();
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
    async getGoal() {
      return {
        goal_id: GOAL_A,
        tenant_id: "default",
        fixture: "fix-math",
        scenario: "s1",
        origin: "fixture",
        state: "dispatch",
        objective: "o",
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

function makeTurnReq(suffix: string): TurnRequest {
  const context: BuiltContext = { prompt_version: "p1", system: "SYS", user: "u" };
  return {
    goal_id: GOAL_A,
    turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${suffix}`,
    phase: "dispatch",
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: ["stop"],
    context,
    budget_remaining_tokens: 100000,
    deadline_ms: 3_000,
  };
}

function detailOf(res: TurnResult): string {
  if (res.kind === "failed") return `${res.failure}/${res.detail}`;
  if (res.kind === "aborted") return res.abort_reason;
  return "";
}

/**
 * Injected clock that faults ONLY inside the COMPLETION provider's bracketed final-commit
 * boundary (`runStreamFinalCommitCheck`, AFTER authorizeWrite and BEFORE req.end()). The count
 * request's final commit (`runCountFinalCommitCheck`) is left intact so count succeeds first.
 * `busyWaitMs` burns real host monotonic time inside that sample so the 1s first-send reserve is
 * consumed while the absolute turn deadline is still ahead.
 */
function completionCommitFaultClock(busyWaitMs: number): { clock: MonotonicClock; faults: () => number } {
  let faults = 0;
  const clock: MonotonicClock = {
    now: () => {
      const stack = new Error().stack ?? "";
      if (stack.includes("runStreamFinalCommitCheck")) {
        if (busyWaitMs > 0) {
          const end = performance.now() + busyWaitMs;
          while (performance.now() < end) {
            // Busy-wait: the host send reserve burns while the event loop (and turn timer) is blocked.
          }
        }
        faults += 1;
        throw new Error("r55_completion_commit_clock_fault");
      }
      return performance.now();
    },
  };
  return { clock, faults: () => faults };
}

async function runCompletionCommitFault(input: {
  suffix: string;
  busyWaitMs: number;
}): Promise<{ res: TurnResult; server: RecordingServer; faults: number }> {
  vi.stubEnv("NODE_ENV", "test");
  Error.stackTraceLimit = 50;
  const server = await startRecordingServer((req) =>
    isCountPath(req.path)
      ? countReply(10)
      : providerReply(req, {
          tool: { name: "stop", input: { reason_code: "bad_input", summary: "ok" } },
          usage: { input: 10, output: 5 },
        }),
  );
  openServers.push(server);
  const { clock, faults } = completionCommitFaultClock(input.busyWaitMs);
  const secrets: SecretProvider = {
    get: (k) => (k === "ANTHROPIC_API_KEY" ? KEY : undefined),
    allValues: () => [KEY],
  };
  const provHandle = LLMProviderFactory.create("anthropic", {
    model: "claude-test",
    base_url: server.url,
    count_timeout_ms: 5000,
    attempt_timeout_ms: 30000,
  });
  await provHandle.start();
  const rt = AgentRuntimeFactory.create("pi", {
    provider: provHandle.provider,
    goalView: makeGoalView(),
    breakers: new BreakerRegistry(clock),
    clock,
    secrets,
    logger: makeLogger(),
    max_steps: 1,
  });
  await rt.start();
  try {
    const res = await rt.runtime.runTurn({
      ...makeTurnReq(input.suffix),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    return { res, server, faults: faults() };
  } finally {
    await rt.dispose();
    await provHandle.dispose();
  }
}

describe("R55-04: real-transport completion pre-write clock fault classification", () => {
  it("final-commit clock sample consumes the 1s reserve and throws with 0 completion wire writes -> aborted(turn_timeout)", async () => {
    const { res, server, faults } = await runCompletionCommitFault({
      suffix: "5541",
      busyWaitMs: 2_200,
    });
    expect(faults, "the injected clock must have faulted inside the completion final commit boundary").toBeGreaterThan(0);
    expect(server.counts.count, "the count request succeeded first").toBe(1);
    expect(server.counts.completion, "0 completion requests reached the server").toBe(0);
    expect(server.completionRawBytes(), "0 completion raw socket bytes written").toBe(0);
    expect(res.kind, `kind=${res.kind} detail=${detailOf(res)}`).toBe("aborted");
    if (res.kind === "aborted") {
      expect(res.abort_reason, "reserve-consuming pre-wire completion clock fault is turn_timeout, not internal_error").toBe("turn_timeout");
      expect(res.usage.input_tokens).toBe(0);
      expect(res.usage.output_tokens).toBe(0);
    }
  }, 15_000);

  it("control: final-commit clock fault with the 1s reserve intact stays adapter_internal_error with 0 completion wire writes", async () => {
    const { res, server, faults } = await runCompletionCommitFault({
      suffix: "5542",
      busyWaitMs: 0,
    });
    expect(faults, "the injected clock must have faulted inside the completion final commit boundary").toBeGreaterThan(0);
    expect(server.counts.count, "the count request succeeded first").toBe(1);
    expect(server.counts.completion, "0 completion requests reached the server").toBe(0);
    expect(server.completionRawBytes(), "0 completion raw socket bytes written").toBe(0);
    expect(res.kind, `kind=${res.kind} detail=${detailOf(res)}`).toBe("failed");
    if (res.kind === "failed") {
      expect(res.failure).toBe("llm_unavailable");
      expect(res.detail).toBe("adapter_internal_error");
      expect(res.usage.input_tokens).toBe(0);
      expect(res.usage.output_tokens).toBe(0);
    }
  }, 15_000);
});
