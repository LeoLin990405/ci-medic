import {
  Agent as HttpAgent,
  createServer as createHttpServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from "node:http";
import type { Socket } from "node:net";
import { duplexPair, type Duplex } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  LLMProviderFactory,
  type BuiltContext,
  type GoalView,
  type LLMProvider,
  type Logger,
  type MonotonicClock,
  type TurnRequest,
} from "../../../src/reasoning/index.js";
import { createStepExecutor, setTestSleep } from "../../../src/reasoning/testing.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";

function turnId(n: number): string {
  return `turn_01ARZ3NDEKTSV4RRFFQ69GI${String(n).padStart(2, "0")}`;
}

const openServers: HttpServer[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (openServers.length > 0) {
    const s = openServers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

function asAgentSocket(duplex: Duplex): Socket {
  const sock = duplex as unknown as Socket & Record<string, unknown>;
  if (typeof sock.setKeepAlive !== "function") sock.setKeepAlive = () => sock;
  if (typeof sock.setNoDelay !== "function") sock.setNoDelay = () => sock;
  if (typeof sock.setTimeout !== "function") sock.setTimeout = () => sock;
  if (typeof sock.ref !== "function") sock.ref = () => sock;
  if (typeof sock.unref !== "function") sock.unref = () => sock;
  return sock;
}

function attachPeerPropagation(a: Duplex, b: Duplex): void {
  a.once("close", () => {
    if (!b.destroyed) b.destroy();
  });
  b.once("close", () => {
    if (!a.destroyed) a.destroy();
  });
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
        evidence: [],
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
    deadline_ms: 15_000,
    ...overrides,
  };
}

function openAiDecisionSse(callId: string, reason: string): string {
  const argsJson = JSON.stringify({ size: "small", reason });
  const events = [
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { type: "function_call", id: "fc_1", call_id: callId, name: "classify", arguments: "" },
    },
    {
      type: "response.function_call_arguments.done",
      output_index: 0,
      item_id: "fc_1",
      arguments: argsJson,
    },
    {
      type: "response.output_item.done",
      output_index: 0,
      item: { type: "function_call", id: "fc_1", call_id: callId, name: "classify", arguments: argsJson },
    },
    {
      type: "response.completed",
      response: {
        id: "resp_1",
        status: "completed",
        output: [{ type: "function_call", id: "fc_1", call_id: callId, name: "classify", arguments: argsJson }],
        usage: { input_tokens: 45, output_tokens: 10, total_tokens: 55 },
      },
    },
  ];
  return events.map((ev) => `data: ${JSON.stringify(ev)}\n\n`).join("");
}

function openBreaker(breakers: BreakerRegistry, providerId: string, hostKey: string, nowMs: number): void {
  const key = { providerId, hostKey };
  for (let i = 0; i < 5; i += 1) {
    const slot = breakers.tryClaimSendSlot(key, nowMs);
    if (slot.ok) {
      breakers.recordFailure(key, slot, "http_5xx", nowMs);
    }
  }
}

