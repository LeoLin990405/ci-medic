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
const API_KEY = "sk-ant-r50-host-deadline-key";
const BASE_URL = "http://127.0.0.1:9";
const HOST_KEY = "127.0.0.1:9";
const HOST_BUDGET_MS = 30_000;
const CLOCK_START = 90_000;
// First two wrapper samples keep the full budget so request options copy a loose host cutoff.
// Later wrapper samples (preCheck / authorizeWrite) project only AUTH_REMAINING_MS left. The
// final credential confirm then burns past the live (AUTH_REMAINING - reserve) host cutoff.
const AUTH_REMAINING_MS = 1_400;
const FINAL_BURN_MS = 1_000;
const RETRY_AUTH_REMAINING_MS = 5_400;
const EARLY_WRAPPER_SAMPLES = 2;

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

function inWrapper(stack: string): boolean {
  return stack.includes("request-wrapper.ts") || stack.includes("request-wrapper.js");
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

function makeClock(
  authRemainingMs: number,
  tightened: { current: boolean },
  /** Only tighten after this many prior wire hits (so earlier attempts cannot seed the live cell). */
  afterHits: number,
  hits: FetchHit[],
): MonotonicClock {
  const authSample = CLOCK_START + HOST_BUDGET_MS - authRemainingMs;
  let wrapperSamples = 0;
  return {
    now: () => {
      const stack = new Error().stack ?? "";
      if (inProvider(stack)) return CLOCK_START;
      if (inWrapper(stack)) {
        wrapperSamples += 1;
        if (hits.length < afterHits || wrapperSamples <= EARLY_WRAPPER_SAMPLES) {
          return CLOCK_START;
        }
        tightened.current = true;
        return authSample;
      }
      return CLOCK_START;
    },
  };
}

function makeSecrets(
  hits: FetchHit[],
  whenHitsAtLeast: number,
  burnMs: number,
  burned: { current: boolean },
): SecretProvider {
  const values = [API_KEY];
  const read = (): string[] => {
    const stack = new Error().stack ?? "";
    if (
      !burned.current &&
      hits.length >= whenHitsAtLeast &&
      stack.includes("confirmCredentialAtCommit")
    ) {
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

describe("R50-01 (A1 #1 + A2 #1): final write reads the live host deadline, not a stale options copy", () => {
  it("(a) count: authorizeWrite tightens to 1,400ms then final credential burn crosses the live 1s cutoff -> 0 count bytes, pre-charge and probe rolled back", async () => {
    vi.stubEnv("NODE_ENV", "test");
    Error.stackTraceLimit = 50;
    const hits: FetchHit[] = [];
    const tightened = { current: false };
    const burned = { current: false };
    const clock = makeClock(AUTH_REMAINING_MS, tightened, 0, hits);
    const secrets = makeSecrets(hits, 0, FINAL_BURN_MS, burned);
    const fetchImpl: typeof globalThis.fetch = async (input, init) => {
      hits.push({ url: urlOf(input), bytes: bodyBytes(init) });
      return jsonResponse({ input_tokens: 10 });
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
    const key = { providerId: "anthropic", hostKey: HOST_KEY };
    const rt = AgentRuntimeFactory.create("pi", {
      provider: provider.provider,
      goalView: makeGoalView(),
      breakers,
      clock,
      secrets,
      logger: makeLogger(),
      max_steps: 1,
      max_attempts: 1,
    });
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("501A"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      const counts = hits.filter((hit) => hit.url.includes("count_tokens"));
      const countBytes = counts.reduce((sum, hit) => sum + hit.bytes, 0);
      expect(tightened.current, "post-options wrapper sample tightened the live deadline").toBe(true);
      expect(burned.current, "final credential confirm burned host time").toBe(true);
      expect(counts.length, `kind=${res.kind} detail=${detailOf(res)} count fetches`).toBe(0);
      expect(countBytes, "0 count socket bytes").toBe(0);
      expect(res.usage.input_tokens, "pre-reserved input rolled back").toBe(0);
      expect(res.usage.output_tokens, "pre-reserved output rolled back").toBe(0);
      expect(res.kind, `kind=${res.kind} detail=${detailOf(res)}`).toBe("aborted");
      if (res.kind === "aborted") expect(res.abort_reason).toBe("turn_timeout");
      expect(breakers.isOpenOrProbeBusy(key, CLOCK_START), "probe slot released").toBe(false);
    } finally {
      await rt.dispose();
      await provider.dispose();
    }
  }, 20_000);

  it("(b) first completion: authorizeWrite tightens to 1,400ms then final credential burn crosses the live 1s cutoff -> 0 completion bytes, pre-charge and probe rolled back", async () => {
    vi.stubEnv("NODE_ENV", "test");
    Error.stackTraceLimit = 50;
    const hits: FetchHit[] = [];
    const tightened = { current: false };
    const burned = { current: false };
    // afterHits=1: count may run with a loose live cell; only the completion attempt tightens.
    const clock = makeClock(AUTH_REMAINING_MS, tightened, 1, hits);
    const secrets = makeSecrets(hits, 1, FINAL_BURN_MS, burned);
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
    const key = { providerId: "anthropic", hostKey: HOST_KEY };
    const rt = AgentRuntimeFactory.create("pi", {
      provider: provider.provider,
      goalView: makeGoalView(),
      breakers,
      clock,
      secrets,
      logger: makeLogger(),
      max_steps: 1,
      max_attempts: 1,
    });
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("501B"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      const completions = hits.filter((hit) => !hit.url.includes("count_tokens"));
      const completionBytes = completions.reduce((sum, hit) => sum + hit.bytes, 0);
      expect(tightened.current, "post-options wrapper sample tightened the live deadline").toBe(true);
      expect(burned.current, "completion final secret read burned host time").toBe(true);
      expect(completions.length, `kind=${res.kind} detail=${detailOf(res)} completion fetches`).toBe(0);
      expect(completionBytes, "0 completion socket bytes").toBe(0);
      expect(res.usage.input_tokens, "pre-reserved input rolled back").toBe(0);
      expect(res.usage.output_tokens, "pre-reserved output rolled back").toBe(0);
      expect(res.kind, `kind=${res.kind} detail=${detailOf(res)}`).toBe("aborted");
      if (res.kind === "aborted") expect(res.abort_reason).toBe("turn_timeout");
      expect(breakers.isOpenOrProbeBusy(key, CLOCK_START), "probe slot released").toBe(false);
    } finally {
      await rt.dispose();
      await provider.dispose();
    }
  }, 20_000);

  it("(c) completion retry: authorizeWrite tightens to 5,400ms then final credential burn crosses the live 5s cutoff -> no retry fetch, pre-charge and probe rolled back", async () => {
    vi.stubEnv("NODE_ENV", "test");
    Error.stackTraceLimit = 50;
    const hits: FetchHit[] = [];
    const tightened = { current: false };
    const burned = { current: false };
    // afterHits=2: count + first 429 completion stay loose; only the retry tightens.
    const clock = makeClock(RETRY_AUTH_REMAINING_MS, tightened, 2, hits);
    const secrets = makeSecrets(hits, 2, FINAL_BURN_MS, burned);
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
        ...makeTurnReq("501C"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      const completions = hits.filter((hit) => !hit.url.includes("count_tokens"));
      expect(tightened.current, "post-options wrapper sample tightened the live deadline").toBe(true);
      expect(burned.current, "retry final secret read burned host time").toBe(true);
      expect(completions.length, `kind=${res.kind} detail=${detailOf(res)} completion fetches`).toBe(1);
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
