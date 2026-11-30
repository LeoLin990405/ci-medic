import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  ContextBuilder,
  createPromptStore,
  createStoreGoalView,
  executeReadOnlyTool,
  type EventEnvelope,
  type Logger,
} from "../../../src/reasoning/index.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const EVENT_1 = "e_01ARZ3NDEKTSV4RRFFQ69G5E01";
const EVENT_2 = "e_01ARZ3NDEKTSV4RRFFQ69G5E02";
const EVENT_3 = "e_01ARZ3NDEKTSV4RRFFQ69G5E03";
const EVENT_4 = "e_01ARZ3NDEKTSV4RRFFQ69G5E04";
const EVENT_5 = "e_01ARZ3NDEKTSV4RRFFQ69G5E05";
const TURN_1 = "turn_01ARZ3NDEKTSV4RRFFQ69G5T01";
const TURN_2 = "turn_01ARZ3NDEKTSV4RRFFQ69G5T02";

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

describe("R4-03 (A1-#3): full-text artifact redaction before line slicing and turn-1 BuiltContext.user event redaction", () => {
  it("redacts multi-line PEM private key body on single-line #L3 query while preserving original line numbering (#L6)", async () => {
    const pemBodySecret = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC9SYNTHETICKEY";
    const artifactText = [
      "line-1-header",
      "-----BEGIN RSA PRIVATE KEY-----",
      pemBodySecret,
      "SECONDLINEOFPRIVATEKEYBODY1234567890",
      "-----END RSA PRIVATE KEY-----",
      "line-6-tail-marker",
    ].join("\n");
    // R54-02: the store verifies the raw-byte digest, so the pointer names the actual sha.
    const ART_SHA = createHash("sha256").update(artifactText).digest("hex");

    const events: EventEnvelope[] = [
      {
        event_id: EVENT_1,
        tenant_id: "default",
        goal_id: GOAL_A,
        goal_seq: 1,
        ts: "2026-11-28T00:00:00.000Z",
        type: "goal.received",
        v: 1,
        actor: "orchestrator",
        payload: {
          objective: "fix",
          target: { origin: "fixture", fixture: "shop", scenario: "s1", allowed_scope: ["src/**"] },
          evidence: [`artifact:${ART_SHA}`],
          budget: { max_tokens: 50000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 300 },
        },
      },
    ];

    const goalView = createStoreGoalView({
      events: { async listByGoal() { return events; } },
      artifacts: { async getArtifact(_g, sha) { return sha === ART_SHA ? artifactText : null; } },
      tenant_id: "default",
    });

    // Single-line query targeting the PEM body line MUST NOT leak the private key body!
    const line3Res = await executeReadOnlyTool(
      "read_evidence",
      { pointer: `artifact:${ART_SHA}#L3` },
      { goal_id: GOAL_A, goalView, known: [], logger: makeLogger() },
      new AbortController().signal,
    );
    expect(line3Res.ok).toBe(true);
    expect(line3Res.content).not.toContain(pemBodySecret);
    expect(line3Res.content).not.toContain("SYNTHETICKEY");
    expect(line3Res.content).toContain("[REDACTED:private_key]");

    // Original line numbering MUST remain intact: #L6 must still return line-6-tail-marker!
    const line6Res = await executeReadOnlyTool(
      "read_evidence",
      { pointer: `artifact:${ART_SHA}#L6` },
      { goal_id: GOAL_A, goalView, known: [], logger: makeLogger() },
      new AbortController().signal,
    );
    expect(line6Res.ok).toBe(true);
    expect(line6Res.content).toContain("line-6-tail-marker");
  });

  it("redacts JSON-escaped secrets in historical event pointers inside turn-1 BuiltContext.user even when GoalView has no secrets injected", async () => {
    const ESCAPED_SECRET = 'tok"ctx\\turn1_secret_r4_03';
    const JSON_ESCAPED_FORM = JSON.stringify(ESCAPED_SECRET).slice(1, -1);

    const events: EventEnvelope[] = [
      {
        event_id: EVENT_1,
        tenant_id: "default",
        goal_id: GOAL_A,
        goal_seq: 1,
        ts: "2026-11-28T00:00:00.000Z",
        type: "goal.received",
        v: 1,
        actor: "orchestrator",
        payload: {
          objective: "investigate failure",
          target: { origin: "fixture", fixture: "shop", scenario: "s1", allowed_scope: ["src/**"] },
          // Spec allows event:<id> pointers in evidence!
          evidence: [`event:${EVENT_2}`],
          budget: { max_tokens: 50000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 300 },
        },
      },
      {
        event_id: EVENT_2,
        tenant_id: "default",
        goal_id: GOAL_A,
        goal_seq: 2,
        ts: "2026-11-28T00:00:01.000Z",
        type: "worker.exited",
        v: 1,
        actor: "worker",
        payload: {
          detail: `rotated secret=${ESCAPED_SECRET}`,
          [ESCAPED_SECRET]: "nested-key",
        },
      },
    ];

    // Spec-signature GoalView WITHOUT extra secrets parameter!
    const goalView = createStoreGoalView({
      events: { async listByGoal() { return events; } },
      artifacts: { async getArtifact() { return null; } },
      tenant_id: "default",
    });

    const builder = new ContextBuilder({
      goalView,
      secrets: { get: () => undefined, allValues: () => [ESCAPED_SECRET] },
      prompts: createPromptStore(),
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

    expect(built.user).not.toContain(ESCAPED_SECRET);
    expect(built.user).not.toContain(JSON_ESCAPED_FORM);
    expect(built.user).not.toContain("turn1_secret_r4_03");
  });
});

describe("R4-07 (A2-C3): GoalView projection retains superseded turn reserved_tokens per R24", () => {
  it("keeps 60000 reserve for superseded turn_1 when late settlement is 40 and turn_2 spends 100 -> spent.tokens=60100", async () => {
    const events: EventEnvelope[] = [
      {
        event_id: EVENT_1,
        tenant_id: "default",
        goal_id: GOAL_A,
        goal_seq: 1,
        ts: "2026-11-28T00:00:00.000Z",
        type: "goal.received",
        v: 1,
        actor: "orchestrator",
        payload: {
          objective: "fix",
          target: { origin: "fixture", fixture: "shop", scenario: "s1", allowed_scope: ["src/**"] },
          evidence: [],
          budget: { max_tokens: 200000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 300 },
        },
      },
      {
        event_id: EVENT_2,
        tenant_id: "default",
        goal_id: GOAL_A,
        goal_seq: 2,
        ts: "2026-11-28T00:00:01.000Z",
        type: "agent.turn.started",
        v: 1,
        actor: "orchestrator",
        payload: { phase: "classify", turn_id: TURN_1, reserved_tokens: 60000 },
      },
      {
        event_id: EVENT_3,
        tenant_id: "default",
        goal_id: GOAL_A,
        goal_seq: 3,
        ts: "2026-11-28T00:00:05.000Z",
        type: "agent.turn.started",
        v: 1,
        actor: "orchestrator",
        // Turn 2 supersedes still-open Turn 1!
        payload: { phase: "classify", turn_id: TURN_2, reserved_tokens: 60000 },
      },
      {
        event_id: EVENT_4,
        tenant_id: "default",
        goal_id: GOAL_A,
        goal_seq: 4,
        ts: "2026-11-28T00:00:06.000Z",
        type: "agent.turn.failed",
        v: 1,
        actor: "super-agent",
        // Late result for superseded Turn 1 reports only 40 tokens -> MUST NOT refund 59960!
        payload: { turn_id: TURN_1, kind: "turn_timeout", usage: { input_tokens: 30, output_tokens: 10 } },
      },
      {
        event_id: EVENT_5,
        tenant_id: "default",
        goal_id: GOAL_A,
        goal_seq: 5,
        ts: "2026-11-28T00:00:08.000Z",
        type: "agent.decision",
        v: 1,
        actor: "super-agent",
        payload: {
          turn_id: TURN_2,
          decision: { tool: "classify", args: { size: "small", reason: "done" } },
          usage: { input_tokens: 80, output_tokens: 20 },
        },
      },
    ];

    const gv = createStoreGoalView({
      events: { async listByGoal() { return events; } },
      artifacts: { async getArtifact() { return null; } },
      tenant_id: "default",
    });

    const snap = await gv.getGoal(GOAL_A, new AbortController().signal);
    expect(snap.spent.tokens).toBe(60100);

    // Also verify positive excess on late superseded turn IS charged (65000 > 60000 -> +5000 -> 65100)
    const excessEvents: EventEnvelope[] = events.map((ev) =>
      ev.event_id === EVENT_4
        ? {
            ...ev,
            payload: { turn_id: TURN_1, kind: "turn_timeout", usage: { input_tokens: 60000, output_tokens: 5000 } },
          }
        : ev,
    );
    const gvExcess = createStoreGoalView({
      events: { async listByGoal() { return excessEvents; } },
      artifacts: { async getArtifact() { return null; } },
      tenant_id: "default",
    });
    const snapExcess = await gvExcess.getGoal(GOAL_A, new AbortController().signal);
    expect(snapExcess.spent.tokens).toBe(65100);
  });
});
