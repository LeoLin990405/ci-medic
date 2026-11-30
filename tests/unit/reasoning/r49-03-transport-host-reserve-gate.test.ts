import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  type BuiltContext,
  type GoalView,
  type Logger,
  type MonotonicClock,
  type SecretProvider,
  type TurnRequest,
  type TurnResult,
} from "../../../src/reasoning/index.js";
import { createAnthropicProvider } from "../../../src/reasoning/testing.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const API_KEY = "sk-ant-r49-host-reserve-key";
const BASE_URL = "http://127.0.0.1:9";
const HOST_KEY = "127.0.0.1:9";
const HOST_BUDGET_MS = 30_000;
const CLOCK_START = 80_000;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  Error.stackTraceLimit = 10;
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
    deadline_ms: HOST_BUDGET_MS,
  };
}

function busyWaitMs(ms: number): void {
  const shared = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(shared, 0, 0, ms);
}

function detailOf(res: TurnResult): string {
  if (res.kind === "failed") return res.detail;
  if (res.kind === "aborted") return res.abort_reason;
  return "";
}

function inProvider(stack: string): boolean {
  return stack.includes("providers.ts") || stack.includes("providers.js");
}

function bodyBytes(init: RequestInit | undefined): number {
  const body = init?.body;
  if (typeof body === "string") return Buffer.byteLength(body);
  if (body instanceof Uint8Array) return body.byteLength;
  return 0;
}

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

interface FetchHit {
  url: string;
  bytes: number;
}

/**
 * Runtime samples after the anchor project `hostRemainingMs`. Provider samples stay on the
 * original injected timestamp, so the injected latest-send line still looks far away.
 * The burn runs inside the final credential confirm (after the wrapper's earlier host check).
 */
function makeClock(hostRemainingMs: number): MonotonicClock {
  let samples = 0;
  const tight = CLOCK_START + HOST_BUDGET_MS - hostRemainingMs;
  return {
    now: () => {
      const stack = new Error().stack ?? "";
      if (inProvider(stack)) return CLOCK_START;
      samples += 1;
      if (samples === 1) return CLOCK_START;
      return tight;
    },
  };
}

function makeSecrets(hits: FetchHit[], whenHitsAtLeast: number, burnMs: number, burned: { current: boolean }): SecretProvider {
  const values = [API_KEY];
  const read = (): string[] => {
    const stack = new Error().stack ?? "";
    if (!burned.current && hits.length >= whenHitsAtLeast && stack.includes("confirmCredentialAtCommit")) {
      burned.current = true;
      busyWaitMs(burnMs);
    }
    return values;
  };
  return {
    get: (name: string) => {
      read();
      return name === "ANTHROPIC_API_KEY" ? API_KEY : undefined;
    },
    allValues: () => read(),
    getVersion: () => 1,
    snapshotSync: () => ({
      values: read(),
      get: (name: string) => (name === "ANTHROPIC_API_KEY" ? API_KEY : undefined),
    }),
  };
}

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

