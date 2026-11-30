import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  BreakerRegistry,
  ContextBuilder,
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
} from "../../../src/reasoning/index.js";
import { stampPointerOwnership } from "./helpers/ownership-fakes.js";
import { createPiAgentRuntime } from "../../../src/reasoning/testing.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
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
  extra: Partial<EventEnvelope> = {},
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
    ...extra,
  };
}

function makeStores(
  events: EventEnvelope[],
  blobs: Record<string, Buffer> = {},
): { events: EventStorePort; artifacts: ArtifactStorePort } {
  return {
    events: {
      async listByGoal(tenant_id, goal_id) {
        return events
          .filter((e) => e.tenant_id === tenant_id && e.goal_id === goal_id)
          .sort((a, b) => a.goal_seq - b.goal_seq);
      },
    },
    artifacts: {
      async getArtifact(_goal_id, sha256) {
        return blobs[sha256] ?? null;
      },
    },
  };
}

function baseGoalReceived(evidence: string[] = []): EventEnvelope {
  return makeEv(1, "goal.received", {
    objective: "investigate CI failure",
    target: {
      kind: "local-fixture",
      origin: "fixture",
      fixture: "shop",
      scenario: "s1",
      allowed_scope: ["src/**"],
    },
    evidence,
    budget: { max_tokens: 200000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 600 },
  });
}

describe("R5-02 (A1-#2): distinguish in-process zero-usage turn_timeout from persisted timer.fired reconciliation", () => {
  it("settles in-process zero-usage turn_timeout to 0 while retaining 60000 for persisted timer.fired and superseded turns", async () => {
    // Case A: In-process zero-usage turn_timeout WITHOUT any persisted timer.fired -> MUST settle to 0!
    const inProcessTimeoutEvents: EventEnvelope[] = [
      baseGoalReceived(),
      makeEv(2, "agent.turn.started", {
        turn_id: TURN_1,
        phase: "classify",
        attempt: 1,
        awaiting_seq: 1,
        prompt_version: "p1",
        reserved_tokens: 60000,
      }),
      makeEv(3, "agent.turn.failed", {
        turn_id: TURN_1,
        phase: "classify",
        kind: "turn_timeout",
        detail: "in-process pre-send deadline",
        invalid_args_preview: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      }),
    ];
    const gvInProc = createStoreGoalView({ ...makeStores(inProcessTimeoutEvents), tenant_id: "default" });
    const snapInProc = await gvInProc.getGoal(GOAL_A, new AbortController().signal);
    expect(snapInProc.spent.tokens).toBe(0);

    // Case B: Persisted timer.fired reconciliation -> MUST retain 60000 reserve!
    const timerEv = makeEv(3, "timer.fired", {
      timer_key: `turn_timeout:${TURN_1}`,
      purpose: "turn_timeout",
      ref: TURN_1,
      generation: 1,
    });
    const persistedTimerEvents: EventEnvelope[] = [
      baseGoalReceived(),
      makeEv(2, "agent.turn.started", {
        turn_id: TURN_1,
        phase: "classify",
        attempt: 1,
        awaiting_seq: 1,
        prompt_version: "p1",
        reserved_tokens: 60000,
      }),
      timerEv,
      makeEv(
        4,
        "agent.turn.failed",
        {
          turn_id: TURN_1,
          phase: "classify",
          kind: "turn_timeout",
          detail: "timer reconciled",
          invalid_args_preview: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        },
        { causation_id: timerEv.event_id },
      ),
    ];
    const gvTimer = createStoreGoalView({ ...makeStores(persistedTimerEvents), tenant_id: "default" });
    const snapTimer = await gvTimer.getGoal(GOAL_A, new AbortController().signal);
    expect(snapTimer.spent.tokens).toBe(60000);

    // Case C: Superseded old turn late settlement -> retains 60000 + positive excess only!
    const supersededEvents: EventEnvelope[] = [
      baseGoalReceived(),
      makeEv(2, "agent.turn.started", {
        turn_id: TURN_1,
        phase: "classify",
        attempt: 1,
        awaiting_seq: 1,
        prompt_version: "p1",
        reserved_tokens: 60000,
      }),
      makeEv(3, "agent.turn.started", {
        turn_id: TURN_2,
        phase: "classify",
        attempt: 2,
        awaiting_seq: 2,
        prompt_version: "p1",
        reserved_tokens: 60000,
      }),
      makeEv(4, "agent.turn.failed", {
        turn_id: TURN_1,
        phase: "classify",
        kind: "turn_timeout",
        detail: "late result",
        invalid_args_preview: null,
        usage: { input_tokens: 40, output_tokens: 0 },
      }),
      makeEv(5, "agent.decision", {
        turn_id: TURN_2,
        decision: { tool: "classify", args: { size: "small", reason: "ok" } },
        usage: { input_tokens: 80, output_tokens: 20 },
      }),
    ];
    const gvSuperseded = createStoreGoalView({ ...makeStores(supersededEvents), tenant_id: "default" });
    const snapSuperseded = await gvSuperseded.getGoal(GOAL_A, new AbortController().signal);
    expect(snapSuperseded.spent.tokens).toBe(60100);

    // Positive excess on superseded late settlement: 60250 > 60000 -> +250 excess => 60350.
    const supersededExcessEvents: EventEnvelope[] = [
      ...supersededEvents.slice(0, 3),
      makeEv(4, "agent.turn.failed", {
        turn_id: TURN_1,
        phase: "classify",
        kind: "turn_timeout",
        detail: "late excess",
        invalid_args_preview: null,
        usage: { input_tokens: 60250, output_tokens: 0 },
      }),
      supersededEvents[4]!,
    ];
    const gvExcess = createStoreGoalView({ ...makeStores(supersededExcessEvents), tenant_id: "default" });
    const snapExcess = await gvExcess.getGoal(GOAL_A, new AbortController().signal);
    expect(snapExcess.spent.tokens).toBe(60350);
  });
});

