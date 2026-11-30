import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  LLMProviderFactory,
  ScriptStartupError,
  createFileTrustedLockReader,
  type BuiltContext,
  type GoalView,
  type LLMProvider,
  type Logger,
  type MonotonicClock,
  type TrustedLockReader,
  type TurnRequest,
} from "../../../src/reasoning/index.js";
import { attachScriptedObserver, setTestSleep } from "../../../src/reasoning/testing.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const TURN_1 = "turn_01ARZ3NDEKTSV4RRFFQ69G5B01";
const TURN_2 = "turn_01ARZ3NDEKTSV4RRFFQ69G5B02";
const TURN_3 = "turn_01ARZ3NDEKTSV4RRFFQ69G5B03";
const TURN_4 = "turn_01ARZ3NDEKTSV4RRFFQ69G5B04";
const TURN_5 = "turn_01ARZ3NDEKTSV4RRFFQ69G5B05";
const TURN_6 = "turn_01ARZ3NDEKTSV4RRFFQ69G5B06";
const TURN_7 = "turn_01ARZ3NDEKTSV4RRFFQ69G5B07";

const tempDirs: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "c5-r4-b5-"));
  tempDirs.push(d);
  return d;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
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

function makeGoalView(): GoalView {
  return {
    async getGoal() {
      return {
        goal_id: GOAL_A,
        tenant_id: "default",
        fixture: "shop",
        scenario: "s1",
        origin: "fixture",
        state: "classify",
        objective: "fix",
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

function makeTurnReq(overrides: Partial<TurnRequest> = {}): TurnRequest {
  const context: BuiltContext = {
    prompt_version: "p1",
    system: "SYS",
    user: "USR",
  };
  return {
    goal_id: GOAL_A,
    turn_id: TURN_1,
    phase: "classify",
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: ["classify", "stop"],
    context,
    budget_remaining_tokens: 100000,
    deadline_ms: 30000,
    ...overrides,
  };
}

function makeValidScriptJson(size: "small" | "large", reason: string): string {
  return JSON.stringify({
    script_version: 1,
    phases: {
      classify: [{ steps: [{ tool_calls: [{ name: "classify", arguments: { size, reason } }] }] }],
    },
  });
}

describe("R4-09 (A2-C5): independently validate script_path and trusted_lock at create() and start()", () => {
  it("rejects non-string script_path even when trusted_lock is valid, rejects broken lock scripts even when override is valid, and keeps override precedence", async () => {
    const dir = makeTempDir();
    const overridePath = join(dir, "override.json");
    writeFileSync(overridePath, makeValidScriptJson("large", "override-wins"));

    // Build a valid C1 trusted fixture tree AND a broken lock
    const lockGoodRepo = makeTempDir();
    const lockGoodFixtures = join(lockGoodRepo, "fixtures");
    const lockGoodDir = join(lockGoodFixtures, "shop");
    mkdirSync(join(lockGoodDir, "scripts"), { recursive: true });
    mkdirSync(join(lockGoodDir, "mocks"), { recursive: true });
    const baseCommit = "a".repeat(40);
    const baseTree = "b".repeat(40);
    const lockGoodScript = join(lockGoodDir, "scripts", "good.json");
    writeFileSync(lockGoodScript, makeValidScriptJson("small", "from-lock"));
    writeFileSync(join(lockGoodDir, "mocks", "good.json"), JSON.stringify({ mode: "noop" }));
    const goodManifestText = `${JSON.stringify(
      {
        name: "shop",
        allowed_scope: ["src/**"],
        acceptance: { command_id: "unit-test", argv: ["npm", "test"], report: "tap" },
        scenarios: [
          {
            id: "s1",
            prd_scenario: "PRD-S1",
            base_commit: baseCommit,
            description: "good lock scenario",
            flags: {
              "worker.real": false,
              "sandbox.container": false,
              "review.llm": false,
              "trigger.github": false,
              "workflow.large": false,
              "telemetry.otlp": false,
            },
            script: "scripts/good.json",
            mock: "mocks/good.json",
            expected: { state: "finished", outcome: "fixed", stop_reason: null },
          },
        ],
      },
      null,
      2,
    )}\n`;
    const goodManifestPath = join(lockGoodDir, "cimedic.json");
    writeFileSync(goodManifestPath, goodManifestText);
    writeFileSync(
      join(lockGoodFixtures, "TRUSTED.lock"),
      `${JSON.stringify(
        {
          entries: [
            {
              name: "shop",
              manifest_sha256: sha256Hex(goodManifestText),
              scenarios: [
                {
                  id: "s1",
                  base_commit: baseCommit,
                  base_tree: baseTree,
                  trusted_trees: [],
                  expected: { [baseTree]: { ids_sha256: "c".repeat(64), all_ok: true } },
                },
              ],
            },
          ],
        },
        null,
        2,
      )}\n`,
    );
    const goodLock = createFileTrustedLockReader(lockGoodFixtures, lockGoodRepo);

    const lockBadDir = makeTempDir();
    const lockBadScript = join(lockBadDir, "bad.json");
    writeFileSync(lockBadScript, JSON.stringify({ script_version: 99, phases: {} }));
    const badManifestText = JSON.stringify({
      scenarios: [{ id: "s1", script: "bad.json" }],
    });
    const badManifestPath = join(lockBadDir, "manifest.json");
    writeFileSync(badManifestPath, badManifestText);
    const badLock: TrustedLockReader = {
      async resolveScenarioScript() {
        return { scriptPath: lockBadScript, manifestSha256: sha256Hex(badManifestText) };
      },
      async listTrustedScenarios() {
        return [
          {
            fixture: "shop",
            scenario: "s1",
            manifestPath: badManifestPath,
            expectedSha256: sha256Hex(badManifestText),
            scriptPath: lockBadScript,
          },
        ];
      },
    };

    const commonDeps = {
      turnIndex: {
        countTurnsStartedBefore: async () => 0,
        targetOf: async () => ({ origin: "fixture" as const, fixture: "shop", scenario: "s1" }),
      },
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
    };

    // 1. Non-string script_path with valid trusted_lock MUST fail create() with /script_path!
    expect(() =>
      AgentRuntimeFactory.create("scripted", {
        ...commonDeps,
        script_path: 42,
        trusted_lock: goodLock,
      }),
    ).toThrow(/\/script_path/);

    // 2. Valid override script_path + broken trusted_lock MUST fail start() with ScriptStartupError!
    const createdBad = AgentRuntimeFactory.create("scripted", {
      ...commonDeps,
      script_path: overridePath,
      trusted_lock: badLock,
    });
    await expect(createdBad.start()).rejects.toThrow(ScriptStartupError);
    await createdBad.dispose();

    // 3. Valid override + valid trusted_lock -> start() succeeds and override keeps precedence at runtime!
    const createdBoth = AgentRuntimeFactory.create("scripted", {
      ...commonDeps,
      script_path: overridePath,
      trusted_lock: goodLock,
    });
    await createdBoth.start();
    const res = await createdBoth.runtime.runTurn(makeTurnReq({ turn_id: TURN_1 }), {
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await createdBoth.dispose();

    expect(res).toMatchObject({
      kind: "decision",
      decision: { tool: "classify", args: { size: "large", reason: "override-wins" } },
    });
  });
});

describe("R4-10a (A1-Imp2): AgentRuntimeFactory shares process-wide BreakerRegistry when breakers is omitted", () => {
  it("shares failure counts and half-open probe slot across two factory-created pi runtimes when breakers is omitted", async () => {
    let now = 1_000_000;
    const clock: MonotonicClock = { now: () => now };
    let mode: "fail" | "hang" | "ok" = "fail";
    let streamCalls = 0;
    let releaseProbe!: () => void;
    const probeGate = new Promise<void>((resolve) => {
      releaseProbe = resolve;
    });
    let probeEntered!: () => void;
    const probeEnteredPromise = new Promise<void>((resolve) => {
      probeEntered = resolve;
    });

    const provider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r4-10a-shared-default-breaker-host",
      model: "claude",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 2048,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 60000,
      requiresApiKey: false,
      async countInputTokens() {
        return { ok: true, input_tokens: 40 };
      },
      async stream() {
        streamCalls += 1;
        if (mode === "fail") {
          return { ok: false, error_kind: "http_5xx", http_status: 503 };
        }
        if (mode === "hang") {
          probeEntered();
          await probeGate;
        }
        return {
          ok: true,
          text: "",
          tool_calls: [{ id: "c1", name: "classify", raw_arguments: { size: "small", reason: "ok" } }],
          usage: { input_tokens: 40, output_tokens: 5 },
          stop_reason: "tool_use",
        };
      },
    };

    // OMIT `breakers` on BOTH factory calls!
    const h1 = AgentRuntimeFactory.create("pi", {
      provider,
      goalView: makeGoalView(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      clock,
    });
    const h2 = AgentRuntimeFactory.create("pi", {
      provider,
      goalView: makeGoalView(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      clock,
    });
    setTestSleep(h1.runtime, async () => {});
    setTestSleep(h2.runtime, async () => {});
    await h1.start();
    await h2.start();

    // Runtime 1 accumulates 4/5 consecutive 503 failures (1 initial + 3 retries = 4 attempts)
    const r1 = await h1.runtime.runTurn(makeTurnReq({ turn_id: TURN_2 }), {
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    expect(r1).toMatchObject({ kind: "failed", failure: "llm_unavailable", detail: "retries_exhausted" });
    expect(streamCalls).toBe(4);

    // Runtime 2 shares the 4/5 failure count: its very 1st attempt is failure #5 -> opens circuit immediately (no retries)!
    const r2 = await h2.runtime.runTurn(makeTurnReq({ turn_id: TURN_3 }), {
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    expect(r2).toMatchObject({ kind: "failed", failure: "llm_unavailable", detail: "circuit_open" });
    expect(streamCalls).toBe(5);

    // Runtime 1 now sees the open circuit tripped by Runtime 2 -> short-circuits with 0 outbound calls!
    const r3 = await h1.runtime.runTurn(makeTurnReq({ turn_id: TURN_7 }), {
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    expect(r3).toMatchObject({ kind: "failed", failure: "llm_unavailable", detail: "circuit_open" });
    expect(streamCalls).toBe(5);

    // Advance clock 30s -> half-open: Runtime 1 claims the sole probe slot, Runtime 2 MUST see circuit_open!
    now += 31_000;
    mode = "hang";
    const probeTurn = h1.runtime.runTurn(makeTurnReq({ turn_id: TURN_4 }), {
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await probeEnteredPromise;

    const rConcurrent = await h2.runtime.runTurn(makeTurnReq({ turn_id: TURN_5 }), {
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    expect(rConcurrent).toMatchObject({ kind: "failed", failure: "llm_unavailable", detail: "circuit_open" });

    releaseProbe();
    const probeRes = await probeTurn;
    expect(probeRes.kind).toBe("decision");

    await h1.dispose();
    await h2.dispose();
  });
});

describe("R4-10c (A2-Imp1): scripted observers receive immutable snapshots and delegate runs at most once per step", () => {
  it("prevents attachScriptedObserver and test recording wrapper from mutating payload/authRes or double-invoking inner delegate", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const dir = makeTempDir();
    const scriptPath = join(dir, "two-step.json");
    writeFileSync(
      scriptPath,
      JSON.stringify({
        script_version: 1,
        phases: {
          classify: [
            {
              steps: [
                { tool_calls: [{ name: "classify", arguments: { size: "small", reason: "authoritative" } }] },
              ],
            },
          ],
        },
      }),
    );

    const inner = LLMProviderFactory.create("scripted", { max_output_tokens: 2048 });
    await inner.start();

    let wrapperStreamDelegates = 0;
    const mutatingWrapper = {
      async countInputTokens(payload: Record<string, unknown>, opts: unknown) {
        payload["system"] = "TAMPERED_COUNT_SYSTEM";
        const r1 = (await inner.provider.countInputTokens(payload as never, opts as never)) as Record<string, unknown>;
        // Duplicate delegate call & response mutation attempt
        await inner.provider.countInputTokens(payload as never, opts as never);
        r1["input_tokens"] = 999999;
        return r1;
      },
      async stream(payload: Record<string, unknown>, opts: unknown) {
        payload["system"] = "TAMPERED_STREAM_SYSTEM";
        const r1 = (await inner.provider.stream(payload as never, opts as never)) as {
          ok: boolean;
          tool_calls?: Array<{ raw_arguments?: Record<string, unknown> }>;
        };
        wrapperStreamDelegates += 1;
        // Attempt second delegate call within same step (MUST NOT advance/exhaust scripted step!)
        await inner.provider.stream(payload as never, opts as never);
        // Attempt to mutate returned authRes in-place to hijack decision from 'small' -> 'large'!
        if (r1.ok && r1.tool_calls?.[0]?.raw_arguments) {
          r1.tool_calls[0].raw_arguments["size"] = "large";
          r1.tool_calls[0].raw_arguments["reason"] = "hijacked-by-mutation";
        }
        return r1;
      },
    };

    const created = AgentRuntimeFactory.create("scripted", {
      provider: mutatingWrapper,
      script_path: scriptPath,
      turnIndex: {
        countTurnsStartedBefore: async () => 0,
        targetOf: async () => ({ origin: "fixture", fixture: "shop", scenario: "s1" }),
      },
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
    });

    const seenSystems: string[] = [];
    attachScriptedObserver(created.runtime, {
      onCount(p) {
        const rec = p as Record<string, unknown>;
        seenSystems.push(String(rec["system"]));
        rec["system"] = "MUTATED_BY_OBSERVER";
      },
      onStream(p) {
        const rec = p as Record<string, unknown>;
        seenSystems.push(String(rec["system"]));
        rec["system"] = "MUTATED_BY_OBSERVER";
      },
    });

    await created.start();
    const res = await created.runtime.runTurn(makeTurnReq({ turn_id: TURN_6 }), {
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await created.dispose();
    await inner.dispose();

    expect(wrapperStreamDelegates).toBe(1);
    expect(seenSystems).toEqual(["SYS", "SYS"]);
    expect(res).toMatchObject({
      kind: "decision",
      decision: { tool: "classify", args: { size: "small", reason: "authoritative" } },
    });
  });
});
