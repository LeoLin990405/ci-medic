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
const PTR_A = `artifact:${"e".repeat(64)}`;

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

function makeTurnReq(
  turnSuffix: string,
  allowedTools: TurnRequest["allowed_tools"] = ["dispatch", "stop"],
): TurnRequest {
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
    allowed_tools: allowedTools,
    context,
    budget_remaining_tokens: 100000,
    deadline_ms: 10_000,
  };
}

function makeGoalView(readLines: () => Promise<string[]>): GoalView {
  return {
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
      return stampPointerOwnership(
        {
          source: "ci_log",
          lines: await readLines(),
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
}

function escapeHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

describe("R29-01 (A1 C1 + A2 C1): re-verify & re-sanitize SecretProvider snapshot across tool_called, post-async tool_returned.preview, and verdict.decision delivery", () => {
  it("refreshes SecretProvider before tool_called.preview and re-sanitizes free-text decision when rotated after batch pre-scan", async () => {
    const initialSecret = "ALPHA_BASE_TOK_1001";
    const rotatedSecret = "ZETA_FRESH_CRED_9009";
    let activeSecrets: string[] = [initialSecret];
    const events: TurnEvent[] = [];

    const provider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r29-01-post-prescan-free.local",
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
        tool_calls: [
          { id: "tc_ro", name: "read_evidence", raw_arguments: { pointer: PTR_A } },
          {
            id: "tc_stop",
            name: "stop",
            raw_arguments: {
              reason_code: "bad_input",
              summary: `observed ${rotatedSecret} during triage`,
            },
          },
        ],
        usage: { input_tokens: 50, output_tokens: 20 },
        usage_present: true,
        stop_reason: "tool_use",
      }),
    };

    const clock: MonotonicClock = { now: () => performance.now() };
    const rt = AgentRuntimeFactory.create("pi", {
      provider,
      goalView: makeGoalView(async () => ["plain artifact line"]),
      breakers: new BreakerRegistry(clock),
      clock,
      secrets: { get: () => undefined, allValues: () => activeSecrets },
      logger: makeLogger(),
      max_steps: 2,
    });
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("91A1"),
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          events.push(ev);
          // Rotate right after read_evidence finishes (AFTER batch pre-scan and BEFORE stop tool_called!)
          if (ev.kind === "tool_returned" && ev.tool === "read_evidence") {
            // Same-count replacement rotation (1 -> 1)!
            activeSecrets = [rotatedSecret];
          }
        },
      });

      const stopCalled = events.find((e) => e.kind === "tool_called" && e.tool === "stop");
      expect(stopCalled).toBeDefined();
      expect(stopCalled!.preview).not.toContain(rotatedSecret);
      expect(stopCalled!.preview).toContain("[REDACTED:known_secret]");

      expect(JSON.stringify(res)).not.toContain(rotatedSecret);
      expect(res.kind).toBe("decision");
      if (res.kind === "decision") {
        expect(res.decision.tool).toBe("stop");
        expect(JSON.stringify(res.decision)).not.toContain(rotatedSecret);
        expect(JSON.stringify(res.decision)).toContain("[REDACTED:known_secret]");
      }
    } finally {
      await rt.dispose();
    }
  });

  it("blocks structural decision args tainted by SecretProvider rotation during onEvent(tool_called) before tool_execution_end", async () => {
    const initialSecret = "BETA_INIT_VAL_2002";
    const rotatedStructSecret = "OMEGA_STRUCT_KEY_7777";
    let activeSecrets: string[] = [initialSecret];
    const events: TurnEvent[] = [];

    const provider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r29-01-post-prescan-struct.local",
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
        tool_calls: [
          {
            id: "tc_disp",
            name: "dispatch",
            raw_arguments: {
              objective: "fix unit test",
              scope_globs: [`src/${rotatedStructSecret}/**`],
            },
          },
        ],
        usage: { input_tokens: 50, output_tokens: 20 },
        usage_present: true,
        stop_reason: "tool_use",
      }),
    };

    const clock: MonotonicClock = { now: () => performance.now() };
    const rt = AgentRuntimeFactory.create("pi", {
      provider,
      goalView: makeGoalView(async () => ["ok"]),
      breakers: new BreakerRegistry(clock),
      clock,
      secrets: { get: () => undefined, allValues: () => activeSecrets },
      logger: makeLogger(),
      max_steps: 1,
    });
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("91B1"),
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          events.push(ev);
          // Rotate AFTER batch pre-scan and BEFORE dispatch tool_execution_end capture!
          if (ev.kind === "tool_called" && ev.tool === "dispatch") {
            activeSecrets = [initialSecret, rotatedStructSecret];
          }
        },
      });

      expect(res.kind).toBe("failed");
      expect(JSON.stringify(res)).not.toContain(rotatedStructSecret);
      const dispReturned = events.find((e) => e.kind === "tool_returned" && e.tool === "dispatch");
      expect(dispReturned).toBeDefined();
      expect(dispReturned!.ok).toBe(false);
      expect(dispReturned!.preview).not.toContain(rotatedStructSecret);
    } finally {
      await rt.dispose();
    }
  });

  it("re-verifies decision against SecretProvider right before returning to C4 (after tool_returned onEvent rotation or refresh error)", async () => {
    // Part 1: Structural taint introduced during onEvent(tool_returned) right before runtime.ts:2093 -> C4 receives 0 decision!
    {
      const initialSecret = "GAMMA_INIT_KEY_3003";
      const lateStructSecret = "SIGMA_LATE_CRED_8888";
      let activeSecrets: string[] = [initialSecret];

      const provider: LLMProvider = {
        providerId: "anthropic",
        hostKey: "r29-01-delivery-struct.local",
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
          tool_calls: [
            {
              id: "tc_disp_late",
              name: "dispatch",
              raw_arguments: {
                objective: "fix bug",
                scope_globs: [`src/${lateStructSecret}/**`],
              },
            },
          ],
          usage: { input_tokens: 50, output_tokens: 20 },
          usage_present: true,
          stop_reason: "tool_use",
        }),
      };

      const clock: MonotonicClock = { now: () => performance.now() };
      const rt = AgentRuntimeFactory.create("pi", {
        provider,
        goalView: makeGoalView(async () => ["ok"]),
        breakers: new BreakerRegistry(clock),
        clock,
        secrets: { get: () => undefined, allValues: () => activeSecrets },
        logger: makeLogger(),
        max_steps: 1,
      });
      await rt.start();
      try {
        const res = await rt.runtime.runTurn({
          ...makeTurnReq("91C1"),
          signal: new AbortController().signal,
          onEvent: async (ev) => {
            if (ev.kind === "tool_returned" && ev.tool === "dispatch") {
              activeSecrets = [initialSecret, lateStructSecret];
            }
          },
        });

        expect(res.kind).toBe("failed");
        expect(JSON.stringify(res)).not.toContain(lateStructSecret);
      } finally {
        await rt.dispose();
      }
    }

    // Part 2: Free-text taint introduced during onEvent(tool_returned) right before runtime.ts:2093 -> C4 receives 0 secret bytes!
    {
      const initialSecret = "DELTA_INIT_KEY_4004";
      const lateFreeSecret = "KAPPA_FREE_CRED_6666";
      let activeSecrets: string[] = [initialSecret];

      const provider: LLMProvider = {
        providerId: "anthropic",
        hostKey: "r29-01-delivery-free.local",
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
          tool_calls: [
            {
              id: "tc_stop_late",
              name: "stop",
              raw_arguments: {
                reason_code: "bad_input",
                summary: `contains ${lateFreeSecret} inside summary`,
              },
            },
          ],
          usage: { input_tokens: 50, output_tokens: 20 },
          usage_present: true,
          stop_reason: "tool_use",
        }),
      };

      const clock: MonotonicClock = { now: () => performance.now() };
      const rt = AgentRuntimeFactory.create("pi", {
        provider,
        goalView: makeGoalView(async () => ["ok"]),
        breakers: new BreakerRegistry(clock),
        clock,
        secrets: { get: () => undefined, allValues: () => activeSecrets },
        logger: makeLogger(),
        max_steps: 1,
      });
      await rt.start();
      try {
        const res = await rt.runtime.runTurn({
          ...makeTurnReq("91C2"),
          signal: new AbortController().signal,
          onEvent: async (ev) => {
            if (ev.kind === "tool_returned" && ev.tool === "stop") {
              activeSecrets = [lateFreeSecret];
            }
          },
        });

        expect(JSON.stringify(res)).not.toContain(lateFreeSecret);
        expect(res.kind).toBe("decision");
        if (res.kind === "decision") {
          expect(JSON.stringify(res.decision)).toContain("[REDACTED:known_secret]");
        }
      } finally {
        await rt.dispose();
      }
    }

    // Part 3: SecretProvider refresh throws right before decision delivery -> fail closed, 0 decision!
    {
      let failSecrets = false;

      const provider: LLMProvider = {
        providerId: "anthropic",
        hostKey: "r29-01-delivery-error.local",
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
          tool_calls: [
            {
              id: "tc_stop_err",
              name: "stop",
              raw_arguments: { reason_code: "bad_input", summary: "possibly sensitive payload" },
            },
          ],
          usage: { input_tokens: 50, output_tokens: 20 },
          usage_present: true,
          stop_reason: "tool_use",
        }),
      };

      const clock: MonotonicClock = { now: () => performance.now() };
      const rt = AgentRuntimeFactory.create("pi", {
        provider,
        goalView: makeGoalView(async () => ["ok"]),
        breakers: new BreakerRegistry(clock),
        clock,
        secrets: {
          get: () => undefined,
          allValues: () => {
            if (failSecrets) throw new Error("secret_provider_unavailable_at_delivery");
            return ["EPSILON_INIT_KEY_5005"];
          },
        },
        logger: makeLogger(),
        max_steps: 1,
      });
      await rt.start();
      try {
        const res = await rt.runtime.runTurn({
          ...makeTurnReq("91D1"),
          signal: new AbortController().signal,
          onEvent: async (ev) => {
            if (ev.kind === "tool_returned" && ev.tool === "stop") {
              failSecrets = true;
            }
          },
        });

        expect(res.kind).toBe("failed");
        if (res.kind === "failed") {
          expect(res.failure).toBe("llm_unavailable");
          expect(res.detail).toBe("adapter_internal_error");
        }
      } finally {
        await rt.dispose();
      }
    }
  });

  it("re-verifies SecretProvider after async tool_returned.preview sanitization and fails closed with fixed safe error if rotation does not converge", async () => {
    // Part 1: SecretProvider rotates *during* async tool_returned preview sanitization (redactPrefixStatefulAsync) ->
    // post-async re-check catches the rotation and re-sanitizes so onEvent receives 0 secret bytes!
    {
      const initialSecrets = Array.from({ length: 20 }, (_, i) => `BASE_SEED_VAL_${String(i).padStart(4, "0")}`);
      const midPreviewSecret = `MID<PREVIEW&ROT>"SECRET_4242`;
      const escapedMidPreview = escapeHtml(midPreviewSecret);

      let activeSecrets = [...initialSecrets];
      let readToolFinished = false;
      let rotatedDuringPreview = false;

      const countedPayloads: Array<Omit<LLMRequestPayload, "max_tokens">> = [];
      const streamedPayloads: LLMRequestPayload[] = [];
      let step = 0;

      const provider: LLMProvider = {
        providerId: "anthropic",
        hostKey: "r29-01-mid-preview-rotate.local",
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

      let toolEndRefreshObserved = false;
      const clock: MonotonicClock = {
        now: () => {
          if (toolEndRefreshObserved && !rotatedDuringPreview) {
            rotatedDuringPreview = true;
            activeSecrets = [...initialSecrets, midPreviewSecret];
          }
          return performance.now();
        },
      };
      const secrets: SecretProvider = {
        get: () => undefined,
        allValues: () => {
          if (readToolFinished && !toolEndRefreshObserved) {
            toolEndRefreshObserved = true;
          }
          return activeSecrets;
        },
      };

      const rt = AgentRuntimeFactory.create("pi", {
        provider,
        goalView: makeGoalView(async () => {
          readToolFinished = true;
          return [`prefix ${midPreviewSecret} suffix`];
        }),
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
          ...makeTurnReq("91P1", ["stop"]),
          signal: new AbortController().signal,
          onEvent: async (ev) => {
            events.push(ev);
          },
        });

        expect(rotatedDuringPreview).toBe(true);
        expect(res.kind).toBe("decision");

        const readReturned = events.find((e) => e.kind === "tool_returned" && e.tool === "read_evidence");
        expect(readReturned).toBeDefined();
        expect(readReturned!.preview).not.toContain(midPreviewSecret);
        expect(readReturned!.preview).not.toContain(escapedMidPreview);
        expect(readReturned!.preview).toContain("[REDACTED:known_secret]");

        expect(countedPayloads.length).toBe(2);
        expect(streamedPayloads.length).toBe(2);
        for (const payload of [countedPayloads[1]!, streamedPayloads[1]!]) {
          const serialized = JSON.stringify(payload);
          expect(serialized).not.toContain(midPreviewSecret);
          expect(serialized).not.toContain(escapedMidPreview);
          expect(serialized).toContain("[REDACTED:known_secret]");
        }
      } finally {
        await rt.dispose();
      }
    }

    // Part 2: Non-converging SecretProvider (rotates on every single refresh during tool_execution_end) ->
    // convergence cap fails closed and emits fixed safe error code ("adapter_internal_error"), 0 secret bytes!
    {
      const unverifiedBodySecret = "THRASH_UNVERIFIED_SECRET_5555";
      let thrashActive = false;
      let thrashCounter = 0;

      const provider: LLMProvider = {
        providerId: "anthropic",
        hostKey: "r29-01-preview-thrash.local",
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
          tool_calls: [{ id: "tc_1", name: "read_evidence", raw_arguments: { pointer: PTR_A } }],
          usage: { input_tokens: 50, output_tokens: 15 },
          usage_present: true,
          stop_reason: "tool_use",
        }),
      };

      const clock: MonotonicClock = { now: () => performance.now() };
      const secrets: SecretProvider = {
        get: () => undefined,
        allValues: () => {
          if (thrashActive) {
            thrashCounter += 1;
            return [`THRASH_EPOCH_VAL_${String(thrashCounter).padStart(4, "0")}`];
          }
          return ["LAMBDA_INIT_KEY_6006"];
        },
      };

      const rt = AgentRuntimeFactory.create("pi", {
        provider,
        goalView: makeGoalView(async () => {
          thrashActive = true;
          return [`sensitive-unverified ${unverifiedBodySecret} body`];
        }),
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
          ...makeTurnReq("91P2", ["stop"]),
          signal: new AbortController().signal,
          onEvent: async (ev) => {
            events.push(ev);
          },
        });

        expect(res.kind).toBe("failed");
        if (res.kind === "failed") {
          expect(res.failure).toBe("llm_unavailable");
          expect(res.detail).toBe("adapter_internal_error");
        }
        const eventsJson = JSON.stringify(events);
        expect(eventsJson).not.toContain(unverifiedBodySecret);
        expect(eventsJson).not.toContain("sensitive-unverified");
        const returned = events.find((e) => e.kind === "tool_returned" && e.tool === "read_evidence");
        expect(returned).toBeDefined();
        expect(returned!.ok).toBe(false);
        expect(returned!.preview).toBe("adapter_internal_error");
      } finally {
        await rt.dispose();
      }
    }
  });
});