describe("R49-03 (A1 #3 + A2 #1): host 1s/5s cutoff is checked after the final secret read, before the wire write", () => {
  it("(a) completion's final secret read leaves < 1s of host time -> 0 completion bytes, pre-charge and probe slot rolled back", async () => {
    vi.stubEnv("NODE_ENV", "test");
    Error.stackTraceLimit = 50;
    const hits: FetchHit[] = [];
    const burned = { current: false };
    const clock = makeClock(1_855);
    const secrets = makeSecrets(hits, 1, 1_000, burned);
    const fetchImpl: typeof globalThis.fetch = async (input, init) => {
      hits.push({ url: urlOf(input), bytes: bodyBytes(init) });
      if (urlOf(input).includes("count_tokens")) return jsonResponse({ input_tokens: 10 });
      return jsonResponse({ error: { message: "nope" } }, 500);
    };
    const provider = createAnthropicProvider({
      model: "claude-test",
      base_url: BASE_URL,
      fetch: fetchImpl,
      margin_abs: 512,
      margin_pct: 0,
      max_output_tokens: 256,
      guard_tokens: 0,
      count_timeout_ms: 5000,
      attempt_timeout_ms: 30000,
    });
    const breakers = new BreakerRegistry(clock);
    const rt = AgentRuntimeFactory.create("pi", {
      provider: provider.provider,
      goalView: makeGoalView(),
      breakers,
      clock,
      secrets,
      logger: makeLogger(),
      max_steps: 1,
    });
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("493A"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      const completions = hits.filter((hit) => !hit.url.includes("count_tokens"));
      const completionBytes = completions.reduce((sum, hit) => sum + hit.bytes, 0);
      expect(burned.current, "completion final secret read burned host time").toBe(true);
      expect(completions.length, `kind=${res.kind} detail=${detailOf(res)} completion fetches`).toBe(0);
      expect(completionBytes, "0 completion socket bytes").toBe(0);
      expect(res.usage.input_tokens, "pre-reserved input rolled back").toBe(0);
      expect(res.usage.output_tokens, "pre-reserved output rolled back").toBe(0);
      expect(res.kind, `kind=${res.kind} detail=${detailOf(res)}`).toBe("aborted");
      if (res.kind === "aborted") expect(res.abort_reason).toBe("turn_timeout");
      const key = { providerId: "anthropic", hostKey: HOST_KEY };
      expect(breakers.isOpenOrProbeBusy(key, CLOCK_START), "probe slot not stuck").toBe(false);
      expect(breakers.getState(key)).not.toBe("half_open");
    } finally {
      await rt.dispose();
      await provider.dispose();
    }
  }, 20_000);

  it("(b) completion retry's final secret read leaves < 5s of host time -> no retry fetch, pre-charge and probe slot rolled back", async () => {
    vi.stubEnv("NODE_ENV", "test");
    Error.stackTraceLimit = 50;
    const hits: FetchHit[] = [];
    const burned = { current: false };
    const clock = makeClock(6_400);
    const secrets = makeSecrets(hits, 2, 1_600, burned);
    const fetchImpl: typeof globalThis.fetch = async (input, init) => {
      const url = urlOf(input);
      hits.push({ url, bytes: bodyBytes(init) });
      if (url.includes("count_tokens")) return jsonResponse({ input_tokens: 10 });
      return jsonResponse({ error: { message: "rate" } }, 429, { "retry-after": "0" });
    };
    const provider = createAnthropicProvider({
      model: "claude-test",
      base_url: BASE_URL,
      fetch: fetchImpl,
      margin_abs: 512,
      margin_pct: 0,
      max_output_tokens: 256,
      guard_tokens: 0,
      count_timeout_ms: 5000,
      attempt_timeout_ms: 30000,
    });
    const breakers = new BreakerRegistry(clock);
    const rt = AgentRuntimeFactory.create("pi", {
      provider: provider.provider,
      goalView: makeGoalView(),
      breakers,
      clock,
      secrets,
      logger: makeLogger(),
      max_steps: 1,
      max_attempts: 4,
    });
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("493B"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      const completions = hits.filter((hit) => !hit.url.includes("count_tokens"));
      expect(burned.current, "retry final secret read burned host time").toBe(true);
      expect(completions.length, `kind=${res.kind} detail=${detailOf(res)} completion fetches`).toBe(1);
      // The sent 429 keeps its conservative input reserve (count 10 + margin_abs 512).
      // The rejected retry adds nothing: output is released and input is not doubled.
      expect(res.usage.input_tokens, "retry pre-charge rolled back").toBe(10 + 512);
      expect(res.usage.output_tokens, "retry output pre-charge rolled back").toBe(0);
      expect(res.kind, `kind=${res.kind} detail=${detailOf(res)}`).toBe("aborted");
      if (res.kind === "aborted") expect(res.abort_reason).toBe("turn_timeout");
      const key = { providerId: "anthropic", hostKey: HOST_KEY };
      expect(breakers.isOpenOrProbeBusy(key, CLOCK_START), "probe slot released").toBe(false);
    } finally {
      await rt.dispose();
      await provider.dispose();
    }
  }, 20_000);
});
