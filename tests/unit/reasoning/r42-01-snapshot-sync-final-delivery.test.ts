import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  type BuiltContext,
  type GoalView,
  type LLMProvider,
  type Logger,
  type MonotonicClock,
  type SecretProvider,
  type TurnEvent,
  type TurnRequest,
} from "../../../src/reasoning/index.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
// Assembled at runtime so no secret-like literal is committed. Stays under the built-in
// sk-ant- scanner (min 20) and is only visible through snapshotSync(), never through allValues().
const LEAK = ["r42", "final", "snap", "01"].join("-");
const REDACTED = "[REDACTED:known_secret]";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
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
function makeTurnReq(suffix: string, tools: TurnRequest["allowed_tools"], phase: TurnRequest["phase"]): TurnRequest {
  const context: BuiltContext = { prompt_version: "p1", system: "SYS", user: "u" };
  return { goal_id: GOAL_A, turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${suffix}`, phase, attempt: 1, awaiting_seq: 1, allowed_tools: tools, context, budget_remaining_tokens: 100000, deadline_ms: 15_000 };
}
function stopProvider(summary: string): LLMProvider {
  return {
    providerId: "anthropic",
    hostKey: "r42-01-snapshot.local",
    model: "claude-test",
    maxOutputTokens: 2048,
    marginPct: 10,
    marginAbs: 512,
    guardTokens: 2048,
    countTimeoutMs: 5000,
    attemptTimeoutMs: 30000,
    requiresApiKey: false,
    countInputTokens: async () => ({ ok: true, input_tokens: 10 }),
    stream: async () => ({
      ok: true,
      text: "",
      tool_calls: [{ id: "s1", name: "stop", raw_arguments: { reason_code: "bad_input", summary } }],
      usage: { input_tokens: 10, output_tokens: 5 },
      usage_present: true,
      stop_reason: "tool_use",
    }),
  };
}
function invalidStopProvider(): LLMProvider {
  return {
    providerId: "anthropic",
    hostKey: "r42-01-snapshot.local",
    model: "claude-test",
    maxOutputTokens: 2048,
    marginPct: 10,
    marginAbs: 512,
    guardTokens: 2048,
    countTimeoutMs: 5000,
    attemptTimeoutMs: 30000,
    requiresApiKey: false,
    countInputTokens: async () => ({ ok: true, input_tokens: 10 }),
    stream: async () => ({
      ok: true,
      text: "",
      tool_calls: [{ id: "s1", name: "stop", raw_arguments: { reason_code: "bad_input", summary: `saw ${LEAK}`, extra: 42 } }],
      usage: { input_tokens: 10, output_tokens: 5 },
      usage_present: true,
      stop_reason: "tool_use",
    }),
  };
}

// R42-01: allValues() is async and always resolves to the PRE-rotation set ([]). There is no
// version/epoch. snapshotSync() already exposes the rotated credential at the synchronous delivery
// frame. The buggy path never reads snapshotSync(), so Decision / onEvent / failure preview still
// contain the rotated bytes. The fix must bind that sync snapshot into sanitization (re-sanitize)
// or refuse, with zero rotated bytes emitted.
function snapshotOnlySecrets(): { secrets: SecretProvider; snapshotReads: () => number } {
  let snapshotReads = 0;
  const secrets: SecretProvider = {
    get: () => undefined,
    allValues: () => Promise.resolve([]),
    snapshotSync: () => {
      snapshotReads += 1;
      return { values: [LEAK], get: () => undefined };
    },
  };
  return { secrets, snapshotReads: () => snapshotReads };
}
function makePi(provider: LLMProvider, secrets: SecretProvider, clock: MonotonicClock) {
  return AgentRuntimeFactory.create("pi", { provider, goalView: makeGoalView(), breakers: new BreakerRegistry(clock), clock, secrets, logger: makeLogger(), max_steps: 1 });
}
function clock(): MonotonicClock {
  return { now: () => performance.now() };
}

describe("R42-01 (A1 #1 + A2 #1): bind final delivery to snapshotSync() when async allValues() has no version", () => {
  it("(a) pi Decision + onEvent: post-await snapshotSync rotation -> 0 rotated bytes", async () => {
    const { secrets, snapshotReads } = snapshotOnlySecrets();
    const events: TurnEvent[] = [];
    const rt = makePi(stopProvider(`saw ${LEAK}`), secrets, clock());
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("421A", ["stop"], "dispatch"),
        signal: new AbortController().signal,
        onEvent: async (ev) => { events.push(ev); },
      });
      const blob = `${JSON.stringify(res)}\n${JSON.stringify(events)}`;
      expect(blob.includes(LEAK), `kind=${res.kind} events=${events.length} snapshotReads=${snapshotReads()} rotated snapshot must not leak`).toBe(false);
      expect(snapshotReads(), `snapshotSync must be read at delivery; reads=${snapshotReads()} kind=${res.kind}`).toBeGreaterThan(0);
      expect(res.kind, `kind=${res.kind} re-sanitized Decision`).toBe("decision");
      expect(JSON.stringify(res)).toContain(REDACTED);
      expect(JSON.stringify(events)).toContain(REDACTED);
      expect(events.filter((e) => e.kind === "tool_called").length).toBe(1);
    } finally {
      await rt.dispose();
    }
  });

  it("(b) pi failure preview: post-await snapshotSync rotation -> 0 rotated bytes in preview or events", async () => {
    const { secrets, snapshotReads } = snapshotOnlySecrets();
    const events: TurnEvent[] = [];
    const rt = makePi(invalidStopProvider(), secrets, clock());
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("421B", ["stop"], "dispatch"),
        signal: new AbortController().signal,
        onEvent: async (ev) => { events.push(ev); },
      });
      const blob = `${JSON.stringify(res)}\n${JSON.stringify(events)}`;
      expect(blob.includes(LEAK), `kind=${res.kind} snapshotReads=${snapshotReads()} rotated snapshot preview must not leak`).toBe(false);
      expect(snapshotReads(), `snapshotSync must be read at preview delivery; reads=${snapshotReads()} kind=${res.kind}`).toBeGreaterThan(0);
      expect(res.kind).toBe("failed");
      if (res.kind === "failed") {
        expect(res.detail).toBe("invalid_arguments");
        expect(res.invalid_args_preview ?? "").toContain(REDACTED);
      }
    } finally {
      await rt.dispose();
    }
  });
});

function makeScripted(secrets: SecretProvider, clock: MonotonicClock, reason: string, invalid = false) {
  const args: Record<string, unknown> = invalid
    ? { size: "small", reason, extra: 42 }
    : { size: "small", reason };
  return AgentRuntimeFactory.create("scripted", {
    script: { script_version: 1, phases: { classify: [{ steps: [{ tool_calls: [{ name: "classify", arguments: args }] }] }] } },
    turnIndex: { async targetOf() { return { origin: "fixture", fixture: "fix-math", scenario: "s1" }; }, async countTurnsStartedBefore() { return 0; } },
    goalView: makeGoalView(),
    breakers: new BreakerRegistry(clock),
    secrets,
    logger: makeLogger(),
    clock,
    ...(invalid ? { max_steps: 1 } : {}),
  });
}

// R43-01: isolate the OUTER scripted delivery check from the inner Pi runtime. The rotated
// credential is absent from every snapshotSync() call whose stack still includes the inner
// runtime, and is published only from scripted.ts after that runtime has returned its result.
// Inner events therefore still carry the plaintext; the outer return must not.
function outerArmedSnapshotSecrets(): {
  secrets: SecretProvider;
  outerReads: () => number;
  innerReads: () => number;
} {
  let outerReads = 0;
  let innerReads = 0;
  const secrets: SecretProvider = {
    get: () => undefined,
    allValues: () => Promise.resolve([]),
    snapshotSync: () => {
      const stack = new Error().stack ?? "";
      const outer =
        stack.includes("adapters/pi/scripted.ts") && !stack.includes("adapters/pi/runtime.ts");
      if (outer) outerReads += 1;
      else innerReads += 1;
      return { values: outer ? [LEAK] : [], get: () => undefined };
    },
  };
  return {
    secrets,
    outerReads: () => outerReads,
    innerReads: () => innerReads,
  };
}

describe("R43-01 (A1 Imp #1 + A2 Imp #1): scripted outer snapshotSync rotation is invisible until the inner Pi result exists", () => {
  it("(c) scripted outer return: rotation appears only after inner Pi produced a plaintext Decision", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const { secrets, outerReads, innerReads } = outerArmedSnapshotSecrets();
    const events: TurnEvent[] = [];
    const rt = makeScripted(secrets, clock(), `saw ${LEAK}`);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("421C", ["classify", "stop"], "classify"),
        signal: new AbortController().signal,
        onEvent: async (ev) => { events.push(ev); },
      });
      expect(innerReads(), "inner Pi read snapshotSync before the rotation was published").toBeGreaterThan(0);
      expect(outerReads(), `outer snapshotSync must run after the inner result; outer=${outerReads()} kind=${res.kind}`).toBeGreaterThan(0);
      expect(JSON.stringify(events).includes(LEAK), "inner events were emitted before the outer rotation").toBe(true);
      expect(JSON.stringify(res).includes(LEAK), `kind=${res.kind} outer return must not leak`).toBe(false);
      expect(res.kind, `kind=${res.kind} detail=${res.kind === "failed" ? res.detail : ""}`).toBe("failed");
      if (res.kind === "failed") {
        expect(res.detail).toBe("adapter_internal_error");
        expect(res.invalid_args_preview).toBeNull();
      }
    } finally {
      await rt.dispose();
    }
  });

  it("(d) scripted outer return: rotation appears only after inner Pi produced a plaintext failure preview", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const { secrets, outerReads, innerReads } = outerArmedSnapshotSecrets();
    const events: TurnEvent[] = [];
    const rt = makeScripted(secrets, clock(), `saw ${LEAK}`, true);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("421D", ["classify", "stop"], "classify"),
        signal: new AbortController().signal,
        onEvent: async (ev) => { events.push(ev); },
      });
      expect(innerReads(), "inner Pi read snapshotSync before the rotation was published").toBeGreaterThan(0);
      expect(outerReads(), `outer snapshotSync must run after the inner preview; outer=${outerReads()} kind=${res.kind}`).toBeGreaterThan(0);
      expect(JSON.stringify(events).includes(LEAK), "inner events were emitted before the outer rotation").toBe(true);
      expect(JSON.stringify(res).includes(LEAK), `kind=${res.kind} outer return must not leak`).toBe(false);
      expect(res.kind, `kind=${res.kind} detail=${res.kind === "failed" ? res.detail : ""}`).toBe("failed");
      if (res.kind === "failed") {
        expect(res.detail, `preview=${res.invalid_args_preview}`).toBe("adapter_internal_error");
        expect(res.invalid_args_preview).toBeNull();
      }
    } finally {
      await rt.dispose();
    }
  });
});

// R43-01: the delivery probe's allValues() is a Promise, and the reverifyDeferredCommitSync
// re-read is a synchronous array that does NOT contain the credential. The credential exists
// only on snapshotSync(). The array branch must not deliver until that sync snapshot is bound.
function promiseThenSyncArraySecrets(snapshotValues: readonly string[]): {
  secrets: SecretProvider;
  snapshotReads: () => number;
  reverifyReads: () => number;
} {
  let snapshotReads = 0;
  let reverifyReads = 0;
  const secrets: SecretProvider = {
    get: () => undefined,
    allValues: () => {
      const stack = new Error().stack ?? "";
      if (stack.includes("reverifyDeferredCommitSync")) {
        reverifyReads += 1;
        return [];
      }
      return Promise.resolve([]);
    },
    snapshotSync: () => {
      snapshotReads += 1;
      return { values: [...snapshotValues], get: () => undefined };
    },
  };
  return {
    secrets,
    snapshotReads: () => snapshotReads,
    reverifyReads: () => reverifyReads,
  };
}

describe("R43-01 (A1 #1 + A2 #1): Promise-then-sync-array reverifyDeferredCommitSync still binds snapshotSync()", () => {
  it("(e) onEvent + Decision: sync-array re-read with a snapshot-only credential -> 0 rotated bytes", async () => {
    const { secrets, snapshotReads, reverifyReads } = promiseThenSyncArraySecrets([LEAK]);
    const events: TurnEvent[] = [];
    const rt = makePi(stopProvider(`saw ${LEAK}`), secrets, clock());
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("431E", ["stop"], "dispatch"),
        signal: new AbortController().signal,
        onEvent: async (ev) => { events.push(ev); },
      });
      const blob = `${JSON.stringify(res)}\n${JSON.stringify(events)}`;
      expect(reverifyReads(), "reverifyDeferredCommitSync re-read the provider").toBeGreaterThan(0);
      expect(blob.includes(LEAK), `kind=${res.kind} events=${events.length} snapshotReads=${snapshotReads()} rotated snapshot must not leak`).toBe(false);
      expect(snapshotReads(), `snapshotSync must be read on the sync-array re-read; reads=${snapshotReads()} kind=${res.kind}`).toBeGreaterThan(0);
      expect(res.kind, `kind=${res.kind}`).toBe("decision");
      expect(JSON.stringify(res)).toContain(REDACTED);
      expect(JSON.stringify(events)).toContain(REDACTED);
      expect(events.filter((e) => e.kind === "tool_called").length).toBe(1);
    } finally {
      await rt.dispose();
    }
  });

  it("(f) failure preview: sync-array re-read with a snapshot-only credential -> 0 rotated bytes", async () => {
    const { secrets, snapshotReads, reverifyReads } = promiseThenSyncArraySecrets([LEAK]);
    const events: TurnEvent[] = [];
    const rt = makePi(invalidStopProvider(), secrets, clock());
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("431F", ["stop"], "dispatch"),
        signal: new AbortController().signal,
        onEvent: async (ev) => { events.push(ev); },
      });
      const blob = `${JSON.stringify(res)}\n${JSON.stringify(events)}`;
      expect(reverifyReads(), "reverifyDeferredCommitSync re-read the provider").toBeGreaterThan(0);
      expect(blob.includes(LEAK), `kind=${res.kind} snapshotReads=${snapshotReads()} rotated snapshot preview must not leak`).toBe(false);
      expect(snapshotReads(), `snapshotSync must be read on the sync-array re-read; reads=${snapshotReads()} kind=${res.kind}`).toBeGreaterThan(0);
      expect(res.kind).toBe("failed");
      if (res.kind === "failed") {
        expect(res.detail).toBe("invalid_arguments");
        expect(res.invalid_args_preview ?? "").toContain(REDACTED);
        expect((res.invalid_args_preview ?? "").includes(LEAK)).toBe(false);
      }
    } finally {
      await rt.dispose();
    }
  });

  it("(g) stable empty snapshotSync on the sync-array re-read still delivers the Decision", async () => {
    const { secrets, snapshotReads, reverifyReads } = promiseThenSyncArraySecrets([]);
    const rt = makePi(stopProvider("ok"), secrets, clock());
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("431G", ["stop"], "dispatch"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(reverifyReads(), "reverifyDeferredCommitSync re-read the provider").toBeGreaterThan(0);
      expect(snapshotReads(), `stable snapshotSync must still be read; reads=${snapshotReads()} kind=${res.kind}`).toBeGreaterThan(0);
      expect(res.kind, `kind=${res.kind} detail=${res.kind === "failed" ? res.detail : res.kind === "aborted" ? res.abort_reason : ""}`).toBe("decision");
    } finally {
      await rt.dispose();
    }
  });
});
