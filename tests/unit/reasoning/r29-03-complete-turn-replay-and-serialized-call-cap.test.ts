import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  MAX_TOOL_RESULT_BYTES,
  type BuiltContext,
  type GoalView,
  type LLMProvider,
  type LLMRequestPayload,
  type Logger,
  type MonotonicClock,
  type TurnRequest,
} from "../../../src/reasoning/index.js";
import { stampPointerOwnership, stampRowOwnership } from "./helpers/ownership-fakes.js";
import {
  MAX_REPLAY_PAYLOAD_RETAINED_BYTES,
  executeReadOnlyToolDetailed,
  measureReplayPayloadBytes,
  renderToolResultForReplayAsync,
} from "../../../src/reasoning/application/tools.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const TASK_A = "t_01ARZ3NDEKTSV4RRFFQ69G5FBW";
const EV_PTR_1 = "event:e_01ARZ3NDEKTSV4RRFFQ69G5FCX";
const EV_PTR_2 = "event:e_01ARZ3NDEKTSV4RRFFQ69G5FCY";

function makeArtifactPtr(idx: number): string {
  const hex = idx.toString(16).padStart(4, "0");
  return `artifact:${hex.repeat(16)}`;
}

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

function makeTurnReq(turnSuffix: string, deadlineMs = 20_000): TurnRequest {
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
    deadline_ms: deadlineMs,
  };
}

function assertBalancedUntrusted(content: string, expectedSource: string): void {
  expect(Buffer.byteLength(content, "utf8")).toBeLessThanOrEqual(MAX_TOOL_RESULT_BYTES);
  const opens = content.match(/<untrusted\b[^>]*>/g) ?? [];
  const closes = content.match(/<\/untrusted>/g) ?? [];
  expect(opens.length).toBe(1);
  expect(closes.length).toBe(1);
  expect(opens[0]).toContain(`source="${expectedSource}"`);
  expect(content.endsWith("</untrusted>")).toBe(true);
}

