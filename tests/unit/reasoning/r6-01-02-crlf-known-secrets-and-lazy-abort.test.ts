import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { raceAbort } from "../../../src/reasoning/application/abort.js";
import {
  BreakerRegistry,
  ContextBuilder,
  ReasoningAbortError,
  createStoreGoalView,
  executeReadOnlyTool,
  type ArtifactStorePort,
  type EventEnvelope,
  type EventStorePort,
  type GoalView,
  type LLMProvider,
  type Logger,
  type PromptStore,
  type SecretProvider,
  type TurnEvent,
} from "../../../src/reasoning/index.js";
import { createPiAgentRuntime } from "../../../src/reasoning/testing.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const TASK_A = "t_01ARZ3NDEKTSV4RRFFQ69G5FA1";
const TURN_1 = "turn_01ARZ3NDEKTSV4RRFFQ69G5FA1";
const TURN_2 = "turn_01ARZ3NDEKTSV4RRFFQ69G5FA2";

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

function makeEv(
  seq: number,
  type: string,
  payload: Record<string, unknown>,
): EventEnvelope {
  return {
    event_id: `e_01ARZ3NDEKTSV4RRFFQ69G5E${String(seq).padStart(2, "0")}`,
    tenant_id: "default",
    goal_id: GOAL_A,
    goal_seq: seq,
    ts: `2026-11-28T00:00:${String(seq).padStart(2, "0")}.000Z`,
    type,
    v: 1,
    actor: "orchestrator",
    payload,
  };
}

