import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  LLMProviderFactory,
  type BuiltContext,
  type GoalView,
  type LLMProvider,
  type Logger,
  type Telemetry,
  type TurnRequest,
} from "../../../src/reasoning/index.js";
import { stampPointerOwnership } from "./helpers/ownership-fakes.js";
import { executeReadOnlyTool } from "../../../src/reasoning/application/tools.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const ART_SHA = "b".repeat(64);
const TEN_MIB = 10 * 1024 * 1024;

function turnId(n: number): string {
  return `turn_01ARZ3NDEKTSV4RRFFQ69GG${String(n).padStart(2, "0")}`;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function hasAnyEightByteFragment(haystack: string, secret: string): string | null {
  for (let i = 0; i + 8 <= secret.length; i += 1) {
    const frag = secret.slice(i, i + 8);
    if (haystack.includes(frag)) return frag;
  }
  return null;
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

function makeTelemetry(): Telemetry {
  return {
    startSpan() {
      return { setAttr() {}, recordError() {}, end() {} };
    },
    counter() {
      return { inc() {} };
    },
    histogram() {
      return { observe() {} };
    },
    flush: async () => {},
  };
}

function makeContext(): BuiltContext {
  return {
    prompt_version: "p1",
    system: "prompt_version: p1\nYou are CI Medic.",
    user: "state: classify",
  };
}

function makeTurnReq(idNum: number, overrides: Partial<TurnRequest> = {}): TurnRequest {
  return {
    goal_id: GOAL_A,
    turn_id: turnId(idNum),
    phase: "classify",
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: ["classify", "stop"],
    context: makeContext(),
    budget_remaining_tokens: 100000,
    deadline_ms: 10_000,
    ...overrides,
  };
}

function makeGoalViewWithLines(lines: string[]): GoalView {
  return {
    async getGoal(goal_id) {
      return {
        goal_id,
        tenant_id: "default",
        fixture: "fix-math",
        scenario: "s1",
        origin: "fixture",
        state: "classify",
        objective: "fix bug",
        allowed_scope: ["src/**"],
        evidence: [`artifact:${ART_SHA}`],
        budget: { max_tokens: 200000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 600 },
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
      return stampPointerOwnership({ source: "ci_log", lines }, pointer, "default", GOAL_A);
    },
    async readEvent() {
      return null;
    },
    async listEvents() {
      return [];
    },
  };
}

async function makeTwoStepReadEvidenceProvider(pointer: string): Promise<{
  provider: LLMProvider;
  dispose: () => Promise<void>;
  getStreamCalls: () => number;
  getCountCalls: () => number;
}> {
  const inner = LLMProviderFactory.create("scripted", {
    entry: {
      steps: [
        {
          tool_calls: [{ name: "read_evidence", arguments: { pointer } }],
        },
        {
          tool_calls: [
            {
              name: "classify",
              arguments: { size: "small", reason: "must_not_run_after_abort" },
            },
          ],
        },
      ],
    },
  });
  await inner.start();
  let streamCalls = 0;
  let countCalls = 0;
  const provider: LLMProvider = {
    providerId: inner.provider.providerId,
    hostKey: inner.provider.hostKey,
    model: inner.provider.model,
    maxOutputTokens: inner.provider.maxOutputTokens,
    marginPct: inner.provider.marginPct,
    marginAbs: inner.provider.marginAbs,
    guardTokens: inner.provider.guardTokens,
    countTimeoutMs: inner.provider.countTimeoutMs,
    attemptTimeoutMs: inner.provider.attemptTimeoutMs,
    requiresApiKey: inner.provider.requiresApiKey,
    countsLocally: inner.provider.countsLocally,
    countInputTokens(payload, opts) {
      countCalls += 1;
      return inner.provider.countInputTokens(payload, opts);
    },
    stream(payload, opts) {
      streamCalls += 1;
      return inner.provider.stream(payload, opts);
    },
  };
  return {
    provider,
    dispose: () => inner.dispose(),
    getStreamCalls: () => streamCalls,
    getCountCalls: () => countCalls,
  };
}

function buildTenMiBUrlRichLines(): string[] {
  // ~10 MiB of realistic URL-bearing CI log lines so full C1 scanning does non-trivial work across chunks.
  const baseLine = "https://ci.example.invalid/run/99001122/step/compile-and-test-output-line-";
  const lines: string[] = [];
  let totalBytes = 0;
  let i = 0;
  while (totalBytes < TEN_MIB) {
    const line = `${baseLine}${String(i).padStart(7, "0")}`;
    lines.push(line);
    totalBytes += line.length + 1;
    i += 1;
  }
  return lines;
}

function buildRealisticSecretSet(prefix: string, count: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < count; i += 1) {
    out.push(`${prefix}_TOKEN_${String(i).padStart(2, "0")}_ABCDEFGHIJKL_${String(i * 7919).padStart(8, "0")}`);
  }
  return out;
}

describe("R9-04 (A2 #3): cancellable event-loop-yielding async chunked read_evidence sanitization", () => {
  it("aborts a 10 MiB artifact read_evidence promptly at deadline_ms=1250 with 0 post-abort outbound calls", async () => {
    const lines = buildTenMiBUrlRichLines();
    const { provider, dispose: disposeProv, getStreamCalls, getCountCalls } =
      await makeTwoStepReadEvidenceProvider(`artifact:${ART_SHA}#L1-L5`);

    const rt = AgentRuntimeFactory.create("pi", {
      provider,
      goalView: makeGoalViewWithLines(lines),
      breakers: new BreakerRegistry(),
      secrets: {
        get: () => undefined,
        allValues: () => buildRealisticSecretSet("R9_DEADLINE_SEC", 24),
      },
      logger: makeLogger(),
      telemetry: makeTelemetry(),
    });
    await rt.start();

    let heartbeatTicks = 0;
    const heartbeat = setInterval(() => {
      heartbeatTicks += 1;
    }, 50);

    const startedAt = performance.now();
    const res = await rt.runtime.runTurn({
      ...makeTurnReq(1, { deadline_ms: 1250 }),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    const elapsedMs = performance.now() - startedAt;
    clearInterval(heartbeat);

    await rt.dispose();
    await disposeProv();

    expect(res.kind).toBe("aborted");
    if (res.kind === "aborted") {
      expect(res.abort_reason).toBe("turn_timeout");
    }
    // Event loop must keep ticking during scan and abort promptly near 1250ms (R8 blocked ~4.12s).
    expect(heartbeatTicks).toBeGreaterThanOrEqual(5);
    expect(elapsedMs).toBeLessThan(2250);
    // Zero subsequent outbound calls after read_evidence aborts!
    expect(getStreamCalls()).toBe(1);
    expect(getCountCalls()).toBe(1);
  }, 20_000);

  it("delivers scheduled kill timer without freezing event loop on 10 MiB artifact and aborts with 0 post-abort outbound calls", async () => {
    const lines = buildTenMiBUrlRichLines();
    const { provider, dispose: disposeProv, getStreamCalls, getCountCalls } =
      await makeTwoStepReadEvidenceProvider(`artifact:${ART_SHA}#L1-L5`);

    const rt = AgentRuntimeFactory.create("pi", {
      provider,
      goalView: makeGoalViewWithLines(lines),
      breakers: new BreakerRegistry(),
      secrets: {
        get: () => undefined,
        allValues: () => buildRealisticSecretSet("R9_KILL_SEC", 24),
      },
      logger: makeLogger(),
      telemetry: makeTelemetry(),
    });
    await rt.start();

    const ac = new AbortController();
    const startedAt = performance.now();
    let timerFiredDelayMs = -1;
    const killTimer = setTimeout(() => {
      timerFiredDelayMs = performance.now() - startedAt;
      ac.abort("kill");
    }, 150);

    const res = await rt.runtime.runTurn({
      ...makeTurnReq(2, { deadline_ms: 15_000 }),
      signal: ac.signal,
      onEvent: async () => {},
    });
    const totalElapsedMs = performance.now() - startedAt;
    clearTimeout(killTimer);

    await rt.dispose();
    await disposeProv();

    expect(res.kind).toBe("aborted");
    if (res.kind === "aborted") {
      expect(res.abort_reason).toBe("kill");
    }
    // Scheduled 150ms kill timer must NOT be frozen for seconds (R8 blocked ~4.11s).
    expect(timerFiredDelayMs).toBeGreaterThanOrEqual(100);
    expect(timerFiredDelayMs).toBeLessThan(750);
    expect(totalElapsedMs).toBeLessThan(950);
    expect(getStreamCalls()).toBe(1);
    expect(getCountCalls()).toBe(1);
  }, 20_000);

  it("completes clean 10 MiB artifact promptly while preserving exact 1-based line numbers and redacting cross-chunk PEM, multi-line secrets, and >64KiB mega-line overlapping secrets", async () => {
    const pemBodyLine1 = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjR9CHUNK001";
    const pemBodyLine2 = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjR9CHUNK002";
    const multiLineSecret = "MULTILINE_PART1_SECRET_77778888\nMULTILINE_PART2_SECRET_99990000";
    const overlapA = "MEGALINE_ALPHA_OVERLAP_1234";
    const overlapB = "OVERLAP_1234_OMEGA_SECRET_5678";
    const overlapCombined = "MEGALINE_ALPHA_OVERLAP_1234_OMEGA_SECRET_5678";

    const lines: string[] = [];
    let totalBytes = 0;

    // Fill ~65,500 bytes so the PEM block straddles the 64 KiB chunk boundary!
    while (totalBytes < 65_500) {
      const l = `ok build output line ${String(lines.length + 1).padStart(6, "0")} status=green`;
      lines.push(l);
      totalBytes += l.length + 1;
    }
    const pemStartLine1Based = lines.length + 1;
    lines.push("prefix -----BEGIN PRIVATE KEY-----");
    lines.push(pemBodyLine1);
    lines.push(pemBodyLine2);
    lines.push("-----END PRIVATE KEY-----");
    const afterPemLine1Based = lines.length + 1;
    lines.push("AFTER_PEM_EXACT_LINE_MARKER");
    totalBytes += 200;

    // Fill up to ~131,040 bytes so the multi-line known secret straddles the 128 KiB boundary!
    while (totalBytes < 131_040) {
      const l = `ok step log line ${String(lines.length + 1).padStart(6, "0")} elapsed=1ms`;
      lines.push(l);
      totalBytes += l.length + 1;
    }
    const multiStart1Based = lines.length + 1;
    lines.push("before MULTILINE_PART1_SECRET_77778888");
    lines.push("MULTILINE_PART2_SECRET_99990000 after");
    const multiEnd1Based = lines.length;
    totalBytes += 100;

    // Add a single > 80 KiB mega-line with overlapping secrets right across the 65,536-byte boundary!
    const megaLine1Based = lines.length + 1;
    const megaPrefix = "x".repeat(65_520);
    const megaSuffix = "y".repeat(20_000);
    const megaLine = `${megaPrefix}${overlapCombined}${megaSuffix}`;
    lines.push(megaLine);
    totalBytes += megaLine.length + 1;

    // Pad remainder to full 10 MiB.
    while (totalBytes < TEN_MIB) {
      const l = `ci_log_line_${String(lines.length + 1).padStart(7, "0")}_all_tests_passing_cleanly_in_worker`;
      lines.push(l);
      totalBytes += l.length + 1;
    }

    const goalView = makeGoalViewWithLines(lines);
    const known = [multiLineSecret, overlapA, overlapB];
    const logger = makeLogger();

    const startedAt = performance.now();
    let eventLoopYields = 0;
    let scanning = true;
    const scheduleYieldProbe = () => {
      if (!scanning) return;
      setImmediate(() => {
        if (!scanning) return;
        eventLoopYields += 1;
        scheduleYieldProbe();
      });
    };
    scheduleYieldProbe();
    const pemSlice = await executeReadOnlyTool(
      "read_evidence",
      { pointer: `artifact:${ART_SHA}#L${pemStartLine1Based + 1}-L${afterPemLine1Based}` },
      { goal_id: GOAL_A, goalView, known, logger },
      new AbortController().signal,
    );
    scanning = false;
    const elapsedCleanMs = performance.now() - startedAt;

    expect(pemSlice.ok).toBe(true);
    expect(pemSlice.content).not.toContain(pemBodyLine1);
    expect(pemSlice.content).not.toContain(pemBodyLine2);
    expect(pemSlice.content).toContain("[REDACTED:private_key]");
    expect(pemSlice.content).toContain("AFTER_PEM_EXACT_LINE_MARKER");
    // Must yield the event loop across chunks during a 10 MiB scan (not block synchronously).
    expect(eventLoopYields).toBeGreaterThanOrEqual(5);
    expect(elapsedCleanMs).toBeLessThan(5000);

    const multiSlice = await executeReadOnlyTool(
      "read_evidence",
      { pointer: `artifact:${ART_SHA}#L${multiStart1Based}-L${multiEnd1Based}` },
      { goal_id: GOAL_A, goalView, known, logger },
      new AbortController().signal,
    );
    expect(multiSlice.ok).toBe(true);
    expect(multiSlice.content).not.toContain("MULTILINE_PART1_SECRET");
    expect(multiSlice.content).not.toContain("MULTILINE_PART2_SECRET");

    const megaSlice = await executeReadOnlyTool(
      "read_evidence",
      { pointer: `artifact:${ART_SHA}#L${megaLine1Based}-L${megaLine1Based}` },
      { goal_id: GOAL_A, goalView, known, logger },
      new AbortController().signal,
    );
    expect(megaSlice.ok).toBe(true);
    expect(hasAnyEightByteFragment(megaSlice.content, overlapA)).toBeNull();
    expect(hasAnyEightByteFragment(megaSlice.content, overlapB)).toBeNull();
  }, 15_000);
});