describe("R29-03 (A1 C3 + A2 C3 + A2 Imp #1): preserve 100% intact <= 16 KiB tool results across multi-step turns and unify serialized <= 32 KiB per-call cap", () => {
  it("preserves Call #1 read_evidence ~15 KiB body, get_goal.evidence, and get_task_result.artifacts 100% intact across > 300 KiB multi-step turns", async () => {
    const readCount = 22; // 22 × ~15 KiB = ~330 KiB (> old 256 KiB lossy compaction threshold!)
    const artifactBodies = new Map<string, string>();
    for (let i = 0; i < readCount; i += 1) {
      const ptr = makeArtifactPtr(i + 1);
      const startMarker = `START_ART_${String(i).padStart(2, "0")}`;
      const endMarker = `END_ART_${String(i).padStart(2, "0")}`;
      const padLen = 15 * 1024 - startMarker.length - endMarker.length - 4;
      artifactBodies.set(ptr, `${startMarker} ${"m".repeat(padLen)} ${endMarker}`);
    }

    const goalEvidence = [EV_PTR_1, EV_PTR_2, makeArtifactPtr(1)];
    const taskArtifacts = [makeArtifactPtr(1), makeArtifactPtr(2), makeArtifactPtr(3)];
    const goalObjective = `OBJECTIVE_MARKER_INTACT ${"o".repeat(2000)} OBJECTIVE_TAIL_INTACT`;
    const taskSummary = `TASK_SUMMARY_INTACT ${"s".repeat(2000)} TASK_SUMMARY_TAIL`;

    const goalView: GoalView = {
      async getGoal() {
        return {
          goal_id: GOAL_A,
          tenant_id: "default",
          fixture: "fix-math",
          scenario: "s1",
          origin: "fixture",
          state: "dispatch",
          objective: goalObjective,
          allowed_scope: ["src/**", "tests/**"],
          evidence: goalEvidence,
          budget: { max_tokens: 100000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 600 },
          spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
        };
      },
      async listTasks() {
        return [];
      },
      async getTaskResult() {
        return stampRowOwnership(
          {
            task_id: TASK_A,
            role: "worker",
            step_id: "s1",
            state: "failed",
            failure: null,
            exit_reason: "nonzero",
            diff_artifact: makeArtifactPtr(1),
            argv_artifact: null,
            worker_output_artifacts: taskArtifacts,
            changed_files: ["src/core.ts"],
            review_outcome: null,
            review_checks: [],
            summary: taskSummary,
          },
          "default",
          GOAL_A,
        );
      },
      async readPointer(_goalId, pointer) {
        const body = artifactBodies.get(pointer);
        if (!body) return null;
        return stampPointerOwnership({ source: "ci_log", lines: [body] }, pointer, "default", GOAL_A);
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
      hostKey: "r29-03-complete-replay.local",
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
        return { ok: true, input_tokens: 100 };
      },
      stream: async (payload) => {
        streamedPayloads.push(payload);
        step += 1;
        if (step === 1) {
          // Batch 1: get_goal + get_task_result + 20 read_evidence (~305 KiB total)
          return {
            ok: true,
            text: "",
            tool_calls: [
              { id: "tc_goal", name: "get_goal", raw_arguments: {} },
              { id: "tc_task", name: "get_task_result", raw_arguments: { task_id: TASK_A } },
              ...Array.from({ length: 20 }, (_, i) => ({
                id: `tc_re_${i}`,
                name: "read_evidence",
                raw_arguments: { pointer: makeArtifactPtr(i + 1) },
              })),
            ],
            usage: { input_tokens: 100, output_tokens: 40 },
            usage_present: true,
            stop_reason: "tool_use",
          };
        }
        if (step === 2) {
          // Batch 2: 2 more read_evidence calls -> verifies Step 1 prefix stays identical in Step 3 too!
          return {
            ok: true,
            text: "",
            tool_calls: [
              { id: "tc_re_20", name: "read_evidence", raw_arguments: { pointer: makeArtifactPtr(21) } },
              { id: "tc_re_21", name: "read_evidence", raw_arguments: { pointer: makeArtifactPtr(22) } },
            ],
            usage: { input_tokens: 120, output_tokens: 20 },
            usage_present: true,
            stop_reason: "tool_use",
          };
        }
        return {
          ok: true,
          text: "",
          tool_calls: [
            { id: "tc_stop", name: "stop", raw_arguments: { reason_code: "bad_input", summary: "complete" } },
          ],
          usage: { input_tokens: 140, output_tokens: 15 },
          usage_present: true,
          stop_reason: "tool_use",
        };
      },
    };

    const clock: MonotonicClock = { now: () => performance.now() };
    const rt = AgentRuntimeFactory.create("pi", {
      provider,
      goalView,
      breakers: new BreakerRegistry(clock),
      clock,
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      max_steps: 3,
    });
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("93A1"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(res.kind).toBe("decision");
      expect(countedPayloads.length).toBe(3);
      expect(streamedPayloads.length).toBe(3);

      // Verify BOTH Step 2 AND Step 3 count & completion requests preserve ALL earlier calls 100% intact!
      const step2CountResults = countedPayloads[1]!.messages.filter((m) => m.role === "tool_result");
      const step2StreamResults = streamedPayloads[1]!.messages.filter((m) => m.role === "tool_result");
      const step3CountResults = countedPayloads[2]!.messages.filter((m) => m.role === "tool_result");
      const step3StreamResults = streamedPayloads[2]!.messages.filter((m) => m.role === "tool_result");

      expect(step2CountResults.length).toBe(22);
      expect(step2StreamResults.length).toBe(22);
      expect(step3CountResults.length).toBe(24);
      expect(step3StreamResults.length).toBe(24);

      for (const results of [step2CountResults, step2StreamResults, step3CountResults, step3StreamResults]) {
        // Call #0: get_goal -> full evidence pointers + full objective + allowed_scope intact!
        const goalMsg = results[0]!;
        expect(goalMsg.tool_call_id).toBe("c1_0");
        for (const ptr of goalEvidence) {
          expect(goalMsg.content).toContain(ptr);
        }
        expect(goalMsg.content).toContain("OBJECTIVE_MARKER_INTACT");
        expect(goalMsg.content).toContain("OBJECTIVE_TAIL_INTACT");
        expect(goalMsg.content).toContain("src/**");
        expect(goalMsg.content).toContain("tests/**");

        // Call #1: get_task_result -> full worker_output_artifacts + summary intact!
        const taskMsg = results[1]!;
        expect(taskMsg.tool_call_id).toBe("c1_1");
        for (const art of taskArtifacts) {
          expect(taskMsg.content).toContain(art);
        }
        expect(taskMsg.content).toContain("TASK_SUMMARY_INTACT");
        expect(taskMsg.content).toContain("TASK_SUMMARY_TAIL");

        // Calls #2..#21: EVERY read_evidence call (starting from Call #1 = index 2!) keeps its full ~15 KiB body!
        let totalReadBytes = 0;
        for (let i = 0; i < 20; i += 1) {
          const msg = results[2 + i]!;
          expect(msg.tool_call_id).toBe(`c1_${2 + i}`);
          assertBalancedUntrusted(msg.content, "ci_log");
          expect(msg.content).toContain(`START_ART_${String(i).padStart(2, "0")}`);
          expect(msg.content).toContain(`END_ART_${String(i).padStart(2, "0")}`);
          expect(msg.content).not.toContain("[truncated ");
          totalReadBytes += Buffer.byteLength(msg.content, "utf8");
        }
        expect(totalReadBytes).toBeGreaterThan(300 * 1024);
      }

      // Prefix stability: every Step 1 tool_result in Step 3 is byte-for-byte identical to Step 2!
      for (let i = 0; i < 22; i += 1) {
        expect(step3CountResults[i]!.content).toBe(step2CountResults[i]!.content);
        expect(step3StreamResults[i]!.content).toBe(step2StreamResults[i]!.content);
      }
    } finally {
      await rt.dispose();
    }
  });

  it("enforces serialized measureReplayPayloadBytes <= 32 KiB on 10 MiB quote/backslash-heavy artifacts while keeping <= 16 KiB output identical and kill latency < 1s", async () => {
    const ptrBig = makeArtifactPtr(99);
    const rotatedSecret = 'Q"B\\ROT_SECRET_9393';
    // 10 MiB single-line artifact packed with quotes & backslashes (2x JSON.stringify expansion!).
    const quoteBackslashTail = '\\"'.repeat(5 * 1024 * 1024);
    const tenMiBQuoteBackslashLine = `head ${rotatedSecret} ${quoteBackslashTail}`;

    const goalView: GoalView = {
      async getGoal() {
        return {
          goal_id: GOAL_A,
          tenant_id: "default",
          fixture: "fix-math",
          scenario: "s1",
          origin: "fixture",
          state: "dispatch",
          objective: '"\\'.repeat(12_000),
          allowed_scope: ['"src/**\\"'],
          evidence: [],
          budget: { max_tokens: 100000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 600 },
          spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
        };
      },
      async listTasks() {
        return [];
      },
      async getTaskResult() {
        return stampRowOwnership(
          {
            task_id: TASK_A,
            role: "worker",
            step_id: "s1",
            state: "failed",
            failure: null,
            exit_reason: "nonzero",
            diff_artifact: null,
            argv_artifact: null,
            worker_output_artifacts: [makeArtifactPtr(1)],
            changed_files: [],
            review_outcome: null,
            review_checks: [],
            summary: '"\\'.repeat(16_000),
          },
          "default",
          GOAL_A,
        );
      },
      async readPointer(_goalId, pointer) {
        return stampPointerOwnership(
          { source: "ci_log", lines: [tenMiBQuoteBackslashLine] },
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

    const sig = new AbortController().signal;
    const ctx = { goal_id: GOAL_A, goalView, known: [], logger: makeLogger() };

    // 1. Direct per-call serialized JSON byte check on 10 MiB quote/backslash-heavy artifact, get_goal, and get_task_result!
    const artRes = await executeReadOnlyToolDetailed("read_evidence", { pointer: ptrBig }, ctx, sig);
    expect(artRes.ok).toBe(true);
    assertBalancedUntrusted(artRes.content, "ci_log");
    expect(artRes.replayPayload).toBeDefined();
    expect(measureReplayPayloadBytes(artRes.replayPayload!)).toBeLessThanOrEqual(
      MAX_REPLAY_PAYLOAD_RETAINED_BYTES,
    );

    // Without rotation, replayed result must be byte-for-byte identical to initial <= 16 KiB D-11 result!
    const replayedIdentical = await renderToolResultForReplayAsync(artRes.replayPayload!, [], {
      signal: sig,
    });
    expect(replayedIdentical).toBe(artRes.content);

    // With mid-turn rotation, replayed result stays <= 16 KiB, balanced, fast, and scrubs the secret!
    const t0 = performance.now();
    const replayedRotated = await renderToolResultForReplayAsync(
      artRes.replayPayload!,
      [rotatedSecret],
      { signal: sig },
    );
    const replayMs = performance.now() - t0;
    assertBalancedUntrusted(replayedRotated, "ci_log");
    expect(replayedRotated).not.toContain(rotatedSecret);
    expect(replayedRotated).toContain("[REDACTED:known_secret]");
    expect(replayedRotated).toContain("[truncated ");
    expect(replayMs).toBeLessThan(100);

    // Also verify get_goal and get_task_result with quote/backslash-heavy untrusted fields stay <= 32 KiB serialized!
    const goalRes = await executeReadOnlyToolDetailed("get_goal", {}, ctx, sig);
    expect(goalRes.ok).toBe(true);
    expect(goalRes.replayPayload).toBeDefined();
    expect(measureReplayPayloadBytes(goalRes.replayPayload!)).toBeLessThanOrEqual(
      MAX_REPLAY_PAYLOAD_RETAINED_BYTES,
    );
    expect(Buffer.byteLength(goalRes.content, "utf8")).toBeLessThanOrEqual(MAX_TOOL_RESULT_BYTES);

    const taskRes = await executeReadOnlyToolDetailed(
      "get_task_result",
      { task_id: TASK_A },
      ctx,
      sig,
    );
    expect(taskRes.ok).toBe(true);
    expect(taskRes.replayPayload).toBeDefined();
    expect(measureReplayPayloadBytes(taskRes.replayPayload!)).toBeLessThanOrEqual(
      MAX_REPLAY_PAYLOAD_RETAINED_BYTES,
    );
    expect(Buffer.byteLength(taskRes.content, "utf8")).toBeLessThanOrEqual(MAX_TOOL_RESULT_BYTES);

    // 2. Abort/kill latency on repeated 10 MiB quote/backslash-heavy artifact calls stays strictly < 1s!
    const ac = new AbortController();
    let killedAt = 0;
    const provider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r29-03-kill-qb.local",
      model: "claude-test",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 2048,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 30000,
      requiresApiKey: false,
      countInputTokens: async () => ({ ok: true, input_tokens: 80 }),
      stream: async () => ({
        ok: true,
        text: "",
        tool_calls: Array.from({ length: 32 }, (_, i) => ({
          id: `tc_qb_kill_${i}`,
          name: "read_evidence",
          raw_arguments: { pointer: ptrBig },
        })),
        usage: { input_tokens: 80, output_tokens: 30 },
        usage_present: true,
        stop_reason: "tool_use",
      }),
    };

    const clock: MonotonicClock = { now: () => performance.now() };
    const rt = AgentRuntimeFactory.create("pi", {
      provider,
      goalView,
      breakers: new BreakerRegistry(clock),
      clock,
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      max_steps: 2,
    });
    await rt.start();
    try {
      let sawFirst = false;
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("93K1"),
        signal: ac.signal,
        onEvent: async (ev) => {
          if (ev.kind === "tool_returned" && !sawFirst) {
            sawFirst = true;
            setTimeout(() => {
              killedAt = performance.now();
              ac.abort("kill");
            }, 10);
          }
        },
      });
      const settledMs = performance.now() - killedAt;
      expect(killedAt).toBeGreaterThan(0);
      expect(res.kind).toBe("aborted");
      if (res.kind === "aborted") {
        expect(res.abort_reason).toBe("kill");
      }
      expect(settledMs).toBeLessThan(1000);
    } finally {
      await rt.dispose();
    }
  }, 15_000);
});