describe("R6-01 (A1-#1/A2-C1): dual-alias CRLF+LF knownSecrets and CRLF PEM redaction across context, evidence, replay args, and previews", () => {
  const SECRET_PART1 = "tok_part1_r6_secret";
  const SECRET_PART2 = "tok_part2_r6_secret";
  const CRLF_KNOWN_SECRET = `${SECRET_PART1}\r\n${SECRET_PART2}`;

  it("redacts multi-line CRLF knownSecrets across objective, CI log, read_evidence (preserving line count), task_result, replay args, and args_preview", async () => {
    const ciLogRaw = `header_line\r\n${CRLF_KNOWN_SECRET}\r\ntrailer_line`;
    const evidenceRaw = [
      "line1_before",
      SECRET_PART1,
      SECRET_PART2,
      "line4_middle",
      "line5_after_secret",
    ].join("\r\n");
    // R54-02: the store verifies the raw-byte digest, so the pointers name the actual shas.
    const SHA_LOG = createHash("sha256").update(Buffer.from(ciLogRaw, "utf8")).digest("hex");
    const SHA_ART = createHash("sha256").update(Buffer.from(evidenceRaw, "utf8")).digest("hex");
    const ciLogPtr = `artifact:${SHA_LOG}`;
    const artPtr = `artifact:${SHA_ART}`;

    const events: EventEnvelope[] = [
      makeEv(1, "goal.received", {
        objective: `fix leak ${CRLF_KNOWN_SECRET} in build`,
        target: {
          kind: "local-fixture",
          origin: "fixture",
          fixture: "shop",
          scenario: "s1",
          allowed_scope: ["src/**"],
        },
        evidence: [ciLogPtr, artPtr],
        budget: { max_tokens: 200000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 600 },
      }),
      makeEv(2, "task.created", { task_id: TASK_A, role: "worker", step_id: "s1" }),
      makeEv(3, "worker.started", { task_id: TASK_A, role: "worker", step_id: "s1" }),
      makeEv(4, "worker.exited", {
        task_id: TASK_A,
        reason: "exited",
        exit_code: 0,
        summary: `worker saw ${CRLF_KNOWN_SECRET} done`,
      }),
    ];

    const eventStore: EventStorePort = {
      async listByGoal(tenant_id, goal_id) {
        return events.filter((e) => e.tenant_id === tenant_id && e.goal_id === goal_id);
      },
    };
    const artifactStore: ArtifactStorePort = {
      async getArtifact(_goal_id, sha256) {
        if (sha256 === SHA_LOG) return Buffer.from(ciLogRaw, "utf8");
        if (sha256 === SHA_ART) return Buffer.from(evidenceRaw, "utf8");
        return null;
      },
    };
    const gv = createStoreGoalView({ events: eventStore, artifacts: artifactStore, tenant_id: "default" });

    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => [CRLF_KNOWN_SECRET],
    };
    const prompts: PromptStore = {
      async load() {
        return {
          prompt_version: "p1",
          system_template: "System {{prompt_version}}\n{{allowed_tools}}",
          tool_descriptions: { classify: "classify", stop: "stop" },
        };
      },
    };

    const builder = new ContextBuilder({
      goalView: gv,
      secrets,
      prompts,
      logger: makeLogger(),
    });
    const built = await builder.build(
      {
        tenant_id: "default",
        goal_id: GOAL_A,
        phase: "classify",
        attempt: 1,
        awaiting_seq: 3,
        allowed_tools: ["classify", "stop"],
      },
      new AbortController().signal,
    );

    // 1. BuiltContext.user (objective + ci_log) must contain ZERO parts of the CRLF knownSecret
    expect(built.user).not.toContain(SECRET_PART1);
    expect(built.user).not.toContain(SECRET_PART2);

    // 2. read_evidence single-line & range queries must redact CRLF knownSecret while preserving exact line numbering (#L5)!
    const evLine2 = await executeReadOnlyTool(
      "read_evidence",
      { pointer: `${artPtr}#L2` },
      { goal_id: GOAL_A, goalView: gv, known: [CRLF_KNOWN_SECRET], logger: makeLogger() },
      new AbortController().signal,
    );
    expect(evLine2.ok).toBe(true);
    expect(evLine2.content).not.toContain(SECRET_PART1);

    const evLine3 = await executeReadOnlyTool(
      "read_evidence",
      { pointer: `${artPtr}#L3` },
      { goal_id: GOAL_A, goalView: gv, known: [CRLF_KNOWN_SECRET], logger: makeLogger() },
      new AbortController().signal,
    );
    expect(evLine3.ok).toBe(true);
    expect(evLine3.content).not.toContain(SECRET_PART2);

    const evLine5 = await executeReadOnlyTool(
      "read_evidence",
      { pointer: `${artPtr}#L5` },
      { goal_id: GOAL_A, goalView: gv, known: [CRLF_KNOWN_SECRET], logger: makeLogger() },
      new AbortController().signal,
    );
    expect(evLine5.ok).toBe(true);
    expect(evLine5.content).toContain("line5_after_secret");

    // 3. get_task_result summary must redact CRLF knownSecret
    const taskRes = await executeReadOnlyTool(
      "get_task_result",
      { task_id: TASK_A },
      { goal_id: GOAL_A, goalView: gv, known: [CRLF_KNOWN_SECRET], logger: makeLogger() },
      new AbortController().signal,
    );
    expect(taskRes.ok).toBe(true);
    expect(taskRes.content).not.toContain(SECRET_PART1);
    expect(taskRes.content).not.toContain(SECRET_PART2);

    // 4. Multi-step turn: step 1 sends CRLF knownSecret in invalid classify reason (replayed on step 2 + emitted in args_preview)
    const countPayloads: string[] = [];
    const streamPayloads: string[] = [];
    let step = 0;
    const provider: LLMProvider = {
      providerId: "test-p",
      hostKey: "test-h",
      model: "test-m",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 0,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 60000,
      requiresApiKey: false,
      async countInputTokens(payload) {
        countPayloads.push(JSON.stringify(payload));
        return { ok: true, input_tokens: 60 };
      },
      async stream(payload) {
        step += 1;
        streamPayloads.push(JSON.stringify(payload));
        if (step === 1) {
          return {
            ok: true,
            text: "",
            tool_calls: [
              {
                id: "tc_1",
                name: "classify",
                raw_arguments: { size: "invalid_size", reason: `bad ${CRLF_KNOWN_SECRET} end` },
              },
            ],
            usage: { input_tokens: 60, output_tokens: 10 },
            stop_reason: "tool_use",
          };
        }
        return {
          ok: true,
          text: "",
          tool_calls: [{ id: "tc_2", name: "classify", raw_arguments: { size: "small", reason: "ok" } }],
          usage: { input_tokens: 70, output_tokens: 8 },
          stop_reason: "tool_use",
        };
      },
    };

    const rt = createPiAgentRuntime({
      provider,
      goalView: gv,
      breakers: new BreakerRegistry(),
      secrets,
      logger: makeLogger(),
    });
    const turnEvents: TurnEvent[] = [];
    const res = await rt.runTurn({
      goal_id: GOAL_A,
      turn_id: TURN_1,
      phase: "classify",
      attempt: 1,
      awaiting_seq: 3,
      allowed_tools: ["classify", "stop"],
      context: built,
      budget_remaining_tokens: 100000,
      deadline_ms: 30000,
      signal: new AbortController().signal,
      onEvent: async (ev) => {
        turnEvents.push(ev);
      },
    });
    await rt.dispose();

    expect(res.kind).toBe("decision");
    expect(countPayloads).toHaveLength(2);
    expect(streamPayloads).toHaveLength(2);
    for (const wire of [...countPayloads, ...streamPayloads]) {
      expect(wire).not.toContain(SECRET_PART1);
      expect(wire).not.toContain(SECRET_PART2);
    }
    const calledEv = turnEvents.find((e) => e.kind === "tool_called" && e.step === 1);
    expect(calledEv).toBeDefined();
    if (calledEv) {
      expect(calledEv.preview).not.toContain(SECRET_PART1);
      expect(calledEv.preview).not.toContain(SECRET_PART2);
    }
  });

  it("redacts unlisted CRLF PEM private keys inside replayed assistant tool_call arguments, tool_called args_preview, and invalid_args_preview", async () => {
    const PEM_BODY = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC9CRLFREPLAY01";
    const CRLF_PEM = `-----BEGIN PRIVATE KEY-----\r\n${PEM_BODY}\r\n-----END PRIVATE KEY-----`;

    const gv: GoalView = {
      async getGoal() {
        return {
          goal_id: GOAL_A,
          tenant_id: "default",
          fixture: "shop",
          scenario: "s1",
          origin: "fixture",
          state: "classify",
          objective: "ok",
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

    const countPayloads: string[] = [];
    const streamPayloads: string[] = [];
    const provider: LLMProvider = {
      providerId: "test-p",
      hostKey: "test-h",
      model: "test-m",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 0,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 60000,
      requiresApiKey: false,
      async countInputTokens(payload) {
        countPayloads.push(JSON.stringify(payload));
        return { ok: true, input_tokens: 50 };
      },
      async stream(payload) {
        streamPayloads.push(JSON.stringify(payload));
        // Emit invalid classify args containing unlisted CRLF PEM on BOTH steps (max_steps = 2) so step 2 replays step 1 AND turn finishes with invalid_args_preview!
        return {
          ok: true,
          text: "",
          tool_calls: [
            {
              id: `tc_${streamPayloads.length}`,
              name: "classify",
              raw_arguments: { size: "wrong", reason: `key:\r\n${CRLF_PEM}` },
            },
          ],
          usage: { input_tokens: 50, output_tokens: 10 },
          stop_reason: "tool_use",
        };
      },
    };

    const rt = createPiAgentRuntime({
      provider,
      goalView: gv,
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      max_steps: 2,
    });
    const events: TurnEvent[] = [];
    const res = await rt.runTurn({
      goal_id: GOAL_A,
      turn_id: TURN_2,
      phase: "classify",
      attempt: 1,
      awaiting_seq: 1,
      allowed_tools: ["classify", "stop"],
      context: { prompt_version: "p1", system: "SYS", user: "USR" },
      budget_remaining_tokens: 100000,
      deadline_ms: 30000,
      signal: new AbortController().signal,
      onEvent: async (ev) => {
        events.push(ev);
      },
    });
    await rt.dispose();

    expect(res.kind).toBe("failed");
    expect(countPayloads).toHaveLength(2);
    expect(streamPayloads).toHaveLength(2);
    // Step 2 replayed messages MUST NOT contain CRLF PEM body and MUST contain [REDACTED:private_key]
    expect(countPayloads[1]).not.toContain(PEM_BODY);
    expect(countPayloads[1]).toContain("[REDACTED:private_key]");
    expect(streamPayloads[1]).not.toContain(PEM_BODY);
    expect(streamPayloads[1]).toContain("[REDACTED:private_key]");

    // Audit preview in tool_called event MUST NOT contain CRLF PEM body
    const called1 = events.find((e) => e.kind === "tool_called" && e.step === 1);
    expect(called1).toBeDefined();
    if (called1) {
      expect(called1.preview).not.toContain(PEM_BODY);
      expect(called1.preview).toContain("[REDACTED:private_key]");
    }
    if (res.kind === "failed") {
      expect(res.invalid_args_preview).not.toBeNull();
      expect(res.invalid_args_preview!).not.toContain(PEM_BODY);
      expect(res.invalid_args_preview!).toContain("[REDACTED:private_key]");
    }
  });
});

describe("R6-02 (A1-#2): lazy-thunk raceAbort prevents post-abort port invocation and unhandledRejection", () => {
  it("never invokes prompts.load or emits unhandledRejection when aborted between secrets.allValues() and prompts.load(), pre-aborted, or mid-flight", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      const dummyGoalView: GoalView = {
        async getGoal() {
          throw new Error("should not be called");
        },
        async listTasks() {
          throw new Error("should not be called");
        },
        async getTaskResult() {
          throw new Error("should not be called");
        },
        async readPointer() {
          throw new Error("should not be called");
        },
        async readEvent() {
          throw new Error("should not be called");
        },
        async listEvents() {
          throw new Error("should not be called");
        },
      };

      // Case A: Signal aborts on the microtask between secrets.allValues() resolving and prompts.load() starting!
      const acBetween = new AbortController();
      let promptLoadsA = 0;
      const builderA = new ContextBuilder({
        goalView: dummyGoalView,
        secrets: {
          get: () => undefined,
          allValues() {
            const p = Promise.resolve<string[]>([]);
            // Abort right AFTER raceAbort(p) resolves line 54, right BEFORE line 56 evaluates prompts.load()!
            void p.then(() => Promise.resolve().then(() => acBetween.abort("kill")));
            return p;
          },
        },
        prompts: {
          load() {
            promptLoadsA += 1;
            return new Promise((_resolve, reject) => {
              setTimeout(() => reject(new Error("late prompt store boom")), 10);
            });
          },
        },
        logger: makeLogger(),
      });

      await expect(
        builderA.build(
          {
            tenant_id: "default",
            goal_id: GOAL_A,
            phase: "classify",
            attempt: 1,
            awaiting_seq: 1,
            allowed_tools: ["classify", "stop"],
          },
          acBetween.signal,
        ),
      ).rejects.toBeInstanceOf(ReasoningAbortError);

      // Case B: Mid-flight abort while prompts.load() is pending and rejects 10ms later -> 0 unhandledRejection!
      const acMid = new AbortController();
      const builderB = new ContextBuilder({
        goalView: dummyGoalView,
        secrets: { get: () => undefined, allValues: () => [] },
        prompts: {
          load() {
            setTimeout(() => acMid.abort("kill"), 1);
            return new Promise((_resolve, reject) => {
              setTimeout(() => reject(new Error("mid-flight prompt store failure")), 10);
            });
          },
        },
        logger: makeLogger(),
      });

      await expect(
        builderB.build(
          {
            tenant_id: "default",
            goal_id: GOAL_A,
            phase: "classify",
            attempt: 1,
            awaiting_seq: 1,
            allowed_tools: ["classify", "stop"],
          },
          acMid.signal,
        ),
      ).rejects.toBeInstanceOf(ReasoningAbortError);

      // Case C: Already-aborted direct Promise passed to raceAbort() MUST still attach .catch() so no unhandledRejection fires!
      const acPre = new AbortController();
      acPre.abort("kill");
      const lateReject = new Promise<string>((_resolve, reject) => {
        setTimeout(() => reject(new Error("eagerly started rejecting promise")), 10);
      });
      await expect(raceAbort(lateReject, acPre.signal)).rejects.toBeInstanceOf(ReasoningAbortError);

      // Wait beyond all 10ms timers to prove 0 unhandledRejection events ever fire!
      await new Promise((r) => setTimeout(r, 40));

      expect(promptLoadsA).toBe(0);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