describe("R5-05 (A2-C3): normalize CRLF line endings before redaction in first-turn CI logs and artifacts", () => {
  const CRLF_PEM_LINE_1 = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC9CRLFSYNTH01";
  const CRLF_PEM_LINE_2 = "SECONDLINECRLFSYNTH02ABCDEFGHIJKLMNOPQRSTUVWX0123456789ABCDEF";
  const CRLF_ARTIFACT_RAW = [
    "line1_ci_header",
    "-----BEGIN PRIVATE KEY-----",
    CRLF_PEM_LINE_1,
    CRLF_PEM_LINE_2,
    "-----END PRIVATE KEY-----",
    "line6_after_crlf_key",
  ].join("\r\n");

  it("redacts unregistered CRLF PEM private key in first-turn BuiltContext.user, countInputTokens, and stream payloads", async () => {
    // R54-02: the store verifies the raw-byte digest, so the pointer names the actual sha.
    const crlfBuf = Buffer.from(CRLF_ARTIFACT_RAW, "utf8");
    const shaLog = createHash("sha256").update(crlfBuf).digest("hex");
    const pointer = `artifact:${shaLog}`;
    const stores = makeStores([baseGoalReceived([pointer])], {
      [shaLog]: crlfBuf,
    });
    const gv = createStoreGoalView({ ...stores, tenant_id: "default" });

    // Secrets provider intentionally does NOT list the PEM key in knownSecrets!
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => [],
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
        awaiting_seq: 1,
        allowed_tools: ["classify", "stop"],
      },
      new AbortController().signal,
    );

    expect(built.user).not.toContain(CRLF_PEM_LINE_1);
    expect(built.user).not.toContain(CRLF_PEM_LINE_2);
    expect(built.user).toContain("[REDACTED:private_key]");

    // Also verify the exact payloads sent into countInputTokens and stream on turn 1
    let seenCountJson = "";
    let seenStreamJson = "";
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
        seenCountJson = JSON.stringify(payload);
        return { ok: true, input_tokens: 55 };
      },
      async stream(payload) {
        seenStreamJson = JSON.stringify(payload);
        return {
          ok: true,
          text: "",
          tool_calls: [{ id: "c1", name: "classify", raw_arguments: { size: "small", reason: "ok" } }],
          usage: { input_tokens: 55, output_tokens: 7 },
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
    const turnRes = await rt.runTurn({
      goal_id: GOAL_A,
      turn_id: TURN_1,
      phase: "classify",
      attempt: 1,
      awaiting_seq: 1,
      allowed_tools: ["classify", "stop"],
      context: built,
      budget_remaining_tokens: 100000,
      deadline_ms: 30000,
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rt.dispose();

    expect(turnRes.kind).toBe("decision");
    expect(seenCountJson).not.toContain(CRLF_PEM_LINE_1);
    expect(seenCountJson).not.toContain(CRLF_PEM_LINE_2);
    expect(seenCountJson).toContain("[REDACTED:private_key]");
    expect(seenStreamJson).not.toContain(CRLF_PEM_LINE_1);
    expect(seenStreamJson).not.toContain(CRLF_PEM_LINE_2);
    expect(seenStreamJson).toContain("[REDACTED:private_key]");

    // Also verify ContextBuilder + read_evidence when an upstream GoalView adapter preserves trailing '\r' in lines[]!
    const crlfMockGoalView: GoalView = {
      async getGoal() {
        return gv.getGoal(GOAL_A, new AbortController().signal);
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
            lines: CRLF_ARTIFACT_RAW.split("\n"),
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
    const builderMock = new ContextBuilder({
      goalView: crlfMockGoalView,
      secrets,
      prompts,
      logger: makeLogger(),
    });
    const builtFromMock = await builderMock.build(
      {
        tenant_id: "default",
        goal_id: GOAL_A,
        phase: "classify",
        attempt: 1,
        awaiting_seq: 1,
        allowed_tools: ["classify", "stop"],
      },
      new AbortController().signal,
    );
    expect(builtFromMock.user).not.toContain(CRLF_PEM_LINE_1);
    expect(builtFromMock.user).not.toContain(CRLF_PEM_LINE_2);
    expect(builtFromMock.user).toContain("[REDACTED:private_key]");

    // Single-line read_evidence(#L3) on CRLF lines MUST redact body and preserve line 6 numbering!
    const line3 = await executeReadOnlyTool(
      "read_evidence",
      { pointer: `${pointer}#L3` },
      { goal_id: GOAL_A, goalView: crlfMockGoalView, known: [], logger: makeLogger() },
      new AbortController().signal,
    );
    expect(line3.ok).toBe(true);
    expect(line3.content).not.toContain(CRLF_PEM_LINE_1);
    expect(line3.content).toContain("[REDACTED:private_key]");

    const line6 = await executeReadOnlyTool(
      "read_evidence",
      { pointer: `${pointer}#L6` },
      { goal_id: GOAL_A, goalView: crlfMockGoalView, known: [], logger: makeLogger() },
      new AbortController().signal,
    );
    expect(line6.ok).toBe(true);
    expect(line6.content).toContain("line6_after_crlf_key");
  });
});
