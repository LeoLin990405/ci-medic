import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  type BuiltContext,
  type GoalView,
  type LLMProvider,
  type LLMRequestPayload,
  type Logger,
  type MonotonicClock,
  type SecretProvider,
  type TurnEvent,
  type TurnRequest,
} from "../../../src/reasoning/index.js";
import { stampPointerOwnership } from "./helpers/ownership-fakes.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const PTR_A = `artifact:${"c".repeat(64)}`;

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

function makeTurnReq(turnSuffix: string): TurnRequest {
  const context: BuiltContext = {
    prompt_version: "p1",
    system: "SYS",
    user: "ordinary prompt",
  };
  return {
    goal_id: GOAL_A,
    turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${turnSuffix}`,
    phase: "dispatch",
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: ["stop"],
    context,
    budget_remaining_tokens: 100000,
    deadline_ms: 10_000,
  };
}

function escapeHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function makeDeferred<T = void>(): {
  promise: Promise<T>;
  resolve: (v: T) => void;
} {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("R28-02 (A1 C2 + A2 C1): refresh SecretProvider before emitting tool_returned.preview after async GoalView read", () => {
  it("re-reads SecretProvider and scrubs tool_returned.preview + step-2 LLM payloads on count-changing rotation while GoalView is suspended", async () => {
    const initialSecret = "INIT_SECRET_ALPHA_0001";
    const rotatedSecret = `ROT<ADD&NEW>"VAL_0002`;
    const escapedRotated = escapeHtml(rotatedSecret);

    const goalViewEntered = makeDeferred();
    const releaseGoalView = makeDeferred();

    let activeSecrets: string[] = [initialSecret];

    const goalView: GoalView = {
      async getGoal() {
        return {
          goal_id: GOAL_A,
          tenant_id: "default",
          fixture: "fix-math",
          scenario: "s1",
          origin: "fixture",
          state: "dispatch",
          objective: "inspect",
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
      async readPointer(_goalId, pointer) {
        goalViewEntered.resolve();
        await releaseGoalView.promise;
        return stampPointerOwnership(
          {
            source: "ci_log",
            lines: [`found ${rotatedSecret} and ${initialSecret} ok`],
          },
          pointer,
          "default",
          GOAL_A,
        );
      },
      async readEvent() {
        return null;
      },
      async listEvents() {
        return [];
      },
    };

    const countedPayloads: Array<Omit<LLMRequestPayload, "max_tokens">> = [];
    const streamedPayloads: LLMRequestPayload[] = [];
    let step = 0;

    const provider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r28-02-count-change.local",
      model: "claude-test",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 2048,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 30000,
      requiresApiKey: false,
      countInputTokens: async (payload) => {
        countedPayloads.push(payload);
        return { ok: true, input_tokens: 50 };
      },
      stream: async (payload) => {
        streamedPayloads.push(payload);
        step += 1;
        if (step === 1) {
          return {
            ok: true,
            text: "",
            tool_calls: [{ id: "tc_1", name: "read_evidence", raw_arguments: { pointer: PTR_A } }],
            usage: { input_tokens: 50, output_tokens: 15 },
            usage_present: true,
            stop_reason: "tool_use",
          };
        }
        return {
          ok: true,
          text: "",
          tool_calls: [
            { id: "tc_2", name: "stop", raw_arguments: { reason_code: "bad_input", summary: "ok" } },
          ],
          usage: { input_tokens: 60, output_tokens: 12 },
          usage_present: true,
          stop_reason: "tool_use",
        };
      },
    };

    const clock: MonotonicClock = { now: () => performance.now() };
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => activeSecrets,
    };
    const rt = AgentRuntimeFactory.create("pi", {
      provider,
      goalView,
      breakers: new BreakerRegistry(clock),
      clock,
      secrets,
      logger: makeLogger(),
      max_steps: 2,
    });
    await rt.start();

    const events: TurnEvent[] = [];
    try {
      const turnPromise = rt.runtime.runTurn({
        ...makeTurnReq("82C1"),
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          events.push(ev);
        },
      });

      await goalViewEntered.promise;
      // Rotate SecretProvider (count 1 -> 2) WHILE GoalView.readPointer is suspended.
      activeSecrets = [initialSecret, rotatedSecret];
      releaseGoalView.resolve();

      const res = await turnPromise;
      expect(res.kind).toBe("decision");

      const readReturned = events.find((e) => e.kind === "tool_returned" && e.tool === "read_evidence");
      expect(readReturned).toBeDefined();
      expect(readReturned!.preview).not.toContain(rotatedSecret);
      expect(readReturned!.preview).not.toContain(escapedRotated);
      expect(readReturned!.preview).not.toContain(initialSecret);
      expect(readReturned!.preview).toContain("[REDACTED:known_secret]");

      expect(countedPayloads.length).toBe(2);
      expect(streamedPayloads.length).toBe(2);
      for (const payload of [countedPayloads[1]!, streamedPayloads[1]!]) {
        const serialized = JSON.stringify(payload);
        expect(serialized).not.toContain(rotatedSecret);
        expect(serialized).not.toContain(escapedRotated);
        expect(serialized).not.toContain(initialSecret);
        expect(serialized).toContain("[REDACTED:known_secret]");
      }
    } finally {
      await rt.dispose();
    }
  });

  it("re-reads SecretProvider and scrubs tool_returned.preview + step-2 LLM payloads on SAME-COUNT replacement rotation while GoalView is suspended", async () => {
    const oldSecret = "OLD_CREDENTIAL_SLOT_1111";
    const replacementSecret = `REP<SEC&NEW>"SLOT_2222`;
    const escapedReplacement = escapeHtml(replacementSecret);

    const goalViewEntered = makeDeferred();
    const releaseGoalView = makeDeferred();

    // Array length stays 1 -> 1 across the replacement rotation!
    let activeSecrets: string[] = [oldSecret];

    const goalView: GoalView = {
      async getGoal() {
        return {
          goal_id: GOAL_A,
          tenant_id: "default",
          fixture: "fix-math",
          scenario: "s1",
          origin: "fixture",
          state: "dispatch",
          objective: "inspect",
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
      async readPointer(_goalId, pointer) {
        goalViewEntered.resolve();
        await releaseGoalView.promise;
        return stampPointerOwnership(
          {
            source: "ci_log",
            lines: [`line: ${replacementSecret} + ${oldSecret} end`],
          },
          pointer,
          "default",
          GOAL_A,
        );
      },
      async readEvent() {
        return null;
      },
      async listEvents() {
        return [];
      },
    };

    const countedPayloads: Array<Omit<LLMRequestPayload, "max_tokens">> = [];
    const streamedPayloads: LLMRequestPayload[] = [];
    let step = 0;

    const provider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r28-02-same-count.local",
      model: "claude-test",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 2048,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 30000,
      requiresApiKey: false,
      countInputTokens: async (payload) => {
        countedPayloads.push(payload);
        return { ok: true, input_tokens: 50 };
      },
      stream: async (payload) => {
        streamedPayloads.push(payload);
        step += 1;
        if (step === 1) {
          return {
            ok: true,
            text: "",
            tool_calls: [{ id: "tc_1", name: "read_evidence", raw_arguments: { pointer: PTR_A } }],
            usage: { input_tokens: 50, output_tokens: 15 },
            usage_present: true,
            stop_reason: "tool_use",
          };
        }
        return {
          ok: true,
          text: "",
          tool_calls: [
            { id: "tc_2", name: "stop", raw_arguments: { reason_code: "bad_input", summary: "ok" } },
          ],
          usage: { input_tokens: 60, output_tokens: 12 },
          usage_present: true,
          stop_reason: "tool_use",
        };
      },
    };

    const clock: MonotonicClock = { now: () => performance.now() };
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => activeSecrets,
    };
    const rt = AgentRuntimeFactory.create("pi", {
      provider,
      goalView,
      breakers: new BreakerRegistry(clock),
      clock,
      secrets,
      logger: makeLogger(),
      max_steps: 2,
    });
    await rt.start();

    const events: TurnEvent[] = [];
    try {
      const turnPromise = rt.runtime.runTurn({
        ...makeTurnReq("82S1"),
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          events.push(ev);
        },
      });

      await goalViewEntered.promise;
      // Same-count replacement rotation (length 1 -> 1) while GoalView is suspended!
      activeSecrets = [replacementSecret];
      releaseGoalView.resolve();

      const res = await turnPromise;
      expect(res.kind).toBe("decision");

      const readReturned = events.find((e) => e.kind === "tool_returned" && e.tool === "read_evidence");
      expect(readReturned).toBeDefined();
      expect(readReturned!.preview).not.toContain(replacementSecret);
      expect(readReturned!.preview).not.toContain(escapedReplacement);
      expect(readReturned!.preview).not.toContain(oldSecret);
      expect(readReturned!.preview).toContain("[REDACTED:known_secret]");

      expect(countedPayloads.length).toBe(2);
      expect(streamedPayloads.length).toBe(2);
      for (const payload of [countedPayloads[1]!, streamedPayloads[1]!]) {
        const serialized = JSON.stringify(payload);
        expect(serialized).not.toContain(replacementSecret);
        expect(serialized).not.toContain(escapedReplacement);
        expect(serialized).not.toContain(oldSecret);
        expect(serialized).toContain("[REDACTED:known_secret]");
      }
    } finally {
      await rt.dispose();
    }
  });

  it("blocks unverified preview text and emits/propagates fixed safe error code when SecretProvider refresh fails after GoalView read", async () => {
    const unverifiedSecret = "UNVERIFIED_SECRET_BLOCK_9999";

    for (const mode of ["async_reject", "sync_throw"] as const) {
      const goalViewEntered = makeDeferred();
      const releaseGoalView = makeDeferred();
      let failRefresh = false;
      let countCalls = 0;
      let streamCalls = 0;

      const goalView: GoalView = {
        async getGoal() {
          return {
            goal_id: GOAL_A,
            tenant_id: "default",
            fixture: "fix-math",
            scenario: "s1",
            origin: "fixture",
            state: "dispatch",
            objective: "inspect",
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
        async readPointer(_goalId, pointer) {
          goalViewEntered.resolve();
          await releaseGoalView.promise;
          return stampPointerOwnership(
            {
              source: "ci_log",
              lines: [`secret-body ${unverifiedSecret} must-not-leak`],
            },
            pointer,
            "default",
            GOAL_A,
          );
        },
        async readEvent() {
          return null;
        },
        async listEvents() {
          return [];
        },
      };

      const provider: LLMProvider = {
        providerId: "anthropic",
        hostKey: `r28-02-fail-${mode}.local`,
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
          return { ok: true, input_tokens: 50 };
        },
        stream: async () => {
          streamCalls += 1;
          return {
            ok: true,
            text: "",
            tool_calls: [{ id: "tc_1", name: "read_evidence", raw_arguments: { pointer: PTR_A } }],
            usage: { input_tokens: 50, output_tokens: 15 },
            usage_present: true,
            stop_reason: "tool_use",
          };
        },
      };

      const clock: MonotonicClock = { now: () => performance.now() };
      const secrets: SecretProvider = {
        get: () => undefined,
        allValues: () => {
          if (failRefresh) {
            if (mode === "sync_throw") {
              throw new Error("vault_sync_failure");
            }
            return Promise.reject(new Error("vault_async_failure"));
          }
          return ["INIT_ONLY_00000001"];
        },
      };
      const rt = AgentRuntimeFactory.create("pi", {
        provider,
        goalView,
        breakers: new BreakerRegistry(clock),
        clock,
        secrets,
        logger: makeLogger(),
        max_steps: 2,
      });
      await rt.start();

      const events: TurnEvent[] = [];
      try {
        const turnPromise = rt.runtime.runTurn({
          ...makeTurnReq(mode === "async_reject" ? "82F1" : "82F2"),
          signal: new AbortController().signal,
          onEvent: async (ev) => {
            events.push(ev);
          },
        });

        await goalViewEntered.promise;
        failRefresh = true;
        releaseGoalView.resolve();

        const res = await turnPromise;
        expect(res.kind).toBe("failed");
        if (res.kind === "failed") {
          expect(res.failure).toBe("llm_unavailable");
          expect(res.detail).toBe("adapter_internal_error");
        }
        expect(countCalls).toBe(1);
        expect(streamCalls).toBe(1);

        const allEventJson = JSON.stringify(events);
        expect(allEventJson).not.toContain(unverifiedSecret);
        expect(allEventJson).not.toContain("secret-body");
        expect(allEventJson).not.toContain("must-not-leak");

        const returnedEvents = events.filter((e) => e.kind === "tool_returned");
        for (const ev of returnedEvents) {
          expect(ev.ok).toBe(false);
          expect(ev.preview).toBe("adapter_internal_error");
        }
      } finally {
        await rt.dispose();
      }
    }
  });
});