describe("R10-04 (A2 #4): isolate half-open probe slot from pre-write connection failures", () => {
  it("never consumes the half-open probe slot or resets the 30s open window on zero-byte pre-write connection failure or pre-write connect timeout (C5-LLM-02c [zero-outbound])", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const host = "r10-half-open-prewrite.local";
    let nowMs = 0;
    const clock: MonotonicClock = { now: () => nowMs };
    const breakers = new BreakerRegistry(clock);

    // 1. Real OpenAI deferred-gate path: open breaker at t=0, advance 30s -> pre-write ECONNREFUSED fails all retries
    //    without writing HTTP bytes; 1ms later, the very next turn MUST immediately probe and close the breaker!
    let mode: "fail_connect" | "ok" = "fail_connect";
    let countRequests = 0;
    let completionRequests = 0;
    let completionPreWriteFails = 0;

    const server = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (req.url === "/v1/responses/input_tokens") {
          countRequests += 1;
          res.writeHead(200, { "content-type": "application/json", connection: "close" });
          res.end(JSON.stringify({ input_tokens: 45 }));
          return;
        }
        completionRequests += 1;
        res.writeHead(200, { "content-type": "text/event-stream", connection: "close" });
        res.end(openAiDecisionSse("call_probe_ok", "probe_closed_breaker"));
      });
    });
    openServers.push(server);

    let reqPhase: "count" | "completion" = "count";
    vi.spyOn(
      HttpAgent.prototype as unknown as { createConnection: (opts: unknown) => Socket },
      "createConnection",
    ).mockImplementation(() => {
      const [clientSock, serverSock] = duplexPair();
      attachPeerPropagation(clientSock, serverSock);
      if (reqPhase === "count") {
        reqPhase = "completion";
        server.emit("connection", asAgentSocket(serverSock));
        return asAgentSocket(clientSock);
      }
      if (mode === "fail_connect") {
        completionPreWriteFails += 1;
        // Mimic a real connecting TCP socket that fails connect(2) BEFORE `connect` fires
        // so http-transport waits for `connect` and never calls authorizeWriteBoundary().
        const sock = asAgentSocket(clientSock);
        Object.defineProperty(sock, "connecting", { value: true, configurable: true });
        const err = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED", syscall: "connect" });
        queueMicrotask(() => clientSock.destroy(err));
        return sock;
      }
      server.emit("connection", asAgentSocket(serverSock));
      return asAgentSocket(clientSock);
    });

    openBreaker(breakers, "openai", host, nowMs);
    expect(breakers.getState({ providerId: "openai", hostKey: host })).toBe("open");
    nowMs = 30_000;

    const provHandle = LLMProviderFactory.create("openai", {
      model: "gpt-test",
      base_url: `http://${host}:80/v1`,
    });
    await provHandle.start();
    const rt = AgentRuntimeFactory.create("pi", {
      provider: provHandle.provider,
      goalView: makeGoalView(),
      breakers,
      secrets: {
        get: (k) => (k === "OPENAI_API_KEY" ? "sk-oai-r10-halfopen-1234567890" : undefined),
        allValues: () => ["sk-oai-r10-halfopen-1234567890"],
      },
      logger: makeLogger(),
      clock,
    });
    setTestSleep(rt.runtime, async () => {});
    await rt.start();

    const failedTurn = await rt.runtime.runTurn({
      ...makeTurnReq(1),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });

    // Zero HTTP completion bytes were sent; Turn 1 exhausted retries with 0 usage,
    // and MUST NOT have consumed the half-open probe slot or reset the 30s open timer!
    expect(completionRequests).toBe(0);
    expect(completionPreWriteFails).toBe(4);
    expect(failedTurn).toMatchObject({
      kind: "failed",
      failure: "llm_unavailable",
      detail: "retries_exhausted",
      usage: { input_tokens: 0, output_tokens: 0 },
    });
    expect(breakers.isOpenOrProbeBusy({ providerId: "openai", hostKey: host }, nowMs + 1)).toBe(false);

    // 1ms later (still far under 30s after Turn 1!), Turn 2 connects and MUST immediately probe & close!
    nowMs = 30_001;
    mode = "ok";
    reqPhase = "count";
    const probeTurn = await rt.runtime.runTurn({
      ...makeTurnReq(2),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });

    await rt.dispose();
    await provHandle.dispose();

    expect(countRequests).toBe(2);
    expect(completionRequests).toBe(1);
    expect(probeTurn.kind).toBe("decision");
    expect(breakers.getState({ providerId: "openai", hostKey: host })).toBe("closed");

    // 2. Also verify pre-write `unknown_outcome` (connect/TLS handshake timeout with wireSent === false)
    //    never consumes the half-open probe slot or resets the 30s open timer.
    let now2 = 0;
    const clock2: MonotonicClock = { now: () => now2 };
    const breakers2 = new BreakerRegistry(clock2);
    const key2 = { providerId: "openai", hostKey: "prewrite-timeout.local" };
    openBreaker(breakers2, key2.providerId, key2.hostKey, now2);
    now2 = 30_000;

    let streamMode2: "prewrite_unknown" | "real_ok" = "prewrite_unknown";
    const prov2: LLMProvider = {
      providerId: key2.providerId,
      hostKey: key2.hostKey,
      model: "gpt-test",
      maxOutputTokens: 512,
      marginPct: 0,
      marginAbs: 0,
      guardTokens: 0,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 5000,
      requiresApiKey: false,
      countsLocally: true,
      supportsDeferredSendGate: true,
      async countInputTokens() {
        return { ok: true, input_tokens: 20 };
      },
      async stream(_payload, optsOrSignal) {
        const opts = optsOrSignal instanceof AbortSignal ? { signal: optsOrSignal, timeoutMs: 5000 } : optsOrSignal;
        if (streamMode2 === "prewrite_unknown") {
          // Fails during connect/TLS handshake BEFORE authorizeWrite() is ever called!
          return { ok: false, error_kind: "unknown_outcome" };
        }
        const gate = opts.useDeferredSendGate?.();
        const auth = gate?.authorizeWrite();
        if (auth && !auth.ok) {
          return { ok: false, error_kind: auth.reason };
        }
        return {
          ok: true,
          text: "",
          tool_calls: [{ id: "c1", name: "classify", raw_arguments: { size: "small", reason: "ok" } }],
          usage: { input_tokens: 20, output_tokens: 5 },
          stop_reason: "tool_use",
        };
      },
    };
    const stepExec2 = createStepExecutor({ breakers: breakers2, sleep: async () => {} });
    const basePayload = {
      model: "gpt-test",
      system: "sys",
      messages: [{ role: "user" as const, content: "hi" }],
      tools: [],
      tool_choice: "auto" as const,
    };
    const out1 = await stepExec2({
      provider: prov2,
      payload: basePayload,
      logicalStep: 1,
      isFirstAttemptOfTurn: true,
      attemptsSoFar: 0,
      maxAttempts: 16,
      budgetRemainingTokens: 10000,
      tokensUsedSoFar: 0,
      deadlineAt: now2 + 10_000,
      signal: new AbortController().signal,
      secrets: { get: () => undefined, allValues: () => [] },
      clock: clock2,
    });
    expect(out1.terminalFailure).toEqual({ failure: "llm_unavailable", detail: "retries_exhausted" });
    expect(breakers2.isOpenOrProbeBusy(key2, now2 + 1)).toBe(false);

    now2 = 30_001;
    streamMode2 = "real_ok";
    const out2 = await stepExec2({
      provider: prov2,
      payload: basePayload,
      logicalStep: 1,
      isFirstAttemptOfTurn: true,
      attemptsSoFar: 0,
      maxAttempts: 16,
      budgetRemainingTokens: 10000,
      tokensUsedSoFar: 0,
      deadlineAt: now2 + 10_000,
      signal: new AbortController().signal,
      secrets: { get: () => undefined, allValues: () => [] },
      clock: clock2,
    });
    expect(out2.response?.ok).toBe(true);
    expect(breakers2.getState(key2)).toBe("closed");
  });

  it("ignores stale old-generation pre-write connection failures so they never consume a newer half-open probe or poison a recovered closed generation (C5-LLM-02c [old-generation])", async () => {
    // Subcase A: Attempt A starts in gen 1 (closed), hangs in pre-write connect while breaker opens (gen 2)
    // and 30s elapses; Attempt A's late pre_send_connection MUST NOT consume gen 2's half-open probe!
    {
      let nowMs = 0;
      const clock: MonotonicClock = { now: () => nowMs };
      const breakers = new BreakerRegistry(clock);
      const key = { providerId: "openai", hostKey: "stale-gen-halfopen.local" };

      let releaseStaleConnect!: () => void;
      const staleStarted = new Promise<void>((resolve) => {
        void resolve;
      });
      let markStaleStarted!: () => void;
      const staleConnectPending = new Promise<void>((r) => {
        markStaleStarted = r;
      });
      void staleStarted;

      let callNum = 0;
      const prov: LLMProvider = {
        providerId: key.providerId,
        hostKey: key.hostKey,
        model: "gpt-test",
        maxOutputTokens: 512,
        marginPct: 0,
        marginAbs: 0,
        guardTokens: 0,
        countTimeoutMs: 5000,
        attemptTimeoutMs: 5000,
        requiresApiKey: false,
        countsLocally: true,
        supportsDeferredSendGate: true,
        async countInputTokens() {
          return { ok: true, input_tokens: 20 };
        },
        async stream(_payload, optsOrSignal) {
          callNum += 1;
          const opts = optsOrSignal instanceof AbortSignal ? { signal: optsOrSignal, timeoutMs: 5000 } : optsOrSignal;
          if (callNum === 1) {
            markStaleStarted();
            await new Promise<void>((r) => {
              releaseStaleConnect = r;
            });
            return { ok: false, error_kind: "pre_send_connection" };
          }
          const gate = opts.useDeferredSendGate?.();
          const auth = gate?.authorizeWrite();
          if (auth && !auth.ok) return { ok: false, error_kind: auth.reason };
          return {
            ok: true,
            text: "",
            tool_calls: [{ id: "c_probe", name: "classify", raw_arguments: { size: "small", reason: "ok" } }],
            usage: { input_tokens: 20, output_tokens: 5 },
            stop_reason: "tool_use",
          };
        },
      };

      const stepExec = createStepExecutor({ breakers, sleep: async () => {} });
      const payload = {
        model: "gpt-test",
        system: "sys",
        messages: [{ role: "user" as const, content: "hi" }],
        tools: [],
        tool_choice: "auto" as const,
      };

      // Start stale attempt A in generation 1 (closed), with maxAttempts=1 so it exits after its 1st failure.
      const stalePromise = stepExec({
        provider: prov,
        payload,
        logicalStep: 1,
        isFirstAttemptOfTurn: true,
        attemptsSoFar: 0,
        maxAttempts: 1,
        budgetRemainingTokens: 10000,
        tokensUsedSoFar: 0,
        deadlineAt: 60_000,
        signal: new AbortController().signal,
        secrets: { get: () => undefined, allValues: () => [] },
        clock,
      });
      await staleConnectPending;

      // Meanwhile breaker opens at t=10 (gen 2), and 30s elapses -> half-open probe window open at t=30_010!
      nowMs = 10;
      openBreaker(breakers, key.providerId, key.hostKey, nowMs);
      nowMs = 30_010;
      expect(breakers.isOpenOrProbeBusy(key, nowMs)).toBe(false);

      // Now stale attempt A fails with pre_send_connection (wireSent === false)!
      releaseStaleConnect();
      await stalePromise;

      // Breaker MUST STILL allow immediate probe at t=30_011 (NOT re-opened for another 30s)!
      nowMs = 30_011;
      expect(breakers.isOpenOrProbeBusy(key, nowMs)).toBe(false);
      const probeRes = await stepExec({
        provider: prov,
        payload,
        logicalStep: 1,
        isFirstAttemptOfTurn: true,
        attemptsSoFar: 0,
        maxAttempts: 16,
        budgetRemainingTokens: 10000,
        tokensUsedSoFar: 0,
        deadlineAt: 60_000,
        signal: new AbortController().signal,
        secrets: { get: () => undefined, allValues: () => [] },
        clock,
      });
      expect(probeRes.response?.ok).toBe(true);
      expect(breakers.getState(key)).toBe("closed");
    }

    // Subcase B: Stale attempt A starts in gen 1 (closed), hangs while breaker opens -> probes -> closes (gen 4).
    // Stale pre_send_connection arriving in gen 4 MUST NOT increment gen 4's closed failure counter!
    {
      let nowMs = 0;
      const clock: MonotonicClock = { now: () => nowMs };
      const breakers = new BreakerRegistry(clock);
      const key = { providerId: "openai", hostKey: "stale-gen-closed.local" };

      let releaseStaleConnect!: () => void;
      let markStaleStarted!: () => void;
      const staleConnectPending = new Promise<void>((r) => {
        markStaleStarted = r;
      });

      const prov: LLMProvider = {
        providerId: key.providerId,
        hostKey: key.hostKey,
        model: "gpt-test",
        maxOutputTokens: 512,
        marginPct: 0,
        marginAbs: 0,
        guardTokens: 0,
        countTimeoutMs: 5000,
        attemptTimeoutMs: 5000,
        requiresApiKey: false,
        countsLocally: true,
        supportsDeferredSendGate: true,
        async countInputTokens() {
          return { ok: true, input_tokens: 20 };
        },
        async stream() {
          markStaleStarted();
          await new Promise<void>((r) => {
            releaseStaleConnect = r;
          });
          return { ok: false, error_kind: "pre_send_connection" };
        },
      };

      const stepExec = createStepExecutor({ breakers, sleep: async () => {} });
      const payload = {
        model: "gpt-test",
        system: "sys",
        messages: [{ role: "user" as const, content: "hi" }],
        tools: [],
        tool_choice: "auto" as const,
      };
      const stalePromise = stepExec({
        provider: prov,
        payload,
        logicalStep: 1,
        isFirstAttemptOfTurn: true,
        attemptsSoFar: 0,
        maxAttempts: 1,
        budgetRemainingTokens: 10000,
        tokensUsedSoFar: 0,
        deadlineAt: 60_000,
        signal: new AbortController().signal,
        secrets: { get: () => undefined, allValues: () => [] },
        clock,
      });
      await staleConnectPending;

      // Open breaker (gen 2), advance 30s, probe & recover to closed (gen 4).
      openBreaker(breakers, key.providerId, key.hostKey, 10);
      nowMs = 30_010;
      const probeSlot = breakers.tryClaimSendSlot(key, nowMs);
      expect(probeSlot.ok).toBe(true);
      if (probeSlot.ok) breakers.recordSuccess(key, probeSlot);
      expect(breakers.getState(key)).toBe("closed");

      // Release stale gen-1 pre_send_connection failure now!
      releaseStaleConnect();
      await stalePromise;

      // 4 new failures in the recovered closed generation MUST keep breaker closed (would open on 4th if stale counted)!
      for (let i = 0; i < 4; i += 1) {
        const s = breakers.tryClaimSendSlot(key, nowMs);
        expect(s.ok).toBe(true);
        if (s.ok) breakers.recordFailure(key, s, "http_5xx", nowMs);
      }
      expect(breakers.getState(key)).toBe("closed");
    }
  });

  it("still opens the closed breaker after 5 consecutive same-generation pre-write connection failures (C5-LLM-02a [connection])", async () => {
    let nowMs = 100;
    const clock: MonotonicClock = { now: () => nowMs };
    const breakers = new BreakerRegistry(clock);
    const key = { providerId: "openai", hostKey: "closed-5-connect-fails.local" };

    let connectAttempts = 0;
    let mode: "fail" | "ok" = "fail";
    const prov: LLMProvider = {
      providerId: key.providerId,
      hostKey: key.hostKey,
      model: "gpt-test",
      maxOutputTokens: 512,
      marginPct: 0,
      marginAbs: 0,
      guardTokens: 0,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 5000,
      requiresApiKey: false,
      countsLocally: true,
      supportsDeferredSendGate: true,
      async countInputTokens() {
        return { ok: true, input_tokens: 20 };
      },
      async stream(_payload, optsOrSignal) {
        connectAttempts += 1;
        if (mode === "fail") {
          return { ok: false, error_kind: "pre_send_connection" };
        }
        const opts = optsOrSignal instanceof AbortSignal ? { signal: optsOrSignal, timeoutMs: 5000 } : optsOrSignal;
        const gate = opts.useDeferredSendGate?.();
        const auth = gate?.authorizeWrite();
        if (auth && !auth.ok) return { ok: false, error_kind: auth.reason };
        return {
          ok: true,
          text: "",
          tool_calls: [{ id: "c_ok", name: "classify", raw_arguments: { size: "small", reason: "recovered" } }],
          usage: { input_tokens: 20, output_tokens: 5 },
          stop_reason: "tool_use",
        };
      },
    };

    const stepExec = createStepExecutor({ breakers, sleep: async () => {} });
    const payload = {
      model: "gpt-test",
      system: "sys",
      messages: [{ role: "user" as const, content: "hi" }],
      tools: [],
      tool_choice: "auto" as const,
    };

    // Turn 1: 4 pre_send_connection failures -> retries_exhausted, breaker still closed (4/5)
    const r1 = await stepExec({
      provider: prov,
      payload,
      logicalStep: 1,
      isFirstAttemptOfTurn: true,
      attemptsSoFar: 0,
      maxAttempts: 16,
      budgetRemainingTokens: 10000,
      tokensUsedSoFar: 0,
      deadlineAt: nowMs + 10_000,
      signal: new AbortController().signal,
      secrets: { get: () => undefined, allValues: () => [] },
      clock,
    });
    expect(r1.terminalFailure).toEqual({ failure: "llm_unavailable", detail: "retries_exhausted" });
    expect(connectAttempts).toBe(4);
    expect(breakers.getState(key)).toBe("closed");

    // Turn 2: 5th pre_send_connection failure opens breaker immediately (no extra retries -> circuit_open)
    const r2 = await stepExec({
      provider: prov,
      payload,
      logicalStep: 1,
      isFirstAttemptOfTurn: true,
      attemptsSoFar: 0,
      maxAttempts: 16,
      budgetRemainingTokens: 10000,
      tokensUsedSoFar: 0,
      deadlineAt: nowMs + 10_000,
      signal: new AbortController().signal,
      secrets: { get: () => undefined, allValues: () => [] },
      clock,
    });
    expect(r2.terminalFailure).toEqual({ failure: "llm_unavailable", detail: "circuit_open" });
    expect(connectAttempts).toBe(5);
    expect(breakers.getState(key)).toBe("open");

    // Turn 3 (while open): short-circuits with 0 attempts
    const r3 = await stepExec({
      provider: prov,
      payload,
      logicalStep: 1,
      isFirstAttemptOfTurn: true,
      attemptsSoFar: 0,
      maxAttempts: 16,
      budgetRemainingTokens: 10000,
      tokensUsedSoFar: 0,
      deadlineAt: nowMs + 10_000,
      signal: new AbortController().signal,
      secrets: { get: () => undefined, allValues: () => [] },
      clock,
    });
    expect(r3.terminalFailure).toEqual({ failure: "llm_unavailable", detail: "circuit_open" });
    expect(connectAttempts).toBe(5);

    // Advance 30s -> real probe succeeds and closes breaker!
    nowMs += 30_000;
    mode = "ok";
    const r4 = await stepExec({
      provider: prov,
      payload,
      logicalStep: 1,
      isFirstAttemptOfTurn: true,
      attemptsSoFar: 0,
      maxAttempts: 16,
      budgetRemainingTokens: 10000,
      tokensUsedSoFar: 0,
      deadlineAt: nowMs + 10_000,
      signal: new AbortController().signal,
      secrets: { get: () => undefined, allValues: () => [] },
      clock,
    });
    expect(r4.response?.ok).toBe(true);
    expect(breakers.getState(key)).toBe("closed");
  });
});
