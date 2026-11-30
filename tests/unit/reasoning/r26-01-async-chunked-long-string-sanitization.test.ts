import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  formatInvalidArgsPreview,
  formatToolCalledPreview,
  type BuiltContext,
  type GoalView,
  type LLMCallOptions,
  type LLMProvider,
  type Logger,
  type MonotonicClock,
  type SecretProvider,
  type TurnEvent,
  type TurnRequest,
} from "../../../src/reasoning/index.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";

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

function makeGoalView(goalId: string, allowedScope: string[]): GoalView {
  return {
    async getGoal() {
      return {
        goal_id: goalId,
        tenant_id: "default",
        fixture: "fix-math",
        scenario: "s1",
        origin: "fixture",
        state: "dispatch",
        objective: "fix test",
        allowed_scope: allowedScope,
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

function makeTurnReq(
  goalId: string,
  turnSuffix: string,
  allowedTools: TurnRequest["allowed_tools"],
  deadlineMs: number,
): TurnRequest {
  const context: BuiltContext = {
    prompt_version: "p1",
    system: "SYS",
    user: "ordinary prompt",
  };
  return {
    goal_id: goalId,
    turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${turnSuffix}`,
    phase: "dispatch",
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: allowedTools,
    context,
    budget_remaining_tokens: 100000,
    deadline_ms: deadlineMs,
  };
}

const LONG_STRING_BYTES = 990_033;

function buildVaultSecrets(count = 120): string[] {
  const out: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const tag = String(i).padStart(3, "0");
    out.push(`r26-secret-vault-entry-${tag}-ABCDEFGH1234567890-WXYZ${tag}9876543210-END${tag}`);
  }
  return out;
}

/**
 * Builds a single 990,033-byte (< 1 MiB) string containing an unterminated PEM header
 * and repeated secret fragments so synchronous full-string scanning stalls the event loop
 * across preview & replay unless chunked cooperatively with cancel/deadline checks.
 */
function buildSingleLongStringArg(secrets: readonly string[]): string {
  const header = "-----BEGIN RSA PRIVATE KEY-----\n";
  const unit = `${secrets[0]!.slice(0, 24)}|${secrets[1]!.slice(0, 24)}|${secrets[2]!.slice(0, 24)}|${secrets[3]!.slice(0, 24)}\n`;
  const targetBodyBytes = LONG_STRING_BYTES - Buffer.byteLength(header, "utf8");
  const repeats = Math.ceil(targetBodyBytes / Buffer.byteLength(unit, "utf8"));
  const body = unit.repeat(repeats).slice(0, targetBodyBytes);
  const full = `${header}${body}`;
  expect(Buffer.byteLength(full, "utf8")).toBe(LONG_STRING_BYTES);
  return full;
}

describe("R26-01 (A1 #1 / A2 Imp #1): async chunked, cancel-checked long-string preview & replay never starve kill or turn_timeout", () => {
  it("aborts a 990,033-byte single-string argument on 20 ms kill timer (< 100 ms timer fire, < 250 ms turn return, strictly 1 provider count/complete call, 0 Decisions)", async () => {
    const knownSecrets = buildVaultSecrets(120);
    const longString = buildSingleLongStringArg(knownSecrets);
    const rawArgs = {
      objective: longString,
      scope_globs: "not-an-array",
    };
    expect(Buffer.byteLength(JSON.stringify(rawArgs), "utf8")).toBeLessThan(1024 * 1024);

    let countCalls = 0;
    let streamCalls = 0;
    let killTimerFiredAtMs = -1;
    let payloadDeliveredAtMs = -1;
    const ac = new AbortController();
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const provider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r26-01-kill.local",
      model: "claude-test",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 2048,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 30000,
      requiresApiKey: false,
      countInputTokens: async () => {
        countCalls += 1;
        return { ok: true, input_tokens: 45 };
      },
      stream: async () => {
        streamCalls += 1;
        if (streamCalls === 1) {
          payloadDeliveredAtMs = performance.now();
          killTimer = setTimeout(() => {
            killTimerFiredAtMs = performance.now() - payloadDeliveredAtMs;
            ac.abort("kill");
          }, 20);
        }
        return {
          ok: true,
          text: "",
          tool_calls: [{ id: `tc_long_${streamCalls}`, name: "dispatch", raw_arguments: rawArgs }],
          usage: { input_tokens: 45, output_tokens: 12 },
          usage_present: true,
          stop_reason: "tool_use",
        };
      },
    };

    const clock: MonotonicClock = { now: () => performance.now() };
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => knownSecrets,
    };
    const rt = AgentRuntimeFactory.create("pi", {
      provider,
      goalView: makeGoalView(GOAL_A, ["dispatch", "stop"]),
      breakers: new BreakerRegistry(clock),
      clock,
      secrets,
      logger: makeLogger(),
      max_steps: 2,
    });
    await rt.start();

    const events: TurnEvent[] = [];
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq(GOAL_A, "61K1", ["dispatch", "stop"], 10_000),
        signal: ac.signal,
        onEvent: async (ev) => {
          events.push(ev);
        },
      });
      const turnReturnSincePayloadMs = performance.now() - payloadDeliveredAtMs;

      expect(killTimerFiredAtMs, `kill timer fired at ${killTimerFiredAtMs.toFixed(1)}ms`).toBeGreaterThanOrEqual(0);
      expect(killTimerFiredAtMs, `kill timer stalled to ${killTimerFiredAtMs.toFixed(1)}ms`).toBeLessThan(100);
      expect(
        turnReturnSincePayloadMs,
        `runTurn returned at ${turnReturnSincePayloadMs.toFixed(1)}ms`,
      ).toBeLessThan(250);
      expect(res.kind).toBe("aborted");
      if (res.kind === "aborted") {
        expect(res.abort_reason).toBe("kill");
      }
      expect(countCalls, "provider countInputTokens must be called strictly once (0 step-2 calls)").toBe(1);
      expect(streamCalls, "provider stream/complete must be called strictly once (0 step-2 calls)").toBe(1);
      for (const ev of events) {
        if (ev.kind === "tool_called") {
          expect(Buffer.byteLength(ev.preview, "utf8")).toBeLessThanOrEqual(8192);
          for (const s of knownSecrets) {
            expect(ev.preview).not.toContain(s);
          }
        }
      }
    } finally {
      if (killTimer !== undefined) clearTimeout(killTimer);
      await rt.dispose();
    }
  });

  it("honors the ~650 ms first-attempt provider timeout under a 1,150 ms turn deadline when upstream stalls for 1,000 ms", async () => {
    let countCalls = 0;
    let streamCalls = 0;
    let seenStreamTimeoutMs: number | undefined;
    let streamTimedOut = false;

    const provider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r26-01-attempt-timeout.local",
      model: "claude-test",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 2048,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 30000,
      requiresApiKey: false,
      countInputTokens: async () => {
        countCalls += 1;
        return { ok: true, input_tokens: 45 };
      },
      stream: async (_payload, optsOrSignal) => {
        streamCalls += 1;
        const opts = optsOrSignal instanceof AbortSignal ? undefined : (optsOrSignal as LLMCallOptions);
        const sig = optsOrSignal instanceof AbortSignal ? optsOrSignal : optsOrSignal.signal;
        const timeoutMs = opts?.timeoutMs ?? 30000;
        seenStreamTimeoutMs = timeoutMs;

        // Realistic transport honors `opts.timeoutMs`: a 1,000 ms stall exceeds the ~650 ms
        // first-attempt timeout clamp (`1150 - FIRST_ATTEMPT_BUFFER_MS(500)`) and times out early.
        const outcome = await new Promise<"done" | "timeout" | "aborted">((resolve) => {
          if (sig.aborted) {
            resolve("aborted");
            return;
          }
          const slowTimer = setTimeout(() => {
            clearTimeout(toTimer);
            sig.removeEventListener("abort", onAbort);
            resolve("done");
          }, 1000);
          const toTimer = setTimeout(() => {
            clearTimeout(slowTimer);
            sig.removeEventListener("abort", onAbort);
            resolve("timeout");
          }, timeoutMs);
          const onAbort = (): void => {
            clearTimeout(slowTimer);
            clearTimeout(toTimer);
            resolve("aborted");
          };
          sig.addEventListener("abort", onAbort, { once: true });
        });

        if (outcome === "aborted") {
          return { ok: false, error_kind: "aborted", wire_sent: true };
        }
        if (outcome === "timeout") {
          streamTimedOut = true;
          return { ok: false, error_kind: "unknown_outcome", timed_out: true, wire_sent: true };
        }
        return {
          ok: true,
          text: "",
          tool_calls: [{ id: "tc_never", name: "stop", raw_arguments: { reason_code: "bad_input", summary: "late" } }],
          usage: { input_tokens: 45, output_tokens: 12 },
          usage_present: true,
          stop_reason: "tool_use",
        };
      },
    };

    const clock: MonotonicClock = { now: () => performance.now() };
    const secrets: SecretProvider = { get: () => undefined, allValues: () => [] };
    const rt = AgentRuntimeFactory.create("pi", {
      provider,
      goalView: makeGoalView(GOAL_A, ["dispatch", "stop"]),
      breakers: new BreakerRegistry(clock),
      clock,
      secrets,
      logger: makeLogger(),
      max_steps: 2,
    });
    await rt.start();

    try {
      const startWallMs = performance.now();
      const res = await rt.runtime.runTurn({
        ...makeTurnReq(GOAL_A, "61AT", ["dispatch", "stop"], 1150),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      const elapsedMs = performance.now() - startWallMs;

      expect(seenStreamTimeoutMs, `expected ~650ms first-attempt timeout, got ${String(seenStreamTimeoutMs)}`).toBeDefined();
      expect(seenStreamTimeoutMs!).toBeGreaterThanOrEqual(450);
      expect(seenStreamTimeoutMs!).toBeLessThanOrEqual(675);
      expect(streamTimedOut).toBe(true);
      expect(elapsedMs, `attempt timeout should return well before 1000ms stall, took ${elapsedMs.toFixed(1)}ms`).toBeLessThan(950);
      expect(res.kind).toBe("aborted");
      if (res.kind === "aborted") {
        expect(res.abort_reason).toBe("turn_timeout");
      }
      expect(countCalls).toBe(1);
      expect(streamCalls).toBe(1);
    } finally {
      await rt.dispose();
    }
  });

  it("aborts a 990,033-byte single-string argument when crossing the real 1,150 ms turn_timeout deadline during async chunked sanitization (not via 5 s trailing gate)", async () => {
    const knownSecrets = buildVaultSecrets(120);
    const longString = buildSingleLongStringArg(knownSecrets);
    const rawArgs = {
      objective: longString,
      scope_globs: "not-an-array",
    };
    expect(Buffer.byteLength(JSON.stringify(rawArgs), "utf8")).toBeLessThan(1024 * 1024);

    let countCalls = 0;
    let streamCalls = 0;
    let postDeadlineProviderCalls = 0;
    let deadlineWallMs = 0;
    let seenStreamTimeoutMs: number | undefined;
    let streamElapsedMs = -1;
    let step1StreamDelivered = false;
    let delayedForSanitize = false;
    let sanitizationEnteredAtMs = -1;

    // Realistic provider strictly honors `opts.timeoutMs`: step-1 stream completes in 450 ms
    // (< ~650 ms first-attempt timeout clamp under deadline_ms = 1150). Then post-stream
    // secret refresh aligns entry into message_end async chunked sanitization to ~60 ms
    // before `deadlineWallMs` so sanitization genuinely crosses the real turn deadline
    // before emitting any tool_called/tool_returned event (proving step-2's 5 s gate is never reached).
    const provider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r26-01-timeout.local",
      model: "claude-test",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 2048,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 30000,
      requiresApiKey: false,
      countInputTokens: async (_payload, optsOrSignal) => {
        countCalls += 1;
        const opts = optsOrSignal instanceof AbortSignal ? undefined : (optsOrSignal as LLMCallOptions);
        if (opts && opts.timeoutMs <= 0) {
          return { ok: false, error_kind: "unknown_outcome", timed_out: true };
        }
        if (deadlineWallMs > 0 && performance.now() >= deadlineWallMs) {
          postDeadlineProviderCalls += 1;
        }
        return { ok: true, input_tokens: 45 };
      },
      stream: async (_payload, optsOrSignal) => {
        streamCalls += 1;
        const opts = optsOrSignal instanceof AbortSignal ? undefined : (optsOrSignal as LLMCallOptions);
        const sig = optsOrSignal instanceof AbortSignal ? optsOrSignal : optsOrSignal.signal;
        const timeoutMs = opts?.timeoutMs ?? 30000;
        seenStreamTimeoutMs = timeoutMs;
        if (deadlineWallMs > 0 && performance.now() >= deadlineWallMs) {
          postDeadlineProviderCalls += 1;
        }
        if (streamCalls === 1) {
          const t0 = performance.now();
          const outcome = await new Promise<"done" | "timeout" | "aborted">((resolve) => {
            if (sig.aborted) {
              resolve("aborted");
              return;
            }
            const delayTimer = setTimeout(() => {
              clearTimeout(toTimer);
              sig.removeEventListener("abort", onAbort);
              resolve("done");
            }, 450);
            const toTimer = setTimeout(() => {
              clearTimeout(delayTimer);
              sig.removeEventListener("abort", onAbort);
              resolve("timeout");
            }, timeoutMs);
            const onAbort = (): void => {
              clearTimeout(delayTimer);
              clearTimeout(toTimer);
              resolve("aborted");
            };
            sig.addEventListener("abort", onAbort, { once: true });
          });
          streamElapsedMs = performance.now() - t0;
          if (outcome === "aborted") {
            return { ok: false, error_kind: "aborted", wire_sent: true };
          }
          if (outcome === "timeout") {
            return { ok: false, error_kind: "unknown_outcome", timed_out: true, wire_sent: true };
          }
          step1StreamDelivered = true;
        }
        return {
          ok: true,
          text: "",
          tool_calls: [{ id: `tc_to_${streamCalls}`, name: "dispatch", raw_arguments: rawArgs }],
          usage: { input_tokens: 45, output_tokens: 12 },
          usage_present: true,
          stop_reason: "tool_use",
        };
      },
    };

    const clock: MonotonicClock = { now: () => performance.now() };
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: async () => {
        if (step1StreamDelivered && !delayedForSanitize) {
          delayedForSanitize = true;
          const waitMs = Math.max(0, deadlineWallMs - 60 - performance.now());
          if (waitMs > 0) {
            await new Promise<void>((resolve) => setTimeout(resolve, waitMs));
          }
          sanitizationEnteredAtMs = performance.now();
        }
        return knownSecrets;
      },
    };
    const rt = AgentRuntimeFactory.create("pi", {
      provider,
      goalView: makeGoalView(GOAL_A, ["dispatch", "stop"]),
      breakers: new BreakerRegistry(clock),
      clock,
      secrets,
      logger: makeLogger(),
      max_steps: 2,
    });
    await rt.start();

    const events: TurnEvent[] = [];
    try {
      const startWallMs = performance.now();
      deadlineWallMs = startWallMs + 1150;
      const res = await rt.runtime.runTurn({
        ...makeTurnReq(GOAL_A, "61T1", ["dispatch", "stop"], 1150),
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          events.push(ev);
        },
      });
      const returnedAtMs = performance.now();
      const overshootMs = returnedAtMs - deadlineWallMs;

      expect(seenStreamTimeoutMs).toBeDefined();
      expect(seenStreamTimeoutMs!).toBeGreaterThanOrEqual(450);
      expect(seenStreamTimeoutMs!).toBeLessThanOrEqual(675);
      expect(streamElapsedMs).toBeGreaterThanOrEqual(400);
      expect(streamElapsedMs).toBeLessThan(seenStreamTimeoutMs!);
      expect(sanitizationEnteredAtMs).toBeGreaterThan(0);
      expect(
        deadlineWallMs - sanitizationEnteredAtMs,
        `expected sanitization to begin strictly before deadline (remaining=${(deadlineWallMs - sanitizationEnteredAtMs).toFixed(1)}ms)`,
      ).toBeGreaterThan(20);
      expect(res.kind).toBe("aborted");
      if (res.kind === "aborted") {
        expect(res.abort_reason).toBe("turn_timeout");
      }
      // Prove abort happened strictly by crossing the real 1,150 ms turn deadline during
      // message_end async chunked sanitization (0 tool events emitted => step-2 5 s gate never entered).
      expect(events.length, "0 tool_called/tool_returned events prove abort happened inside sanitization, not at step-2 5 s gate").toBe(0);
      expect(
        overshootMs,
        `turn_timeout must cross the real 1,150ms deadline (overshoot=${overshootMs.toFixed(1)}ms)`,
      ).toBeGreaterThanOrEqual(-10);
      expect(
        overshootMs,
        `turn_timeout returned ${overshootMs.toFixed(1)}ms past real 1,150ms deadline`,
      ).toBeLessThan(250);
      expect(postDeadlineProviderCalls, "0 post-deadline provider calls allowed").toBe(0);
      expect(countCalls).toBe(1);
      expect(streamCalls).toBe(1);
    } finally {
      await rt.dispose();
    }
  });

  it("bounds plain 990,033-byte preview projection without scanning megabytes or splitting a secret/PEM span across the maxBytes cut boundary", async () => {
    const vaultSecrets = buildVaultSecrets(120);
    const boundarySecret = "sk-ant-api03-BOUNDARYSECRET1234567890ABCDEF";
    const knownSecret = vaultSecrets[0]!;
    // Place secrets straddling both the 2048-byte (invalid_args) and 8192-byte (tool_called) boundaries
    // separated by spaces so they are distinct bounded secrets inside a plain 990,033-byte string.
    const prefixA = `${"a".repeat(2019)} `;
    const midB = ` ${"b".repeat(8148 - prefixA.length - boundarySecret.length - 1)} `;
    const tail = ` ${"c".repeat(
      LONG_STRING_BYTES - prefixA.length - boundarySecret.length - midB.length - knownSecret.length - 1,
    )}`;
    const longPlain = `${prefixA}${boundarySecret}${midB}${knownSecret}${tail}`;
    expect(Buffer.byteLength(longPlain, "utf8")).toBe(LONG_STRING_BYTES);

    const rawArgs = { reason_code: "bad_input", summary: longPlain };

    let timerElapsedMs = -1;
    const tTimerStart = performance.now();
    const timerDone = new Promise<void>((resolve) => {
      setTimeout(() => {
        timerElapsedMs = performance.now() - tTimerStart;
        resolve();
      }, 10);
    });

    const t0 = performance.now();
    const invalidPreview = formatInvalidArgsPreview("stop", rawArgs, vaultSecrets);
    const calledPreview = formatToolCalledPreview("stop", rawArgs, vaultSecrets);
    const syncMs = performance.now() - t0;
    await timerDone;

    expect(syncMs, `bounded preview took ${syncMs.toFixed(1)}ms`).toBeLessThan(25);
    expect(timerElapsedMs, `10ms timer stalled to ${timerElapsedMs.toFixed(1)}ms`).toBeLessThan(100);
    expect(Buffer.byteLength(invalidPreview, "utf8")).toBeLessThanOrEqual(2048);
    expect(Buffer.byteLength(calledPreview, "utf8")).toBeLessThanOrEqual(8192);
    // Neither secret nor any >= 8-byte fragment may leak across the cut boundary.
    expect(invalidPreview).not.toContain("BOUNDARY");
    expect(invalidPreview).not.toContain("sk-ant-api");
    expect(calledPreview).not.toContain("BOUNDARY");
    expect(calledPreview).not.toContain("r26-secret");
    expect(calledPreview).not.toContain("ABCDEFGH");
  });

  it("aborts during step-2 replay sanitization of a plain 990,033-byte argument on 20 ms kill timer before step-2 countTokens/complete can fire", async () => {
    const knownSecrets = buildVaultSecrets(120);
    // Plain 990,033-byte string (NO PEM header): step-1 bounded preview finishes fast,
    // then step-2 prepareRequest replay sanitization must yield cooperatively and cancel on kill.
    const prefix = "plain-prefix-text-".repeat(1000); // > 16 KiB safe plain prefix
    const tailUnit = `${knownSecrets[0]!.slice(0, 24)}|${knownSecrets[1]!.slice(0, 24)}|${knownSecrets[2]!.slice(0, 24)}\n`;
    const remaining = LONG_STRING_BYTES - Buffer.byteLength(prefix, "utf8");
    const longPlainReplay = `${prefix}${tailUnit.repeat(Math.ceil(remaining / Buffer.byteLength(tailUnit, "utf8"))).slice(0, remaining)}`;
    expect(Buffer.byteLength(longPlainReplay, "utf8")).toBe(LONG_STRING_BYTES);

    const rawArgs = {
      objective: longPlainReplay,
      scope_globs: "not-an-array",
    };

    let countCalls = 0;
    let streamCalls = 0;
    let killTimerFiredAtMs = -1;
    let replayArmedAtMs = -1;
    const ac = new AbortController();
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const provider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r26-01-replay-kill.local",
      model: "claude-test",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 2048,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 30000,
      requiresApiKey: false,
      countInputTokens: async () => {
        countCalls += 1;
        return { ok: true, input_tokens: 45 };
      },
      stream: async () => {
        streamCalls += 1;
        return {
          ok: true,
          text: "",
          tool_calls: [{ id: `tc_rpl_${streamCalls}`, name: "dispatch", raw_arguments: rawArgs }],
          usage: { input_tokens: 45, output_tokens: 12 },
          usage_present: true,
          stop_reason: "tool_use",
        };
      },
    };

    const clock: MonotonicClock = { now: () => performance.now() };
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => knownSecrets,
    };
    const rt = AgentRuntimeFactory.create("pi", {
      provider,
      goalView: makeGoalView(GOAL_A, ["dispatch", "stop"]),
      breakers: new BreakerRegistry(clock),
      clock,
      secrets,
      logger: makeLogger(),
      max_steps: 2,
    });
    await rt.start();

    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq(GOAL_A, "61R1", ["dispatch", "stop"], 10_000),
        signal: ac.signal,
        onEvent: async (ev) => {
          if (ev.kind === "tool_returned" && killTimer === undefined) {
            replayArmedAtMs = performance.now();
            killTimer = setTimeout(() => {
              killTimerFiredAtMs = performance.now() - replayArmedAtMs;
              ac.abort("kill");
            }, 20);
          }
        },
      });
      const returnSinceReplayArmedMs = performance.now() - replayArmedAtMs;

      expect(killTimerFiredAtMs, `replay kill timer fired at ${killTimerFiredAtMs.toFixed(1)}ms`).toBeGreaterThanOrEqual(0);
      expect(killTimerFiredAtMs, `replay kill timer stalled to ${killTimerFiredAtMs.toFixed(1)}ms`).toBeLessThan(100);
      expect(
        returnSinceReplayArmedMs,
        `runTurn returned ${returnSinceReplayArmedMs.toFixed(1)}ms after replay start`,
      ).toBeLessThan(250);
      expect(res.kind).toBe("aborted");
      if (res.kind === "aborted") {
        expect(res.abort_reason).toBe("kill");
      }
      expect(countCalls, "0 step-2 countInputTokens calls allowed after kill during replay").toBe(1);
      expect(streamCalls, "0 step-2 complete/stream calls allowed after kill during replay").toBe(1);
    } finally {
      if (killTimer !== undefined) clearTimeout(killTimer);
      await rt.dispose();
    }
  });
});
