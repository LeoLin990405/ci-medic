// Request wrapper implementing deadline gate, CLOSED D-10 budget gate, retry policy,
// attempt cap (<=16), per-attempt credential checks, conservative usage accounting,
// and BreakerRegistry integration (D5).
//
// R57 contract resolution: actual reported usage beyond its per-attempt input/output grant fails
// closed before another send; retryable count endpoint failures also affect the provider breaker
// without claiming the completion half-open probe slot.

import { addAbortListener } from "node:events";
import { payloadSha256 } from "../../shared-kernel/index.js";
import {
  SanitizationClockError,
  buildMinimalSecretSeeds,
  containsSensitiveMaterial,
  valueContainsSensitiveMaterial,
} from "../domain/sanitization.js";
import { parseAbortReason } from "../domain/turn-result.js";
import {
  ReasoningAbortError,
  type LLMCallOptions,
  type LLMErrorKind,
  type LLMProvider,
  type LLMProviderMeta,
  type LLMRequestPayload,
  type LLMStreamResult,
  type PreWriteAuthorization,
  type PreWriteVerifyResult,
  type PreWriteWireContext,
  type SecretProviderSnapshot,
  type StepExecutor,
  type StepExecutorOutcome,
  type StepExecutorRequest,
} from "../ports/ports.js";
import type { BreakerRegistry, BreakerSlot } from "./breaker.js";

class ClockReadFailure extends Error {
  constructor(cause?: unknown) {
    super("clock_error");
    this.name = "ClockReadFailure";
    if (cause !== undefined) {
      this.cause = cause;
    }
  }
}

const FIRST_ATTEMPT_MIN_MS = 1000;
const LATER_ATTEMPT_MIN_MS = 5000;
const FIRST_ATTEMPT_BUFFER_MS = 500;
const MIN_OUTPUT_TOKENS = 256;
const MAX_STEP_RETRIES = 3; // 1 initial + up to 3 retries = 4 attempts per step
const MAX_COUNT_RETRIES = 2; // 1 initial + up to 2 retries = 3 count calls per step
export const HARD_MAX_COUNT_TIMEOUT_MS = 5000;
export const HARD_MAX_ATTEMPT_TIMEOUT_MS = 60000;

export interface StepExecutorOptions {
  breakers: BreakerRegistry;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  random?: () => number;
}

function safeStartSpan(
  telemetry: StepExecutorRequest["telemetry"],
  name: string,
  attrs: Record<string, unknown>,
): ReturnType<NonNullable<StepExecutorRequest["telemetry"]>["startSpan"]> | undefined {
  if (!telemetry) return undefined;
  try {
    return telemetry.startSpan(name, attrs);
  } catch {
    return undefined;
  }
}

function safeSetAttr(
  span: ReturnType<NonNullable<StepExecutorRequest["telemetry"]>["startSpan"]> | undefined,
  key: string,
  value: unknown,
): void {
  if (!span) return;
  try {
    span.setAttr(key, value);
  } catch {
    // Telemetry errors must never affect turn control flow.
  }
}

function safeEndSpan(
  span: ReturnType<NonNullable<StepExecutorRequest["telemetry"]>["startSpan"]> | undefined,
): void {
  if (!span) return;
  try {
    span.end();
  } catch {
    // Telemetry errors must never affect turn control flow.
  }
}

function defaultAbortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted || ms <= 0) {
      resolve();
      return;
    }
    // R54-01: propagation-resistant wait so an earlier stopImmediatePropagation listener
    // can never keep a backoff asleep past a caller kill.
    const subscription = addAbortListener(signal, onAbort);
    const timer = setTimeout(() => {
      subscription[Symbol.dispose]();
      resolve();
    }, ms);
    function onAbort(): void {
      clearTimeout(timer);
      subscription[Symbol.dispose]();
      resolve();
    }
  });
}

type RacedResult<T> =
  | { aborted: true }
  | { aborted: false; ok: true; value: T }
  | { aborted: false; ok: false; error: unknown };

function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<RacedResult<T>> {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.resolve({ aborted: true });
  }
  return new Promise<RacedResult<T>>((resolve) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      resolve({ aborted: true });
    };
    // R54-01: propagation-resistant race so a caller kill always ends the wait.
    const subscription = addAbortListener(signal, onAbort);
    promise.then(
      (value) => {
        subscription[Symbol.dispose]();
        if (settled) return;
        settled = true;
        if (signal.aborted) resolve({ aborted: true });
        else resolve({ aborted: false, ok: true, value });
      },
      (error: unknown) => {
        subscription[Symbol.dispose]();
        if (settled) return;
        settled = true;
        if (signal.aborted) resolve({ aborted: true });
        else resolve({ aborted: false, ok: false, error });
      },
    );
  });
}

function isValidTokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && Number.isSafeInteger(value) && value >= 0;
}

function isValidUsage(value: unknown): value is { input_tokens: number; output_tokens: number } {
  if (!value || typeof value !== "object") return false;
  const rec = value as { input_tokens?: unknown; output_tokens?: unknown };
  return isValidTokenCount(rec.input_tokens) && isValidTokenCount(rec.output_tokens);
}

function isRetryableCompletionError(kind: LLMErrorKind): boolean {
  return kind === "http_429" || kind === "http_5xx" || kind === "pre_send_connection";
}

function isRetryableCountError(kind: Exclude<LLMErrorKind, "payload_mismatch">): boolean {
  return (
    kind === "http_429" ||
    kind === "http_5xx" ||
    kind === "unknown_outcome" ||
    kind === "pre_send_connection"
  );
}

function isCountBreakerFailure(
  kind: Exclude<LLMErrorKind, "payload_mismatch">,
  httpStatus?: number,
): boolean {
  if (kind === "pre_send_connection" || kind === "unknown_outcome") return true;
  if (kind === "http_429") return httpStatus === undefined || httpStatus === 429;
  if (kind === "http_5xx") return httpStatus === undefined || (httpStatus >= 500 && httpStatus <= 599);
  return false;
}

function computeBackoffMs(retryIndex: number, random: () => number, retryAfterMs?: number): number {
  if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
    return Math.min(retryAfterMs, 5000);
  }
  const base = Math.min(500 * 2 ** retryIndex, 4000);
  const jitter = 0.75 + random() * 0.25;
  return Math.round(base * jitter);
}

const providerMetaCache = new WeakMap<object, LLMProviderMeta>();

function resolveProviderMeta(provider: LLMProvider): LLMProviderMeta {
  const cached = providerMetaCache.get(provider as object);
  const direct = provider as Partial<LLMProviderMeta>;
  const secretName = cached?.secretName ?? direct.secretName;
  const countsLocally = cached?.countsLocally ?? direct.countsLocally;
  const meta: LLMProviderMeta = {
    providerId: cached?.providerId ?? direct.providerId ?? "wrapped",
    hostKey: cached?.hostKey ?? direct.hostKey ?? "default",
    model: cached?.model ?? direct.model ?? "c5-model",
    maxOutputTokens: cached?.maxOutputTokens ?? direct.maxOutputTokens ?? 2048,
    marginPct: cached?.marginPct ?? direct.marginPct ?? 10,
    marginAbs: cached?.marginAbs ?? direct.marginAbs ?? 512,
    guardTokens: cached?.guardTokens ?? direct.guardTokens ?? 2048,
    countTimeoutMs: cached?.countTimeoutMs ?? direct.countTimeoutMs ?? HARD_MAX_COUNT_TIMEOUT_MS,
    attemptTimeoutMs: cached?.attemptTimeoutMs ?? direct.attemptTimeoutMs ?? HARD_MAX_ATTEMPT_TIMEOUT_MS,
    requiresApiKey: cached?.requiresApiKey ?? direct.requiresApiKey ?? false,
  };
  if (secretName !== undefined) meta.secretName = secretName;
  if (countsLocally !== undefined) meta.countsLocally = countsLocally;
  return meta;
}

export function createStepExecutor(opts: StepExecutorOptions): StepExecutor {
  const random = opts.random ?? (() => Math.random());

  return async function executeStep(req: StepExecutorRequest): Promise<StepExecutorOutcome> {
    const sleep = async (ms: number, signal: AbortSignal): Promise<void> => {
      if (opts.sleep) {
        let sleepPromise: Promise<void>;
        try {
          sleepPromise = Promise.resolve(opts.sleep(ms, signal));
        } catch (err) {
          throw new ClockReadFailure(err);
        }
        const raced = await raceWithSignal(sleepPromise, signal);
        if (!raced.aborted && !raced.ok) {
          throw new ClockReadFailure(raced.error);
        }
        return;
      }
      if (typeof req.clock.sleep === "function") {
        let sleepPromise: Promise<void>;
        try {
          sleepPromise = Promise.resolve(req.clock.sleep(ms));
        } catch (err) {
          throw new ClockReadFailure(err);
        }
        const raced = await raceWithSignal(sleepPromise, signal);
        if (!raced.aborted && !raced.ok) {
          throw new ClockReadFailure(raced.error);
        }
        return;
      }
      await defaultAbortableSleep(ms, signal);
    };

    const getMeta = (): LLMProviderMeta => resolveProviderMeta(req.provider);
    const getBreakerKey = () => {
      const m = getMeta();
      return { providerId: m.providerId, hostKey: m.hostKey };
    };
    const onMeta = (meta: LLMProviderMeta): void => {
      providerMetaCache.set(req.provider as object, meta);
    };

    const usageAdded = { input_tokens: 0, output_tokens: 0 };
    // R35-03 (A1 #3 + A2 #4): once ANY confirmed-usage settlement overflows a safe-integer component
    // (per-step accumulator OR the runtime's cross-turn accumulation reported via onUsageDelta), the
    // wrapper stops immediately with adapter_internal_error and issues zero further retries.
    let usageOverflowed = false;
    const addUsage = (inDelta: number, outDelta: number): void => {
      if (inDelta === 0 && outDelta === 0) return;
      // R33-05 (A1 #5) + R34-04 (A1 #4): keep the per-step accumulator within safe-integer bounds
      // PER COMPONENT so a representable component still settles when the other overflows; the
      // runtime's checked onUsageDelta independently fails closed and preserves the safe component.
      const nextIn = usageAdded.input_tokens + inDelta;
      const nextOut = usageAdded.output_tokens + outDelta;
      if (Number.isSafeInteger(nextIn) && nextIn >= 0) {
        usageAdded.input_tokens = nextIn;
      } else {
        usageOverflowed = true;
      }
      if (Number.isSafeInteger(nextOut) && nextOut >= 0) {
        usageAdded.output_tokens = nextOut;
      } else {
        usageOverflowed = true;
      }
      if (req.onUsageDelta?.(inDelta, outDelta) === true) {
        usageOverflowed = true;
      }
    };
    let attemptsAdded = 0;
    let capAttemptsAdded = 0;
    // R52-02: the 1s/5s reserve applies only while preparing an outbound send. A terminal
    // response that already settled usage must not be reclassified as turn_timeout.
    let preparingOutboundSend = false;
    // R56-03 (A1 #2 + A2 #1): the reserve threshold of the send currently being prepared. A
    // completion retry's send gate uses the 5s LATER reserve even when attemptsAdded rolled back
    // to 0 after a pre-send connection failure, so the clock-fault and backoff classifiers reuse
    // THIS value instead of re-deriving a 1s threshold from attemptsAdded/isFirstAttemptOfTurn.
    let activeSendMinNeededMs: number | null = null;

    let lastValidClockNow: number | null = null;
    // R49-02: live host deadline for this step. Starts at the runtime's snapshot and
    // moves only earlier when a sample projects a tighter absolute time.
    let liveEffectiveDeadlineMs =
      typeof req.effectiveAbsoluteDeadlineMs === "number" &&
      Number.isFinite(req.effectiveAbsoluteDeadlineMs)
        ? req.effectiveAbsoluteDeadlineMs
        : null;
    const tightenLiveDeadline = (projected: number): void => {
      if (!Number.isFinite(projected)) return;
      if (liveEffectiveDeadlineMs !== null && projected >= liveEffectiveDeadlineMs) return;
      liveEffectiveDeadlineMs = projected;
      try {
        req.onEffectiveDeadlineTightened?.(projected);
      } catch {
        // The local cell still governs this step if the runtime callback throws.
      }
    };
    const projectHostDeadline = (sample: number): void => {
      if (typeof sample !== "number" || !Number.isFinite(sample)) return;
      tightenLiveDeadline(performance.now() + Math.max(0, req.deadlineAt - sample));
    };
    const hostDeadlineCrossed = (): boolean =>
      liveEffectiveDeadlineMs !== null && performance.now() >= liveEffectiveDeadlineMs;
    const readFiniteClockNow = (): number => {
      let now: number;
      try {
        now = req.clock.now();
      } catch (err) {
        throw new ClockReadFailure(err);
      }
      projectHostDeadline(now);
      if (typeof now !== "number" || !Number.isFinite(now)) {
        throw new ClockReadFailure();
      }
      lastValidClockNow = now;
      return now;
    };

    const readClockSafeForCleanup = (): number => {
      try {
        const now = req.clock.now();
        projectHostDeadline(now);
        if (typeof now === "number" && Number.isFinite(now)) {
          lastValidClockNow = now;
          return now;
        }
        return lastValidClockNow ?? req.deadlineAt;
      } catch {
        return lastValidClockNow ?? req.deadlineAt;
      }
    };

    // R48-01 / R49-02: the effective absolute deadline lives in the host monotonic domain
    // and follows the latest tightened sample, not the snapshot copied into the request.
    const hostRemainingMs = (): number | null => {
      if (liveEffectiveDeadlineMs === null) return null;
      return liveEffectiveDeadlineMs - performance.now();
    };
    const effectiveReserveClosed = (minMs: number): boolean => {
      const hostRem = hostRemainingMs();
      return hostRem !== null && hostRem < minMs;
    };
    const remainingMs = (): number => {
      const injected = req.deadlineAt - readFiniteClockNow();
      const hostRem = hostRemainingMs();
      if (hostRem === null) return injected;
      return Math.min(injected, hostRem);
    };

    const checkAbort = (): StepExecutorOutcome | null => {
      if (req.signal.aborted) {
        return {
          attemptsAdded,
          capAttemptsAdded,
          usageAdded,
          abortedReason: parseAbortReason(req.signal.reason),
        };
      }
      return null;
    };

    const isThenable = (value: unknown): value is PromiseLike<unknown> =>
      (typeof value === "object" || typeof value === "function") &&
      value !== null &&
      typeof (value as { then?: unknown }).then === "function";

    const isConcreteSecretVersion = (v: unknown): v is string | number =>
      (typeof v === "string" && v.length > 0) || (typeof v === "number" && Number.isFinite(v));

    const readSecretProviderVersionSync = ():
      | { ok: true; hasVersion: true; value: string | number }
      | { ok: true; hasVersion: false; value: undefined }
      | { ok: false } => {
      try {
        const providerObj = req.secrets as unknown as {
          version?: unknown;
          epoch?: unknown;
          getVersion?: () => unknown;
        };
        if (typeof providerObj.getVersion === "function") {
          const v = providerObj.getVersion();
          if (isThenable(v)) {
            v.then(
              () => {},
              () => {},
            );
            return { ok: false };
          }
          if (isConcreteSecretVersion(v)) {
            return { ok: true, hasVersion: true, value: v };
          }
          return { ok: false };
        }
        const rawVer = providerObj.version ?? providerObj.epoch;
        if (rawVer === undefined) return { ok: true, hasVersion: false, value: undefined };
        if (isConcreteSecretVersion(rawVer)) {
          return { ok: true, hasVersion: true, value: rawVer };
        }
        return { ok: false };
      } catch {
        return { ok: false };
      }
    };

    const readSecretProviderSnapshotSync = ():
      | { status: "absent" }
      | { status: "error" }
      | { status: "ok"; snapshot: SecretProviderSnapshot } => {
      try {
        const providerObj = req.secrets as unknown as {
          snapshotSync?: () => unknown;
        };
        if (typeof providerObj.snapshotSync !== "function") {
          return { status: "absent" };
        }
        const rawSnap = providerObj.snapshotSync();
        if (isThenable(rawSnap)) {
          rawSnap.then(
            () => {},
            () => {},
          );
          return { status: "error" };
        }
        if (
          !rawSnap ||
          typeof rawSnap !== "object" ||
          !Array.isArray((rawSnap as { values?: unknown }).values) ||
          typeof (rawSnap as { get?: unknown }).get !== "function"
        ) {
          return { status: "error" };
        }
        return { status: "ok", snapshot: rawSnap as SecretProviderSnapshot };
      } catch {
        return { status: "error" };
      }
    };

    let secretsGetIsSync: boolean | null = null;
    let secretsAllValuesIsSync: boolean | null = null;
    let secretPortListsActiveKey = false;

    type ApiKeyResolution =
      | { status: "ok"; apiKey: string | undefined }
      | { status: "missing" }
      | { status: "aborted" }
      | { status: "error" };

    const resolveApiKey = async (): Promise<ApiKeyResolution> => {
      if (req.signal.aborted) return { status: "aborted" };
      const meta = getMeta();
      let key: string | undefined;
      if (meta.secretName) {
        let keyPromise: Promise<string | undefined>;
        try {
          const rawKey = req.secrets.get(meta.secretName);
          const rawAsync = isThenable(rawKey);
          if (secretsGetIsSync === null) {
            secretsGetIsSync = !rawAsync;
          } else if (rawAsync) {
            secretsGetIsSync = false;
          }
          keyPromise = Promise.resolve(rawKey);
        } catch (err) {
          keyPromise = Promise.reject(err);
        }
        const racedKey = await raceWithSignal(keyPromise, req.signal);
        if (racedKey.aborted) return { status: "aborted" };
        if (!racedKey.ok) return { status: "error" };
        key = racedKey.value;
        if (typeof key === "string" && key.length > 0) {
          req.onCredentialResolved?.(key);
        }
      }
      if (req.signal.aborted) return { status: "aborted" };
      if (meta.requiresApiKey && !key) {
        return { status: "missing" };
      }
      return { status: "ok", apiKey: key };
    };

    const failFromAuth = (auth: Exclude<ApiKeyResolution, { status: "ok" }>): StepExecutorOutcome => {
      if (auth.status === "aborted") {
        return {
          attemptsAdded,
          capAttemptsAdded,
          usageAdded,
          abortedReason: parseAbortReason(req.signal.reason),
        };
      }
      if (auth.status === "error") {
        return {
          attemptsAdded,
          capAttemptsAdded,
          usageAdded,
          terminalFailure: { failure: "llm_unavailable", detail: "adapter_internal_error" },
        };
      }
      return {
        attemptsAdded,
        capAttemptsAdded,
        usageAdded,
        terminalFailure: { failure: "llm_unavailable", detail: "credential_missing" },
      };
    };

    try {
    // R53-04 (A1 #3): the whole pre-send preparation (initial gates, count_tokens reserve
    // checks, and retry backoff) is an outbound-send preparation phase. A clock throw here
    // with the 1s/5s reserve consumed is a deadline refusal (turn_timeout), not an internal
    // error; the wire-send boundary clears the flag, so post-settlement faults stay internal.
    preparingOutboundSend = true;
    // Initial pre-count checks: abort, unified cap (including pre_send_connection), deadline gate, breaker open, credentials.
    const abortedInit = checkAbort();
    if (abortedInit) return abortedInit;

    const priorCapAttempts = req.capAttemptsSoFar ?? req.attemptsSoFar;
    if (priorCapAttempts >= req.maxAttempts) {
      return {
        attemptsAdded,
        capAttemptsAdded: 0,
        usageAdded,
        terminalFailure: { failure: "llm_unavailable", detail: "attempt_cap" },
      };
    }

    const minInitMs = req.isFirstAttemptOfTurn ? FIRST_ATTEMPT_MIN_MS : LATER_ATTEMPT_MIN_MS;
    activeSendMinNeededMs = minInitMs;
    if (remainingMs() < minInitMs) {
      return { attemptsAdded, capAttemptsAdded, usageAdded, abortedReason: "turn_timeout" };
    }

    if (opts.breakers.isOpenOrProbeBusy(getBreakerKey(), readFiniteClockNow())) {
      return {
        attemptsAdded,
        capAttemptsAdded,
        usageAdded,
        terminalFailure: { failure: "llm_unavailable", detail: "circuit_open" },
      };
    }

    // R15-01 (Auditor 2 #1): Recursively scan the ENTIRE outbound LLMRequestPayload (model,
    // provider meta model for telemetry spans, system, BuiltContext user message, tools names/
    // descriptions/parameters, tool_choice, and any extra enumerable fields) against active
    // secrets + >=8-byte fragments before spans, count, attempt 0, and every retry.
    const CORE_PAYLOAD_KEYS = new Set([
      "model",
      "system",
      "messages",
      "tools",
      "tool_choice",
      "max_tokens",
    ]);

    const nonHistoryPayloadHasSecret = (
      payload: Omit<LLMRequestPayload, "max_tokens">,
      metaModel: string,
      known: readonly string[],
      seeds: readonly string[],
    ): boolean => {
      if (containsSensitiveMaterial(metaModel, known, seeds)) return true;
      if (containsSensitiveMaterial(payload.model, known, seeds)) return true;
      if (containsSensitiveMaterial(payload.system, known, seeds)) return true;
      const first = payload.messages[0];
      if (first && first.role === "user" && valueContainsSensitiveMaterial(first, known, seeds)) {
        return true;
      }
      if (valueContainsSensitiveMaterial(payload.tools, known, seeds)) return true;
      if (valueContainsSensitiveMaterial(payload.tool_choice, known, seeds)) return true;
      for (const [k, v] of Object.entries(payload as Record<string, unknown>)) {
        if (CORE_PAYLOAD_KEYS.has(k)) continue;
        if (containsSensitiveMaterial(k, known, seeds)) return true;
        if (valueContainsSensitiveMaterial(v, known, seeds)) return true;
      }
      return false;
    };

    const historyInPayloadHasSecret = (
      payload: Omit<LLMRequestPayload, "max_tokens">,
      known: readonly string[],
      seeds: readonly string[],
    ): boolean => {
      const startIndex = payload.messages[0]?.role === "user" ? 1 : 0;
      for (let i = startIndex; i < payload.messages.length; i += 1) {
        const msg = payload.messages[i];
        if (!msg) continue;
        if (valueContainsSensitiveMaterial(msg, known, seeds)) return true;
      }
      return false;
    };

    // R15-01 (Auditor 1 #2 & Auditor 2 #2): Fail closed when secrets.allValues() rejects,
    // throws, or returns a non-array; never continue sending using a stale secret snapshot.
    const collectActiveSecrets = async (
      resolvedApiKey: string | undefined,
    ): Promise<
      | { status: "aborted" }
      | { status: "deadline" }
      | { status: "error" }
      | { status: "ok"; known: string[]; freshAllValues: string[]; hadNewSecrets: boolean }
    > => {
      const merged = new Set<string>();
      const prior = req.getActiveKnownSecrets?.() ?? [];
      for (const s of prior) {
        if (typeof s === "string" && s.length > 0) merged.add(s);
      }
      const priorSize = merged.size;
      if (typeof resolvedApiKey === "string" && resolvedApiKey.length > 0) {
        merged.add(resolvedApiKey);
        req.onCredentialResolved?.(resolvedApiKey);
      }
      if (req.signal.aborted) return { status: "aborted" };
      let allPromise: Promise<string[]>;
      try {
        const rawAll = req.secrets.allValues();
        const rawAsync = isThenable(rawAll);
        if (secretsAllValuesIsSync === null) {
          secretsAllValuesIsSync = !rawAsync;
        } else if (rawAsync) {
          secretsAllValuesIsSync = false;
        }
        allPromise = Promise.resolve(rawAll);
      } catch (err) {
        // R49-02: a sync allValues that blocks past the tightened deadline, then throws,
        // is turn_timeout (or the caller abort) before any count or completion.
        if (req.signal.aborted) return { status: "aborted" };
        if (hostDeadlineCrossed()) return { status: "deadline" };
        allPromise = Promise.reject(err);
      }
      const racedAll = await raceWithSignal(allPromise, req.signal);
      if (racedAll.aborted || req.signal.aborted) return { status: "aborted" };
      if (hostDeadlineCrossed()) return { status: "deadline" };
      if (!racedAll.ok || !Array.isArray(racedAll.value)) {
        return { status: "error" };
      }
      const freshAllValues: string[] = [];
      for (const s of racedAll.value) {
        if (typeof s === "string" && s.length > 0) {
          freshAllValues.push(s);
          merged.add(s);
          req.onCredentialResolved?.(s);
        }
      }
      if (
        typeof resolvedApiKey === "string" &&
        resolvedApiKey.length > 0 &&
        freshAllValues.includes(resolvedApiKey)
      ) {
        secretPortListsActiveKey = true;
      }
      return {
        status: "ok",
        known: [...merged],
        freshAllValues,
        hadNewSecrets: merged.size > priorSize,
      };
    };

    const secretGuardFailure = (): StepExecutorOutcome => ({
      attemptsAdded,
      capAttemptsAdded,
      usageAdded,
      terminalFailure: { failure: "llm_unavailable", detail: "adapter_internal_error" },
    });

    const initAuth = await resolveApiKey();
    if (initAuth.status !== "ok") {
      return failFromAuth(initAuth);
    }

    // Step 1: Obtain input token count ONCE for this logical step (reused across retries).
    let activePayload: Omit<LLMRequestPayload, "max_tokens"> = req.payload;
    let countPayloadHash = payloadSha256(activePayload);

    // R14-01 / R15-01: Validate full outbound payload against active + newly resolved credentials
    // BEFORE telemetry spans and countInputTokens. Never mutate req.context.system / req.context.user;
    // fail closed on allValues() error or non-history match, or re-sanitize history before counting.
    const guardPayloadBeforeCount = async (
      resolvedApiKey: string | undefined,
    ): Promise<StepExecutorOutcome | null> => {
      const collected = await collectActiveSecrets(resolvedApiKey);
      if (collected.status === "aborted") {
        return {
          attemptsAdded,
          capAttemptsAdded,
          usageAdded,
          abortedReason: parseAbortReason(req.signal.reason),
        };
      }
      if (collected.status === "deadline") {
        return { attemptsAdded, capAttemptsAdded, usageAdded, abortedReason: "turn_timeout" };
      }
      if (collected.status === "error") {
        return secretGuardFailure();
      }
      const known = collected.known;
      const seeds = buildMinimalSecretSeeds(known);
      const metaModel = getMeta().model;
      if (nonHistoryPayloadHasSecret(activePayload, metaModel, known, seeds)) {
        return secretGuardFailure();
      }
      const hasHistory =
        activePayload.messages.length > (activePayload.messages[0]?.role === "user" ? 1 : 0);
      if (
        historyInPayloadHasSecret(activePayload, known, seeds) ||
        (collected.hadNewSecrets && hasHistory && req.rebuildPayloadForSecrets !== undefined)
      ) {
        if (!req.rebuildPayloadForSecrets) {
          return secretGuardFailure();
        }
        let rebuildPromise: Promise<Omit<LLMRequestPayload, "max_tokens">>;
        try {
          rebuildPromise = Promise.resolve(req.rebuildPayloadForSecrets(known));
        } catch (err) {
          rebuildPromise = Promise.reject(err);
        }
        const racedRebuild = await raceWithSignal(rebuildPromise, req.signal);
        if (racedRebuild.aborted || req.signal.aborted) {
          return {
            attemptsAdded,
            capAttemptsAdded,
            usageAdded,
            abortedReason: parseAbortReason(req.signal.reason),
          };
        }
        if (!racedRebuild.ok) {
          if (racedRebuild.error instanceof SanitizationClockError) {
            throw new ClockReadFailure(racedRebuild.error);
          }
          if (racedRebuild.error instanceof ReasoningAbortError) {
            return {
              attemptsAdded,
              capAttemptsAdded,
              usageAdded,
              abortedReason: req.signal.aborted
                ? parseAbortReason(req.signal.reason)
                : "turn_timeout",
            };
          }
          return secretGuardFailure();
        }
        if (remainingMs() <= 0) {
          return {
            attemptsAdded,
            capAttemptsAdded,
            usageAdded,
            abortedReason: "turn_timeout",
          };
        }
        const rebuilt = racedRebuild.value;
        if (
          nonHistoryPayloadHasSecret(rebuilt, metaModel, known, seeds) ||
          historyInPayloadHasSecret(rebuilt, known, seeds)
        ) {
          return secretGuardFailure();
        }
        activePayload = rebuilt;
        countPayloadHash = payloadSha256(activePayload);
      }
      return null;
    };

    const guardPayloadBeforeStream = async (
      resolvedApiKey: string | undefined,
      candidate: Omit<LLMRequestPayload, "max_tokens">,
    ): Promise<StepExecutorOutcome | null> => {
      const collected = await collectActiveSecrets(resolvedApiKey);
      if (collected.status === "aborted") {
        return {
          attemptsAdded,
          capAttemptsAdded,
          usageAdded,
          abortedReason: parseAbortReason(req.signal.reason),
        };
      }
      if (collected.status === "deadline") {
        return { attemptsAdded, capAttemptsAdded, usageAdded, abortedReason: "turn_timeout" };
      }
      if (collected.status === "error") {
        return secretGuardFailure();
      }
      const known = collected.known;
      const seeds = buildMinimalSecretSeeds(known);
      const metaModel = getMeta().model;
      // Never mutate an already-counted payload (C5-BUD-01 identity); fail closed with 0 wire sends.
      if (
        nonHistoryPayloadHasSecret(candidate, metaModel, known, seeds) ||
        historyInPayloadHasSecret(candidate, known, seeds)
      ) {
        return secretGuardFailure();
      }
      return null;
    };

    interface VerifiedWriteSnapshot {
      readonly expectedApiKey: string | undefined;
      readonly verifiedKnown: ReadonlySet<string>;
      readonly hadKeyInFreshAllValues: boolean;
      readonly secretVersion: string | number | undefined;
    }

    // R16-03 / R17-01 (Auditor 1 #1 & Auditor 2 #2): Final socket write-gate re-verification
    // executed AFTER TCP/TLS handshake completes and IMMEDIATELY BEFORE synchronous
    // `authorizeWrite()` / first HTTP byte flush. Collects active secrets FIRST and re-verifies
    // the active credential & queued auth header AFTER `collectActiveSecrets()` so revocations
    // or rotations occurring during `allValues()` are always caught.
    const verifyWriteBoundarySecrets = async (
      expectedApiKey: string | undefined,
      candidate: Omit<LLMRequestPayload, "max_tokens">,
      wireCtx: PreWriteWireContext,
      onVerified: (snapshot: VerifiedWriteSnapshot) => void,
    ): Promise<PreWriteVerifyResult> => {
      if (req.signal.aborted) {
        return { ok: false, reason: "aborted" };
      }
      const versionBefore = readSecretProviderVersionSync();
      if (!versionBefore.ok) {
        return { ok: false, reason: "secret_guard_failed" };
      }
      const meta = getMeta();

      // Step 1: Refresh active secret inventory FIRST so any revocation/rotation happening
      // during `allValues()` is observed by Step 2's credential check.
      const collected = await collectActiveSecrets(expectedApiKey);
      if (collected.status === "aborted") {
        return { ok: false, reason: "aborted" };
      }
      if (collected.status === "deadline") {
        return { ok: false, reason: "pre_send_deadline" };
      }
      if (collected.status === "error") {
        return { ok: false, reason: "secret_guard_failed" };
      }

      // Step 2: Re-verify active credential and queued wire auth header AFTER `allValues()`.
      if (meta.requiresApiKey) {
        const refreshedAuth = await resolveApiKey();
        if (refreshedAuth.status === "aborted") {
          return { ok: false, reason: "aborted" };
        }
        if (refreshedAuth.status === "missing") {
          return { ok: false, reason: "credential_missing" };
        }
        if (refreshedAuth.status === "error") {
          return { ok: false, reason: "secret_guard_failed" };
        }
        if (expectedApiKey === undefined || refreshedAuth.apiKey !== expectedApiKey) {
          return { ok: false, reason: "secret_guard_failed" };
        }
        if (secretPortListsActiveKey && !collected.freshAllValues.includes(expectedApiKey)) {
          return { ok: false, reason: "credential_missing" };
        }
        const expectedAuthHeaderKey = meta.providerId === "anthropic" ? "x-api-key" : "authorization";
        const expectedAuthHeaderVal =
          meta.providerId === "anthropic" ? refreshedAuth.apiKey : `Bearer ${refreshedAuth.apiKey}`;
        const queuedAuthVal =
          wireCtx.headers[expectedAuthHeaderKey] ??
          Object.entries(wireCtx.headers).find(
            ([k]) => k.toLowerCase() === expectedAuthHeaderKey,
          )?.[1];
        if (queuedAuthVal !== expectedAuthHeaderVal) {
          return { ok: false, reason: "secret_guard_failed" };
        }
      }

      // Step 3: Verify version/epoch and (when sync or snapshotSync) `get()`/`allValues()` did not shift during `resolveApiKey()`.
      const versionAfter = readSecretProviderVersionSync();
      if (
        !versionAfter.ok ||
        versionAfter.hasVersion !== versionBefore.hasVersion ||
        versionAfter.value !== versionBefore.value
      ) {
        return { ok: false, reason: "secret_guard_failed" };
      }
      const snapAfter = readSecretProviderSnapshotSync();
      if (snapAfter.status === "error") {
        return { ok: false, reason: "secret_guard_failed" };
      }
      if (meta.requiresApiKey && meta.secretName && secretsGetIsSync === true) {
        try {
          const liveKeyAfter = req.secrets.get(meta.secretName);
          if (isThenable(liveKeyAfter)) {
            liveKeyAfter.then(
              () => {},
              () => {},
            );
            return { ok: false, reason: "secret_guard_failed" };
          }
          if (typeof liveKeyAfter !== "string" || liveKeyAfter.length === 0) {
            return { ok: false, reason: "credential_missing" };
          }
          if (expectedApiKey === undefined || liveKeyAfter !== expectedApiKey) {
            return { ok: false, reason: "secret_guard_failed" };
          }
        } catch {
          return { ok: false, reason: "secret_guard_failed" };
        }
      }
      const knownSet = new Set<string>(collected.known);
      let hadKeyInFreshAllValues =
        typeof expectedApiKey === "string" &&
        expectedApiKey.length > 0 &&
        collected.freshAllValues.includes(expectedApiKey);
      if (snapAfter.status === "ok") {
        try {
          if (meta.requiresApiKey && meta.secretName) {
            const snapKey = snapAfter.snapshot.get(meta.secretName);
            if (isThenable(snapKey)) {
              snapKey.then(
                () => {},
                () => {},
              );
              return { ok: false, reason: "secret_guard_failed" };
            }
            if (typeof snapKey !== "string" || snapKey.length === 0) {
              return { ok: false, reason: "credential_missing" };
            }
            if (expectedApiKey === undefined || snapKey !== expectedApiKey) {
              return { ok: false, reason: "secret_guard_failed" };
            }
          }
          const snapVals = snapAfter.snapshot.values;
          if (
            meta.requiresApiKey &&
            expectedApiKey &&
            secretPortListsActiveKey &&
            !snapVals.includes(expectedApiKey)
          ) {
            return { ok: false, reason: "credential_missing" };
          }
          for (const s of snapVals) {
            if (typeof s === "string" && s.length > 0) {
              knownSet.add(s);
              req.onCredentialResolved?.(s);
            }
          }
          hadKeyInFreshAllValues =
            typeof expectedApiKey === "string" &&
            expectedApiKey.length > 0 &&
            snapVals.includes(expectedApiKey);
        } catch {
          return { ok: false, reason: "secret_guard_failed" };
        }
      }
      if (secretsAllValuesIsSync === true) {
        try {
          const liveAll = req.secrets.allValues();
          if (isThenable(liveAll)) {
            liveAll.then(
              () => {},
              () => {},
            );
            return { ok: false, reason: "secret_guard_failed" };
          }
          if (!Array.isArray(liveAll)) {
            return { ok: false, reason: "secret_guard_failed" };
          }
          if (
            meta.requiresApiKey &&
            expectedApiKey &&
            secretPortListsActiveKey &&
            !liveAll.includes(expectedApiKey)
          ) {
            return { ok: false, reason: "credential_missing" };
          }
          for (const s of liveAll) {
            if (typeof s === "string" && s.length > 0) {
              knownSet.add(s);
              req.onCredentialResolved?.(s);
            }
          }
          hadKeyInFreshAllValues =
            typeof expectedApiKey === "string" &&
            expectedApiKey.length > 0 &&
            liveAll.includes(expectedApiKey);
        } catch {
          return { ok: false, reason: "secret_guard_failed" };
        }
      }

      // R19-01 (Auditor 1 #1): Re-verify version stability AFTER all synchronous snapshot/get/allValues reads.
      const versionPostSync = readSecretProviderVersionSync();
      if (
        !versionPostSync.ok ||
        versionPostSync.hasVersion !== versionAfter.hasVersion ||
        versionPostSync.value !== versionAfter.value
      ) {
        return { ok: false, reason: "secret_guard_failed" };
      }

      const known = [...knownSet];
      const seeds = buildMinimalSecretSeeds(known);

      if (
        nonHistoryPayloadHasSecret(candidate, meta.model, known, seeds) ||
        historyInPayloadHasSecret(candidate, known, seeds)
      ) {
        return { ok: false, reason: "secret_guard_failed" };
      }
      if (wireCtx.bodyText !== undefined) {
        if (containsSensitiveMaterial(wireCtx.bodyText, known, seeds)) {
          return { ok: false, reason: "secret_guard_failed" };
        }
        try {
          const parsedWire: unknown = JSON.parse(wireCtx.bodyText);
          if (valueContainsSensitiveMaterial(parsedWire, known, seeds)) {
            return { ok: false, reason: "secret_guard_failed" };
          }
        } catch {
          // Non-JSON wire body already scanned raw above.
        }
      }
      const queryIdx = wireCtx.url.indexOf("?");
      if (
        queryIdx >= 0 &&
        containsSensitiveMaterial(wireCtx.url.slice(queryIdx + 1), known, seeds)
      ) {
        return { ok: false, reason: "secret_guard_failed" };
      }
      for (const [hdrName, hdrVal] of Object.entries(wireCtx.headers)) {
        const lower = hdrName.toLowerCase();
        if (lower === "authorization" || lower === "x-api-key" || lower === "host") continue;
        if (containsSensitiveMaterial(hdrVal, known, seeds)) {
          return { ok: false, reason: "secret_guard_failed" };
        }
      }
      if (req.signal.aborted) {
        return { ok: false, reason: "aborted" };
      }
      onVerified({
        expectedApiKey,
        verifiedKnown: knownSet,
        hadKeyInFreshAllValues,
        secretVersion: versionAfter.value,
      });
      return { ok: true };
    };

    // R17-01 / R18-01 (Auditor 1 #1 & Auditor 2 #1/#2): Synchronous credential & snapshot-version
    // gate invoked directly inside `authorizeWrite()` immediately before `req.end()` (0 awaits in
    // between) on BOTH `countInputTokens` and `stream`. Fails closed whenever either the active
    // credential (when `meta.requiresApiKey`) or `allValues()` cannot be synchronously re-verified
    // via direct sync access, `snapshotSync()`, or a concrete matching version/epoch (closing the
    // `undefined === undefined` bypass for async/unversioned `SecretProvider` ports).
    const verifyCredentialSyncAtWrite = (
      meta: LLMProviderMeta,
      expectedApiKey: string | undefined,
      verifiedSnapshot: VerifiedWriteSnapshot | null,
    ): PreWriteAuthorization => {
      if (req.signal.aborted) {
        return { ok: false, reason: "aborted" };
      }
      if (meta.countsLocally === true) {
        return { ok: true };
      }
      if (verifiedSnapshot === null || verifiedSnapshot.expectedApiKey !== expectedApiKey) {
        return { ok: false, reason: "secret_guard_failed" };
      }
      const versionBefore = readSecretProviderVersionSync();
      if (!versionBefore.ok) {
        return { ok: false, reason: "secret_guard_failed" };
      }
      if (verifiedSnapshot.secretVersion !== undefined) {
        if (!versionBefore.hasVersion || versionBefore.value !== verifiedSnapshot.secretVersion) {
          return { ok: false, reason: "secret_guard_failed" };
        }
      } else if (versionBefore.hasVersion) {
        return { ok: false, reason: "secret_guard_failed" };
      }

      let keyVerifiedSync = !meta.requiresApiKey || !meta.secretName;
      let allValuesVerifiedSync = false;

      const snapRead = readSecretProviderSnapshotSync();
      if (snapRead.status === "error") {
        return { ok: false, reason: "secret_guard_failed" };
      }
      if (snapRead.status === "ok") {
        try {
          if (meta.requiresApiKey && meta.secretName) {
            const snapKey = snapRead.snapshot.get(meta.secretName);
            if (isThenable(snapKey)) {
              snapKey.then(
                () => {},
                () => {},
              );
              return { ok: false, reason: "secret_guard_failed" };
            }
            if (typeof snapKey !== "string" || snapKey.length === 0) {
              return { ok: false, reason: "credential_missing" };
            }
            if (expectedApiKey === undefined || snapKey !== expectedApiKey) {
              return { ok: false, reason: "secret_guard_failed" };
            }
            keyVerifiedSync = true;
          }
          const snapVals = snapRead.snapshot.values;
          if (
            meta.requiresApiKey &&
            expectedApiKey &&
            verifiedSnapshot.hadKeyInFreshAllValues &&
            !snapVals.includes(expectedApiKey)
          ) {
            return { ok: false, reason: "credential_missing" };
          }
          for (const s of snapVals) {
            if (typeof s === "string" && s.length > 0 && !verifiedSnapshot.verifiedKnown.has(s)) {
              return { ok: false, reason: "secret_guard_failed" };
            }
          }
          allValuesVerifiedSync = true;
        } catch {
          return { ok: false, reason: "secret_guard_failed" };
        }
      }

      if (meta.requiresApiKey && meta.secretName && secretsGetIsSync === true) {
        try {
          const liveKey = req.secrets.get(meta.secretName);
          if (isThenable(liveKey)) {
            liveKey.then(
              () => {},
              () => {},
            );
            return { ok: false, reason: "secret_guard_failed" };
          }
          if (typeof liveKey !== "string" || liveKey.length === 0) {
            return { ok: false, reason: "credential_missing" };
          }
          if (expectedApiKey === undefined || liveKey !== expectedApiKey) {
            return { ok: false, reason: "secret_guard_failed" };
          }
          keyVerifiedSync = true;
        } catch {
          return { ok: false, reason: "secret_guard_failed" };
        }
      }
      if (secretsAllValuesIsSync === true) {
        try {
          const liveAll = req.secrets.allValues();
          if (isThenable(liveAll)) {
            liveAll.then(
              () => {},
              () => {},
            );
            return { ok: false, reason: "secret_guard_failed" };
          }
          if (!Array.isArray(liveAll)) {
            return { ok: false, reason: "secret_guard_failed" };
          }
          if (
            meta.requiresApiKey &&
            expectedApiKey &&
            verifiedSnapshot.hadKeyInFreshAllValues &&
            !liveAll.includes(expectedApiKey)
          ) {
            return { ok: false, reason: "credential_missing" };
          }
          for (const s of liveAll) {
            if (typeof s === "string" && s.length > 0 && !verifiedSnapshot.verifiedKnown.has(s)) {
              return { ok: false, reason: "secret_guard_failed" };
            }
          }
          allValuesVerifiedSync = true;
        } catch {
          return { ok: false, reason: "secret_guard_failed" };
        }
      }

      // R19-01 (Auditor 1 #1): Re-read version AFTER all synchronous snapshot/get/allValues reads
      // so a lazy refresh inside one sync read cannot leave an async companion authorized on stale version.
      const versionAfter = readSecretProviderVersionSync();
      if (
        !versionAfter.ok ||
        versionAfter.hasVersion !== versionBefore.hasVersion ||
        versionAfter.value !== versionBefore.value
      ) {
        return { ok: false, reason: "secret_guard_failed" };
      }
      if (verifiedSnapshot.secretVersion !== undefined) {
        if (!versionAfter.hasVersion || versionAfter.value !== verifiedSnapshot.secretVersion) {
          return { ok: false, reason: "secret_guard_failed" };
        }
      } else if (versionAfter.hasVersion) {
        return { ok: false, reason: "secret_guard_failed" };
      }
      const hasConcreteMatchingVersion =
        verifiedSnapshot.secretVersion !== undefined &&
        versionBefore.hasVersion &&
        versionAfter.hasVersion &&
        versionBefore.value === verifiedSnapshot.secretVersion &&
        versionAfter.value === verifiedSnapshot.secretVersion;

      if (!keyVerifiedSync && !hasConcreteMatchingVersion) {
        return { ok: false, reason: "secret_guard_failed" };
      }
      if (!allValuesVerifiedSync && !hasConcreteMatchingVersion) {
        return { ok: false, reason: "secret_guard_failed" };
      }
      if (req.signal.aborted) {
        return { ok: false, reason: "aborted" };
      }
      return { ok: true };
    };

    const initSecretGuard = await guardPayloadBeforeCount(initAuth.apiKey);
    if (initSecretGuard !== null) return initSecretGuard;

    let countedInputTokens: number | null = null;
    for (let countTry = 0; countTry <= MAX_COUNT_RETRIES; countTry += 1) {
      preparingOutboundSend = true;
      const aborted = checkAbort();
      if (aborted) return aborted;

      // Re-check breaker & deadline before fetching credentials for count.
      if (opts.breakers.isOpenOrProbeBusy(getBreakerKey(), readFiniteClockNow())) {
        return {
          attemptsAdded,
          capAttemptsAdded,
          usageAdded,
          terminalFailure: { failure: "llm_unavailable", detail: "circuit_open" },
        };
      }

      if (remainingMs() < minInitMs) {
        return { attemptsAdded, capAttemptsAdded, usageAdded, abortedReason: "turn_timeout" };
      }

      const auth = await resolveApiKey();
      if (auth.status !== "ok") {
        return failFromAuth(auth);
      }

      // Immediately after async credential fetch: re-check abort, secrets guard, breaker, and fresh monotonic deadline (R3-02, R14-01).
      const abortedAfterCountAuth = checkAbort();
      if (abortedAfterCountAuth) return abortedAfterCountAuth;

      const countSecretGuard = await guardPayloadBeforeCount(auth.apiKey);
      if (countSecretGuard !== null) return countSecretGuard;

      const abortedAfterCountGuard = checkAbort();
      if (abortedAfterCountGuard) return abortedAfterCountGuard;

      if (opts.breakers.isOpenOrProbeBusy(getBreakerKey(), readFiniteClockNow())) {
        return {
          attemptsAdded,
          capAttemptsAdded,
          usageAdded,
          terminalFailure: { failure: "llm_unavailable", detail: "circuit_open" },
        };
      }

      const freshCountRem = remainingMs();
      if (freshCountRem < minInitMs) {
        return { attemptsAdded, capAttemptsAdded, usageAdded, abortedReason: "turn_timeout" };
      }

      const countMeta = getMeta();
      const clampedCountCap = Math.min(
        HARD_MAX_COUNT_TIMEOUT_MS,
        Math.max(1, countMeta.countTimeoutMs),
      );
      const countSpan = safeStartSpan(req.telemetry, "reasoning.count_tokens", {
        provider: countMeta.providerId,
        model: countMeta.model,
        logical_step: req.logicalStep,
        attempt: countTry + 1,
      });

      // R4-02 (A1-#2/A2-C1): Re-check abort and direct monotonic clock AFTER telemetry startSpan
      // and compute fresh timeout immediately before calling provider.countInputTokens().
      const abortedBeforeCountSend = checkAbort();
      if (abortedBeforeCountSend) {
        safeEndSpan(countSpan);
        return abortedBeforeCountSend;
      }
      const postSpanCountRem = remainingMs();
      if (postSpanCountRem < minInitMs) {
        safeEndSpan(countSpan);
        return { attemptsAdded, capAttemptsAdded, usageAdded, abortedReason: "turn_timeout" };
      }
      const countTimeoutMs = Math.min(clampedCountCap, Math.max(1, postSpanCountRem - 1000));
      const clampedCountByTurnDeadline = countTimeoutMs < clampedCountCap;

      // R9-03 (A1 #3 / A2 #2): Re-check abort, monotonic clock, deadline window, AND read-only
      // shared circuit-breaker state immediately before wire write (both connect & pool-slot wait).
      // Count checks do not claim the completion half-open slot. A retryable response is recorded
      // once after the call using the generation captured before provider connect/handshake.
      const checkCountSendBoundary = (): PreWriteAuthorization => {
        if (req.signal.aborted) {
          return { ok: false, reason: "aborted" };
        }
        // R48-01: adjudicate the effective absolute deadline before the injected
        // sample, and again immediately after clock.now() returns or throws.
        if (effectiveReserveClosed(minInitMs)) {
          return { ok: false, reason: "pre_send_deadline" };
        }
        let now: number;
        try {
          now = readFiniteClockNow();
        } catch {
          if (req.signal.aborted) return { ok: false, reason: "aborted" };
          if (effectiveReserveClosed(minInitMs)) return { ok: false, reason: "pre_send_deadline" };
          return { ok: false, reason: "clock_error" };
        }
        if (req.signal.aborted) return { ok: false, reason: "aborted" };
        if (effectiveReserveClosed(minInitMs) || now >= req.deadlineAt || req.deadlineAt - now < minInitMs) {
          return { ok: false, reason: "pre_send_deadline" };
        }
        if (opts.breakers.isOpenOrProbeBusy(getBreakerKey(), now)) {
          return { ok: false, reason: "circuit_open" };
        }
        return { ok: true };
      };

      let countVerifiedSnapshot: VerifiedWriteSnapshot | null = null;
      const countOpts: LLMCallOptions = {
        signal: req.signal,
        timeoutMs: countTimeoutMs,
        clock: req.clock,
        deadlineAtMs: req.deadlineAt,
        latestSendAtMs: req.deadlineAt - minInitMs,
        getLatestSendHostDeadlineMs: () =>
          liveEffectiveDeadlineMs !== null ? liveEffectiveDeadlineMs - minInitMs : undefined,
        secrets: req.secrets,
        onMeta,
        useDeferredSendGate: () => ({
          preCheck: checkCountSendBoundary,
          verifyBeforeWrite: (wireCtx) =>
            verifyWriteBoundarySecrets(auth.apiKey, activePayload, wireCtx, (snap) => {
              countVerifiedSnapshot = snap;
            }),
          authorizeWrite: () => {
            // R18-02 (Auditor 1 #2): Pre-check boundary, run sync credential/version check, then
            // re-check abort, monotonic clock/deadline, and read-only breaker AFTER secret access
            // so slow sync `get()`/`allValues()` crossing `deadlineAt - minInitMs` writes 0 bytes.
            const preBoundary = checkCountSendBoundary();
            if (!preBoundary.ok) return preBoundary;
            const syncCheck = verifyCredentialSyncAtWrite(getMeta(), auth.apiKey, countVerifiedSnapshot);
            if (!syncCheck.ok) return syncCheck;
            const finalCountBoundary = checkCountSendBoundary();
            if (finalCountBoundary.ok) preparingOutboundSend = false;
            return finalCountBoundary;
          },
          // R34-02 (A1 #2 + A2 #2): re-confirm the credential synchronously immediately AFTER the
          // provider's final commit-clock sample (zero clock reads until req.end()). A credential
          // revoked inside that final sample rejects the write with 0 bytes.
          confirmCredentialAtCommit: () => {
            const syncCheck = verifyCredentialSyncAtWrite(getMeta(), auth.apiKey, countVerifiedSnapshot);
            if (!syncCheck.ok) return syncCheck;
            if (req.signal.aborted) return { ok: false, reason: "aborted" };
            return { ok: true };
          },
        }),
      };
      if (auth.apiKey !== undefined) countOpts.apiKey = auth.apiKey;

      // Capture before the count provider starts connecting/handshaking. A late failure must not
      // poison a breaker generation opened or recovered by a newer completion attempt.
      const countAttemptBreakerKey = getBreakerKey();
      const countAttemptStartGeneration = opts.breakers.getGeneration(countAttemptBreakerKey);
      let countPromise: ReturnType<typeof req.provider.countInputTokens>;
      try {
        countPromise = Promise.resolve(req.provider.countInputTokens(activePayload, countOpts));
      } catch (err) {
        countPromise = Promise.reject(err);
      }
      const racedCount = await raceWithSignal(countPromise, req.signal);
      if (racedCount.aborted) {
        safeEndSpan(countSpan);
        return {
          attemptsAdded,
          capAttemptsAdded,
          usageAdded,
          abortedReason: parseAbortReason(req.signal.reason),
        };
      }
      if (!racedCount.ok) {
        safeSetAttr(countSpan, "count_failed", true);
        safeEndSpan(countSpan);
        return {
          attemptsAdded,
          capAttemptsAdded,
          usageAdded,
          terminalFailure: { failure: "llm_unavailable", detail: "adapter_internal_error" },
        };
      }

      const countRes = racedCount.value;
      if (countRes.ok) {
        if (!isValidTokenCount(countRes.input_tokens)) {
          safeSetAttr(countSpan, "count_failed", true);
          safeEndSpan(countSpan);
          return {
            attemptsAdded,
            capAttemptsAdded,
            usageAdded,
            terminalFailure: { failure: "llm_unavailable", detail: "adapter_internal_error" },
          };
        }
        safeSetAttr(countSpan, "input_tokens", countRes.input_tokens);
        safeEndSpan(countSpan);
        countedInputTokens = countRes.input_tokens;
        if (countRes.counted_payload_hash !== undefined) {
          countPayloadHash = countRes.counted_payload_hash;
        }
        break;
      }

      if (countRes.http_status !== undefined) {
        safeSetAttr(countSpan, "http_status", countRes.http_status);
      }
      safeSetAttr(countSpan, "count_failed", true);
      safeEndSpan(countSpan);

      if (countRes.error_kind === "clock_error") {
        // R54-03 (A2 #3): count clock faults are always pre-wire (preCheck / authorizeWrite /
        // the transport's final commit-clock sample all run BEFORE req.end(), so 0 wire bytes).
        // authorizeWrite already cleared preparingOutboundSend, but a final-commit clock sample
        // that burns the 1s/5s host send reserve and then throws is a deadline rejection, not an
        // internal stop — re-check the reserve here so C4 sees turn_timeout (R31), while a fault
        // with the reserve intact keeps adapter_internal_error. R56-03: reuse the count send gate's
        // own minInitMs threshold rather than re-deriving it from attemptsAdded/isFirstAttemptOfTurn.
        if (effectiveReserveClosed(minInitMs)) {
          return {
            attemptsAdded,
            capAttemptsAdded,
            usageAdded,
            abortedReason: "turn_timeout",
          };
        }
        return {
          attemptsAdded,
          capAttemptsAdded,
          usageAdded,
          terminalFailure: { failure: "llm_unavailable", detail: "adapter_internal_error" },
        };
      }
      if (countRes.error_kind === "circuit_open") {
        return {
          attemptsAdded,
          capAttemptsAdded,
          usageAdded,
          terminalFailure: { failure: "llm_unavailable", detail: "circuit_open" },
        };
      }
      if (countRes.error_kind === "pre_send_deadline") {
        return {
          attemptsAdded,
          capAttemptsAdded,
          usageAdded,
          abortedReason: "turn_timeout",
        };
      }
      if (
        countRes.error_kind === "unknown_outcome" &&
        (remainingMs() <= 0 || (clampedCountByTurnDeadline && countRes.timed_out === true))
      ) {
        return {
          attemptsAdded,
          capAttemptsAdded,
          usageAdded,
          abortedReason: "turn_timeout",
        };
      }
      if (countRes.error_kind === "aborted") {
        return {
          attemptsAdded,
          capAttemptsAdded,
          usageAdded,
          abortedReason: parseAbortReason(req.signal.reason),
        };
      }
      if (countRes.error_kind === "credential_missing") {
        return {
          attemptsAdded,
          capAttemptsAdded,
          usageAdded,
          terminalFailure: { failure: "llm_unavailable", detail: "credential_missing" },
        };
      }
      if (countRes.error_kind === "secret_guard_failed") {
        return secretGuardFailure();
      }
      if (isRetryableCountError(countRes.error_kind)) {
        const countFailureAt = readClockSafeForCleanup();
        // Only count actual provider/network failures. A malformed success body is mapped to
        // http_5xx by the transport for compatibility, but status 200 is not a breaker failure.
        if (isCountBreakerFailure(countRes.error_kind, countRes.http_status)) {
          opts.breakers.recordCountFailure(
            countAttemptBreakerKey,
            countAttemptStartGeneration,
            countRes.error_kind,
            countFailureAt,
          );
        }
        if (opts.breakers.isOpenOrProbeBusy(countAttemptBreakerKey, countFailureAt)) {
          return {
            attemptsAdded,
            capAttemptsAdded,
            usageAdded,
            terminalFailure: { failure: "llm_unavailable", detail: "circuit_open" },
          };
        }
      }
      if (countRes.error_kind === "http_auth") {
        return {
          attemptsAdded,
          capAttemptsAdded,
          usageAdded,
          terminalFailure: { failure: "llm_unavailable", detail: "auth_failed" },
        };
      }
      if (!isRetryableCountError(countRes.error_kind) || countTry >= MAX_COUNT_RETRIES) {
        return {
          attemptsAdded,
          capAttemptsAdded,
          usageAdded,
          terminalFailure: { failure: "llm_unavailable", detail: "retries_exhausted" },
        };
      }
      preparingOutboundSend = true;
      await sleep(computeBackoffMs(countTry, random), req.signal);
    }

    if (countedInputTokens === null) {
      return {
        attemptsAdded,
        capAttemptsAdded,
        usageAdded,
        terminalFailure: { failure: "llm_unavailable", detail: "retries_exhausted" },
      };
    }

    // Re-read provider metadata discovered via onMeta (important for wrapped providers).
    const stepMeta = getMeta();
    const breakerKey = {
      providerId: stepMeta.providerId,
      hostKey: stepMeta.hostKey,
    };

    const margin = Math.max(
      stepMeta.marginAbs,
      Math.ceil((countedInputTokens * stepMeta.marginPct) / 100),
    );
    const reservedInput = countedInputTokens + margin;
    // R36-04 (A2 #2): the input reserve must be a representable non-negative safe integer before any
    // send slot is claimed; a fractional absolute margin (e.g. from a non-factory provider) fails closed
    // here with 0 outbound bytes and 0 usage instead of an unrepresentable mid-send pre-charge.
    if (!Number.isSafeInteger(reservedInput) || reservedInput < 0) {
      return {
        attemptsAdded,
        capAttemptsAdded,
        usageAdded,
        terminalFailure: { failure: "llm_unavailable", detail: "adapter_internal_error" },
      };
    }

    // Step 2: Completion attempt loop (1 initial + up to 3 retries).
    // D-10 retry body identity: freeze the full completion payload (including max_tokens) on
    // attempt 0 so retries within the same logical step never send a mutated body (R2-07).
    let frozenPayload: LLMRequestPayload | null = null;
    let frozenMaxTokens = 0;

    for (let retryIndex = 0; retryIndex <= MAX_STEP_RETRIES; retryIndex += 1) {
      preparingOutboundSend = true;
      const aborted = checkAbort();
      if (aborted) return aborted;

      if (priorCapAttempts + capAttemptsAdded >= req.maxAttempts) {
        return {
          attemptsAdded,
          capAttemptsAdded,
          usageAdded,
          terminalFailure: { failure: "llm_unavailable", detail: "attempt_cap" },
        };
      }

      const isFirstOfTurn = req.isFirstAttemptOfTurn && retryIndex === 0;
      const minNeeded = isFirstOfTurn ? FIRST_ATTEMPT_MIN_MS : LATER_ATTEMPT_MIN_MS;
      // R56-03: this attempt's send gate, pre-wire clock-fault handler, and backoff all reuse minNeeded.
      activeSendMinNeededMs = minNeeded;
      if (remainingMs() < minNeeded) {
        return { attemptsAdded, capAttemptsAdded, usageAdded, abortedReason: "turn_timeout" };
      }

      // Per-attempt credential check BEFORE claiming breaker slot (zero-outbound on missing key).
      const auth = await resolveApiKey();
      if (auth.status !== "ok") {
        return failFromAuth(auth);
      }

      // Immediately after async credential fetch: re-check abort, secret guard, & fresh monotonic deadline gate (R3-02, R14-01).
      const abortedAfterStreamAuth = checkAbort();
      if (abortedAfterStreamAuth) return abortedAfterStreamAuth;

      const streamSecretGuard = await guardPayloadBeforeStream(
        auth.apiKey,
        frozenPayload ?? activePayload,
      );
      if (streamSecretGuard !== null) return streamSecretGuard;

      const abortedAfterStreamGuard = checkAbort();
      if (abortedAfterStreamGuard) return abortedAfterStreamGuard;

      const rem = remainingMs();
      if (rem < minNeeded) {
        return { attemptsAdded, capAttemptsAdded, usageAdded, abortedReason: "turn_timeout" };
      }

      // Budget gate (re-evaluated before every attempt, using actual/conservative totals so far).
      const usableBudget = req.budgetRemainingTokens - stepMeta.guardTokens;
      // R36-04 (A2 #2): a missing spent counter defaults to 0 so the derived output budget stays a
      // representable integer instead of NaN (which would otherwise fail the pre-charge mid-send).
      const spentNow = (req.tokensUsedSoFar ?? 0) + usageAdded.input_tokens + usageAdded.output_tokens;
      const availableForOutput = usableBudget - spentNow - reservedInput;
      let maxTokens: number;
      if (frozenPayload === null) {
        maxTokens = Math.min(stepMeta.maxOutputTokens, availableForOutput);
        if (maxTokens < MIN_OUTPUT_TOKENS) {
          return {
            attemptsAdded,
            capAttemptsAdded,
            usageAdded,
            terminalFailure: { failure: "llm_unavailable", detail: "budget_insufficient" },
          };
        }
        frozenMaxTokens = maxTokens;
        frozenPayload = { ...activePayload, max_tokens: frozenMaxTokens };
      } else {
        if (availableForOutput < frozenMaxTokens) {
          return {
            attemptsAdded,
            capAttemptsAdded,
            usageAdded,
            terminalFailure: { failure: "llm_unavailable", detail: "budget_insufficient" },
          };
        }
        maxTokens = frozenMaxTokens;
      }

      // R35-03 (A1 #3 + A2 #4): ONE confirmed-usage settlement path for EVERY branch carrying an active
      // pre-charge reserve. Release the reserve FIRST, then add the confirmed usage per component, so an
      // overflowing component preserves the exact prior confirmed safe integer (0 leaked reserve) while
      // the representable component still settles exactly. A single net `confirmed - reserve` delta would
      // leave `priorConfirmed + reserve` in the overflowing accumulator.
      const settleConfirmedUsageWithReserve = (confirmedIn: number, confirmedOut: number): void => {
        addUsage(-reservedInput, -maxTokens);
        addUsage(confirmedIn, confirmedOut);
      };
      const usageOverflowOutcome = (res: LLMStreamResult): StepExecutorOutcome => ({
        response: res,
        attemptsAdded,
        capAttemptsAdded,
        usageAdded,
        terminalFailure: { failure: "llm_unavailable", detail: "adapter_internal_error" },
      });
      const boundViolationOutcome = (res: LLMStreamResult): StepExecutorOutcome => ({
        response: res,
        attemptsAdded,
        capAttemptsAdded,
        usageAdded,
        terminalFailure: { failure: "llm_unavailable", detail: "adapter_internal_error" },
      });
      const exceedsGrantedUsage = (usage: unknown): usage is { input_tokens: number; output_tokens: number } =>
        isValidUsage(usage) && (usage.input_tokens > reservedInput || usage.output_tokens > maxTokens);

      // Payload identity check: pre-check injected fault here and always pass countPayloadHash
      // down to the real provider so wire-level serialization is verified before bytes leave the process.
      if (req.injectPayloadMismatch) {
        const mismatchSpan = safeStartSpan(req.telemetry, "reasoning.attempt", {
          provider: stepMeta.providerId,
          model: stepMeta.model,
          payload_mismatch: true,
        });
        safeEndSpan(mismatchSpan);
        return {
          attemptsAdded,
          capAttemptsAdded,
          usageAdded,
          terminalFailure: { failure: "llm_unavailable", detail: "adapter_internal_error" },
        };
      }

      // R8-02 (A1-1/A1-2/A2-C3/A2-Imp1) + R10-04 (A2 #4): Capture attempt-start breaker generation
      // before starting connect/handshake so zero-byte pre-write failures only count in the same
      // closed generation and NEVER claim/consume a half-open probe slot or reset open timers.
      const attemptStartGeneration = opts.breakers.getGeneration(breakerKey);
      const attemptState: {
        claimedSlot: Extract<BreakerSlot, { ok: true }> | null;
        slotSettled: boolean;
        wireSent: boolean;
        gateRejectedReason:
          | "aborted"
          | "pre_send_deadline"
          | "circuit_open"
          | "clock_error"
          | "credential_missing"
          | "secret_guard_failed"
          | null;
      } = {
        claimedSlot: null,
        slotSettled: false,
        wireSent: false,
        gateRejectedReason: null,
      };

      const preCheckSendBoundary = (): PreWriteAuthorization => {
        if (req.signal.aborted) return { ok: false, reason: "aborted" };
        // R48-01: completion pre-send uses the same effective absolute deadline as count.
        if (effectiveReserveClosed(minNeeded)) return { ok: false, reason: "pre_send_deadline" };
        let now: number;
        try {
          now = readFiniteClockNow();
        } catch {
          if (req.signal.aborted) return { ok: false, reason: "aborted" };
          if (effectiveReserveClosed(minNeeded)) return { ok: false, reason: "pre_send_deadline" };
          return { ok: false, reason: "clock_error" };
        }
        if (req.signal.aborted) return { ok: false, reason: "aborted" };
        if (effectiveReserveClosed(minNeeded) || now >= req.deadlineAt || req.deadlineAt - now < minNeeded) {
          return { ok: false, reason: "pre_send_deadline" };
        }
        if (opts.breakers.isOpenOrProbeBusy(breakerKey, now)) {
          return { ok: false, reason: "circuit_open" };
        }
        return { ok: true };
      };

      const authorizeWriteBoundary = (): PreWriteAuthorization => {
        if (attemptState.wireSent) return { ok: true };
        if (req.signal.aborted) {
          attemptState.gateRejectedReason = "aborted";
          return { ok: false, reason: "aborted" };
        }
        if (effectiveReserveClosed(minNeeded)) {
          attemptState.gateRejectedReason = "pre_send_deadline";
          return { ok: false, reason: "pre_send_deadline" };
        }
        let now: number;
        try {
          now = readFiniteClockNow();
        } catch {
          if (req.signal.aborted) {
            attemptState.gateRejectedReason = "aborted";
            return { ok: false, reason: "aborted" };
          }
          if (effectiveReserveClosed(minNeeded)) {
            attemptState.gateRejectedReason = "pre_send_deadline";
            return { ok: false, reason: "pre_send_deadline" };
          }
          attemptState.gateRejectedReason = "clock_error";
          return { ok: false, reason: "clock_error" };
        }
        if (req.signal.aborted) {
          attemptState.gateRejectedReason = "aborted";
          return { ok: false, reason: "aborted" };
        }
        if (effectiveReserveClosed(minNeeded) || now >= req.deadlineAt || req.deadlineAt - now < minNeeded) {
          attemptState.gateRejectedReason = "pre_send_deadline";
          return { ok: false, reason: "pre_send_deadline" };
        }
        const slot = opts.breakers.tryClaimSendSlot(breakerKey, now);
        if (!slot.ok) {
          attemptState.gateRejectedReason = "circuit_open";
          return { ok: false, reason: "circuit_open" };
        }
        attemptState.claimedSlot = slot;
        attemptState.wireSent = true;
        attemptsAdded += 1;
        capAttemptsAdded += 1;
        preparingOutboundSend = false;
        // R4-10b (A2-Imp2): Record attempt/step live at the true wire-send boundary alongside conservative pre-charge.
        req.onAttemptSent?.();
        // Conservatively pre-charge (reservedInput + maxTokens) synchronously at the write boundary so
        // any concurrent abort/kill/timeout AFTER bytes leave retains worst-case accounting (R2-01/A2-C3).
        // R36-04 (A2 #2): verify BOTH components land in the safe-integer counters BEFORE authorizing the
        // wire write. Add the input component first; only if it succeeds add the output component. If
        // either overflows (fractional / unrepresentable reserve, or the runtime's cross-turn accumulator
        // reports overflow via onUsageDelta), roll back any partial delta, release the claimed send/probe
        // slot, and reject with a pre-send internal error: 0 bytes written, 0 usage added, and the
        // half-open probe immediately re-acquirable at the same monotonic timestamp.
        const overflowBefore = usageOverflowed;
        const usageBeforePrecharge = { input: usageAdded.input_tokens, output: usageAdded.output_tokens };
        addUsage(reservedInput, 0);
        const inputFailed = usageOverflowed && !overflowBefore;
        if (!inputFailed) {
          addUsage(0, maxTokens);
        }
        if (usageOverflowed && !overflowBefore) {
          if (!inputFailed) {
            addUsage(-reservedInput, 0);
          }
          // R37-05 (A1 Imp #3 + A2 Imp #1/#2): restore the per-step tracker to its exact pre-precharge
          // state. A reserve component that the cross-turn accumulator rejected via onUsageDelta may
          // still have landed in the representable per-step accumulator; the input-only reversal above
          // does not remove it, so a rolled-back 0-byte pre-charge would otherwise leak usageAdded.
          usageAdded.input_tokens = usageBeforePrecharge.input;
          usageAdded.output_tokens = usageBeforePrecharge.output;
          attemptState.wireSent = false;
          attemptsAdded = Math.max(0, attemptsAdded - 1);
          capAttemptsAdded = Math.max(0, capAttemptsAdded - 1);
          req.onAttemptUnsent?.("non_network");
          if (attemptState.claimedSlot !== null && !attemptState.slotSettled) {
            opts.breakers.releaseUnsentSlot(breakerKey, attemptState.claimedSlot, readClockSafeForCleanup());
            attemptState.slotSettled = true;
          }
          attemptState.claimedSlot = null;
          attemptState.gateRejectedReason = "secret_guard_failed";
          return { ok: false, reason: "secret_guard_failed" };
        }
        return { ok: true };
      };

      const ensurePostWireCommitted = (): void => {
        if (attemptState.wireSent) return;
        const slot = opts.breakers.tryClaimSendSlot(breakerKey, readClockSafeForCleanup());
        if (slot.ok) {
          attemptState.claimedSlot = slot;
        }
        attemptState.wireSent = true;
        attemptsAdded += 1;
        capAttemptsAdded += 1;
        preparingOutboundSend = false;
        req.onAttemptSent?.();
        addUsage(reservedInput, maxTokens);
      };

      const rollbackUnsentWireCommit = (reason: "pre_send_connection" | "non_network"): void => {
        if (!attemptState.wireSent) return;
        // R19-03 (Auditor 1 Imp #2): Reset wireSent & claimedSlot atomically so pre-flush rollbacks
        // are idempotent and never leave an unsent 0-byte attempt billed or holding a probe slot.
        attemptState.wireSent = false;
        attemptsAdded = Math.max(0, attemptsAdded - 1);
        if (reason !== "pre_send_connection") {
          capAttemptsAdded = Math.max(0, capAttemptsAdded - 1);
        }
        req.onAttemptUnsent?.(reason);
        addUsage(-reservedInput, -maxTokens);
        if (attemptState.claimedSlot !== null && !attemptState.slotSettled) {
          opts.breakers.releaseUnsentSlot(breakerKey, attemptState.claimedSlot, readClockSafeForCleanup());
          attemptState.slotSettled = true;
        }
        attemptState.claimedSlot = null;
      };

      const outcomeFromGateRejection = (
        reason:
          | "aborted"
          | "pre_send_deadline"
          | "circuit_open"
          | "clock_error"
          | "credential_missing"
          | "secret_guard_failed",
      ): StepExecutorOutcome => {
        if (reason === "aborted") {
          return {
            attemptsAdded,
            capAttemptsAdded,
            usageAdded,
            abortedReason: parseAbortReason(req.signal.reason),
          };
        }
        if (reason === "pre_send_deadline") {
          return {
            attemptsAdded,
            capAttemptsAdded,
            usageAdded,
            abortedReason: "turn_timeout",
          };
        }
        if (reason === "circuit_open") {
          return {
            attemptsAdded,
            capAttemptsAdded,
            usageAdded,
            terminalFailure: { failure: "llm_unavailable", detail: "circuit_open" },
          };
        }
        if (reason === "credential_missing") {
          return {
            attemptsAdded,
            capAttemptsAdded,
            usageAdded,
            terminalFailure: { failure: "llm_unavailable", detail: "credential_missing" },
          };
        }
        return {
          attemptsAdded,
          capAttemptsAdded,
          usageAdded,
          terminalFailure: { failure: "llm_unavailable", detail: "adapter_internal_error" },
        };
      };

      const initialPreCheck = preCheckSendBoundary();
      if (!initialPreCheck.ok) {
        return outcomeFromGateRejection(initialPreCheck.reason);
      }

      let attemptSpan: ReturnType<NonNullable<StepExecutorRequest["telemetry"]>["startSpan"]> | undefined;
      let retryWaitRes: { retry_after_ms?: number } | null = null;

      try {
        const clampedAttemptCap = Math.min(
          HARD_MAX_ATTEMPT_TIMEOUT_MS,
          Math.max(1, stepMeta.attemptTimeoutMs),
        );

        attemptSpan = safeStartSpan(req.telemetry, "reasoning.attempt", {
          provider: stepMeta.providerId,
          model: stepMeta.model,
          logical_step: req.logicalStep,
          attempt_number: req.attemptsSoFar + attemptsAdded + 1,
          reserved_tokens: reservedInput + maxTokens,
        });

        // R4-02 (A1-#2/A2-C1): Re-check abort, fail-closed clock, deadline, and breaker AFTER startSpan.
        const postSpanPreCheck = preCheckSendBoundary();
        if (!postSpanPreCheck.ok) {
          safeEndSpan(attemptSpan);
          return outcomeFromGateRejection(postSpanPreCheck.reason);
        }

        const postSpanRem = remainingMs();
        const attemptTimeoutMs = isFirstOfTurn
          ? Math.min(clampedAttemptCap, Math.max(1, postSpanRem - FIRST_ATTEMPT_BUFFER_MS))
          : Math.min(clampedAttemptCap, Math.max(1, postSpanRem));
        const clampedByTurnDeadline = attemptTimeoutMs < clampedAttemptCap;

        const useDeferredGate = req.provider.supportsDeferredSendGate === true;
        if (!useDeferredGate) {
          const eagerAuth = authorizeWriteBoundary();
          if (!eagerAuth.ok) {
            safeEndSpan(attemptSpan);
            return outcomeFromGateRejection(eagerAuth.reason);
          }
        }

        const preAbortSealedRef: {
          usage: { input_tokens: number; output_tokens: number } | null;
        } = { usage: null };
        let abortFrozen = req.signal.aborted;
        const onAttemptAbortFreeze = (): void => {
          abortFrozen = true;
        };
        // R54-01: propagation-resistant freeze so an earlier stopImmediatePropagation
        // listener can never keep sealing usage after a caller abort.
        let freezeSubscription: ReturnType<typeof addAbortListener> | null = null;
        if (!abortFrozen) {
          freezeSubscription = addAbortListener(req.signal, onAttemptAbortFreeze);
        }

        const streamOpts: LLMCallOptions = {
          signal: req.signal,
          timeoutMs: attemptTimeoutMs,
          clock: req.clock,
          deadlineAtMs: req.deadlineAt,
          latestSendAtMs: req.deadlineAt - minNeeded,
          getLatestSendHostDeadlineMs: () =>
            liveEffectiveDeadlineMs !== null ? liveEffectiveDeadlineMs - minNeeded : undefined,
          expectedCountPayloadHash: countPayloadHash,
          secrets: req.secrets,
          onMeta,
          onVerifiedTerminalUsageSealed: (sealed) => {
            if (
              !abortFrozen &&
              !req.signal.aborted &&
              preAbortSealedRef.usage === null &&
              isValidUsage(sealed)
            ) {
              preAbortSealedRef.usage = {
                input_tokens: sealed.input_tokens,
                output_tokens: sealed.output_tokens,
              };
            }
          },
        };
        if (useDeferredGate) {
          const payloadSnapshot = frozenPayload;
          let streamVerifiedSnapshot: VerifiedWriteSnapshot | null = null;
          streamOpts.useDeferredSendGate = () => ({
            preCheck: preCheckSendBoundary,
            verifyBeforeWrite: (wireCtx) =>
              verifyWriteBoundarySecrets(auth.apiKey, payloadSnapshot, wireCtx, (snap) => {
                streamVerifiedSnapshot = snap;
              }),
            authorizeWrite: () => {
              // R18-02 (Auditor 1 #2): Pre-check boundary, run sync credential/version check, then
              // re-verify abort & monotonic clock/deadline right before claiming breaker slot & write.
              const preBoundary = preCheckSendBoundary();
              if (!preBoundary.ok) {
                attemptState.gateRejectedReason = preBoundary.reason;
                return preBoundary;
              }
              const syncCheck = verifyCredentialSyncAtWrite(
                getMeta(),
                auth.apiKey,
                streamVerifiedSnapshot,
              );
              if (!syncCheck.ok) {
                attemptState.gateRejectedReason = syncCheck.reason;
                return syncCheck;
              }
              return authorizeWriteBoundary();
            },
            // R34-02 (A1 #2 + A2 #2): re-confirm the credential synchronously immediately AFTER the
            // provider's final commit-clock sample (zero clock reads until req.end()). The breaker
            // slot / conservative pre-charge already claimed by authorizeWrite are rolled back via
            // onAbortBeforeFlush when this rejects, so 0 bytes reach the wire and 0 usage is billed.
            confirmCredentialAtCommit: () => {
              const syncCheck = verifyCredentialSyncAtWrite(
                getMeta(),
                auth.apiKey,
                streamVerifiedSnapshot,
              );
              if (!syncCheck.ok) {
                attemptState.gateRejectedReason = syncCheck.reason;
                return syncCheck;
              }
              if (req.signal.aborted) {
                attemptState.gateRejectedReason = "aborted";
                return { ok: false, reason: "aborted" };
              }
              return { ok: true };
            },
            onAbortBeforeFlush: () => {
              rollbackUnsentWireCommit("non_network");
            },
          });
        }
        if (auth.apiKey !== undefined) streamOpts.apiKey = auth.apiKey;

        let streamPromise: ReturnType<typeof req.provider.stream>;
        try {
          streamPromise = Promise.resolve(req.provider.stream(frozenPayload, streamOpts));
        } catch (err) {
          streamPromise = Promise.reject(err);
        }
        let racedStream: Awaited<ReturnType<typeof raceWithSignal<Awaited<typeof streamPromise>>>>;
        try {
          racedStream = await raceWithSignal(streamPromise, req.signal);
        } finally {
          freezeSubscription?.[Symbol.dispose]();
        }
        if (racedStream.aborted) {
          // R23-02 (A1 #2 & A2 #2): When a whole-turn abort (`kill` / `turn_timeout`) wins after
          // bytes were sent, await bounded provider cleanup (80 ms << 1 s INV-R8) and settle usage
          // EXCLUSIVELY from a pre-abort wire-verified terminal snapshot (`preAbortSealedUsage`).
          // Never accept late unsealed provider replies (`ok: true` or `error_kind: "aborted"`).
          if (attemptState.wireSent) {
            let settleTimer: ReturnType<typeof setTimeout> | null = null;
            try {
              await Promise.race([
                streamPromise.then(
                  () => {},
                  () => {},
                ),
                new Promise<void>((resolve) => {
                  settleTimer = setTimeout(resolve, 80);
                  settleTimer.unref?.();
                }),
              ]);
            } finally {
              if (settleTimer !== null) clearTimeout(settleTimer);
            }
            const sealedPreAbort = preAbortSealedRef.usage;
            if (attemptState.wireSent && sealedPreAbort !== null) {
              // R34-04 + R35-03: remove the in-flight reserve, then settle the sealed usage per component.
              settleConfirmedUsageWithReserve(sealedPreAbort.input_tokens, sealedPreAbort.output_tokens);
            }
          }
          if (attemptState.wireSent && attemptState.claimedSlot !== null) {
            if (attemptState.claimedSlot.isProbe) {
              opts.breakers.recordProbeAbort(breakerKey, attemptState.claimedSlot, readClockSafeForCleanup());
            }
            attemptState.slotSettled = true;
          }
          safeEndSpan(attemptSpan);
          return {
            attemptsAdded,
            capAttemptsAdded,
            usageAdded,
            abortedReason: parseAbortReason(req.signal.reason),
          };
        }
        if (!racedStream.ok) {
          // R3-05 (A1#5): Do NOT refund conservative pre-charge when wireSent === true —
          // we cannot prove bytes were unsent once past the write boundary.
          if (attemptState.wireSent && attemptState.claimedSlot !== null) {
            opts.breakers.releaseUnsentSlot(breakerKey, attemptState.claimedSlot, readClockSafeForCleanup());
            attemptState.slotSettled = true;
          }
          safeEndSpan(attemptSpan);
          return {
            attemptsAdded,
            capAttemptsAdded,
            usageAdded,
            terminalFailure: { failure: "llm_unavailable", detail: "adapter_internal_error" },
          };
        }

        if (req.signal.aborted) {
          if (attemptState.wireSent) {
            if (attemptState.claimedSlot !== null) {
              if (attemptState.claimedSlot.isProbe) {
                opts.breakers.recordProbeAbort(breakerKey, attemptState.claimedSlot, readClockSafeForCleanup());
              }
              attemptState.slotSettled = true;
            }
            const sealedPreAbort = preAbortSealedRef.usage;
            if (sealedPreAbort !== null) {
              // R34-04 + R35-03: remove the in-flight reserve, then settle the sealed usage per component.
              settleConfirmedUsageWithReserve(sealedPreAbort.input_tokens, sealedPreAbort.output_tokens);
            }
          }
          safeEndSpan(attemptSpan);
          return {
            attemptsAdded,
            capAttemptsAdded,
            usageAdded,
            abortedReason: parseAbortReason(req.signal.reason),
          };
        }

        const res = racedStream.value;

        if (res.ok) {
          ensurePostWireCommitted();
          if (res.usage_present === false || !isValidUsage(res.usage)) {
            // Malformed or omitted usage at response boundary: keep conservative pre-charge and fail cleanly (R2-04 / R3-05).
            // R5-03 (A1-#3 / C5-LLM-02a [not-sent]): adapter_internal_error MUST NOT increment shared breaker failures;
            // safely release half-open probe slot so subsequent turns are not blocked.
            if (attemptState.claimedSlot !== null) {
              opts.breakers.releaseUnsentSlot(breakerKey, attemptState.claimedSlot, readClockSafeForCleanup());
              attemptState.slotSettled = true;
            }
            if (res.http_status !== undefined) safeSetAttr(attemptSpan, "http_status", res.http_status);
            safeSetAttr(attemptSpan, "invalid_usage", true);
            safeEndSpan(attemptSpan);
            return {
              response: res,
              attemptsAdded,
              capAttemptsAdded,
              usageAdded,
              terminalFailure: { failure: "llm_unavailable", detail: "adapter_internal_error" },
            };
          }
          if (attemptState.claimedSlot !== null) {
            opts.breakers.recordSuccess(breakerKey, attemptState.claimedSlot);
            attemptState.slotSettled = true;
          }
          // R34-04 (A1 #4) + R35-03: remove this call's in-flight reserve FIRST, then settle the confirmed
          // usage per component. An overflowing input preserves the exact prior confirmed safe integer
          // while the representable output is committed exactly (never leaving the maxTokens reserve).
          settleConfirmedUsageWithReserve(res.usage.input_tokens, res.usage.output_tokens);
          if (res.http_status !== undefined) safeSetAttr(attemptSpan, "http_status", res.http_status);
          safeSetAttr(attemptSpan, "input_tokens", res.usage.input_tokens);
          safeSetAttr(attemptSpan, "output_tokens", res.usage.output_tokens);
          if (
            res.cost_total !== undefined &&
            typeof res.cost_total === "number" &&
            Number.isFinite(res.cost_total) &&
            res.cost_total >= 0 &&
            (res.cost_total > 0 ||
              res.cost_known === true ||
              (res.usage.input_tokens === 0 && res.usage.output_tokens === 0))
          ) {
            safeSetAttr(attemptSpan, "cost.total", res.cost_total);
          }
          if (exceedsGrantedUsage(res.usage)) {
            safeSetAttr(attemptSpan, "bound_violated", true);
            safeEndSpan(attemptSpan);
            return boundViolationOutcome(res);
          }
          safeEndSpan(attemptSpan);
          return {
            response: res,
            attemptsAdded,
            capAttemptsAdded,
            usageAdded,
          };
        }

        if (res.http_status !== undefined) safeSetAttr(attemptSpan, "http_status", res.http_status);

        if (res.error_kind === "clock_error" || attemptState.gateRejectedReason === "clock_error") {
          // R12-04 (A1 #2 / A2 #4): Only roll back request count & conservative usage when the
          // clock failure occurred BEFORE crossing the send gate. Post-send clock failures MUST
          // end with adapter_internal_error while preserving request count and conservative usage.
          const crossedSendGate = useDeferredGate ? attemptState.wireSent : res.wire_sent === true;
          if (!crossedSendGate) {
            rollbackUnsentWireCommit("non_network");
            // R55-04 (A2 #1) / R56-03 (A1 #2 + A2 #1): a pre-wire completion final-commit clock
            // sample that burns this attempt's host send reserve before writing is a deadline
            // rejection (turn_timeout), mirroring the count branch (R54-03 / R31). Reuse the SAME
            // minNeeded the send gate used for this attempt — a retry whose first attempt failed
            // pre-send on connection has attemptsAdded rolled back to 0 but still owes the 5s LATER
            // reserve, so re-deriving a 1s threshold from attemptsAdded would misclassify it. Kill
            // precedence: an aborted caller signal outranks the reserve verdict; a reserve-intact
            // fault stays adapter_internal_error.
            if (req.signal.aborted) {
              safeEndSpan(attemptSpan);
              return {
                attemptsAdded,
                capAttemptsAdded,
                usageAdded,
                abortedReason: parseAbortReason(req.signal.reason),
              };
            }
            if (effectiveReserveClosed(minNeeded)) {
              safeEndSpan(attemptSpan);
              return {
                attemptsAdded,
                capAttemptsAdded,
                usageAdded,
                abortedReason: "turn_timeout",
              };
            }
          } else if (attemptState.claimedSlot !== null && !attemptState.slotSettled) {
            opts.breakers.releaseUnsentSlot(breakerKey, attemptState.claimedSlot, readClockSafeForCleanup());
            attemptState.slotSettled = true;
          }
          safeEndSpan(attemptSpan);
          return {
            response: res,
            attemptsAdded,
            capAttemptsAdded,
            usageAdded,
            terminalFailure: { failure: "llm_unavailable", detail: "adapter_internal_error" },
          };
        }

        if (res.error_kind === "circuit_open" || attemptState.gateRejectedReason === "circuit_open") {
          rollbackUnsentWireCommit("non_network");
          safeEndSpan(attemptSpan);
          return {
            response: res,
            attemptsAdded,
            capAttemptsAdded,
            usageAdded,
            terminalFailure: { failure: "llm_unavailable", detail: "circuit_open" },
          };
        }

        if (res.error_kind === "pre_send_deadline" || attemptState.gateRejectedReason === "pre_send_deadline") {
          // R5-04 / R8-02: Monotonic deadline expired right before wire send -> 0 bytes, 0 usage, 0 attempts.
          rollbackUnsentWireCommit("non_network");
          safeEndSpan(attemptSpan);
          return {
            response: res,
            attemptsAdded,
            capAttemptsAdded,
            usageAdded,
            abortedReason: "turn_timeout",
          };
        }

        if (res.error_kind === "script_exhausted") {
          // R5-07 (A2-C5): Script step or attempt sequence exhausted -> refund ONLY this unsent
          // attempt's pre-charge (preserving all prior steps/attempts usage), release unsent breaker
          // slot without mutating failure count, and return explicit script_exhausted.
          rollbackUnsentWireCommit("non_network");
          safeEndSpan(attemptSpan);
          return {
            response: res,
            attemptsAdded,
            capAttemptsAdded,
            usageAdded,
            terminalFailure: { failure: "llm_unavailable", detail: "script_exhausted" },
          };
        }

        if (
          res.error_kind === "credential_missing" ||
          attemptState.gateRejectedReason === "credential_missing"
        ) {
          rollbackUnsentWireCommit("non_network");
          safeEndSpan(attemptSpan);
          return {
            response: res,
            attemptsAdded,
            capAttemptsAdded,
            usageAdded,
            terminalFailure: { failure: "llm_unavailable", detail: "credential_missing" },
          };
        }

        if (
          res.error_kind === "secret_guard_failed" ||
          attemptState.gateRejectedReason === "secret_guard_failed"
        ) {
          rollbackUnsentWireCommit("non_network");
          safeEndSpan(attemptSpan);
          return {
            response: res,
            attemptsAdded,
            capAttemptsAdded,
            usageAdded,
            terminalFailure: { failure: "llm_unavailable", detail: "adapter_internal_error" },
          };
        }

        if (res.error_kind === "invalid_usage") {
          // R5-03 (A1-#3 / C5-LLM-02a [not-sent]): Do NOT record supplier failure for invalid_usage/adapter_internal_error.
          ensurePostWireCommitted();
          if (attemptState.claimedSlot !== null) {
            opts.breakers.releaseUnsentSlot(breakerKey, attemptState.claimedSlot, readClockSafeForCleanup());
            attemptState.slotSettled = true;
          }
          safeSetAttr(attemptSpan, "invalid_usage", true);
          safeEndSpan(attemptSpan);
          return {
            response: res,
            attemptsAdded,
            capAttemptsAdded,
            usageAdded,
            terminalFailure: { failure: "llm_unavailable", detail: "adapter_internal_error" },
          };
        }

        if (res.error_kind === "aborted") {
          if (attemptState.wireSent) {
            if (attemptState.claimedSlot !== null) {
              if (attemptState.claimedSlot.isProbe) {
                opts.breakers.recordProbeAbort(breakerKey, attemptState.claimedSlot, readClockSafeForCleanup());
              }
              attemptState.slotSettled = true;
            }
            const sealedPreAbort = preAbortSealedRef.usage;
            if (sealedPreAbort !== null) {
              // R34-04 + R35-03: remove the in-flight reserve, then settle the sealed usage per component.
              settleConfirmedUsageWithReserve(sealedPreAbort.input_tokens, sealedPreAbort.output_tokens);
            }
            // Otherwise keep conservative pre-charge (reservedInput + maxTokens) because attempt was sent.
          }
          safeEndSpan(attemptSpan);
          return {
            response: res,
            attemptsAdded,
            capAttemptsAdded,
            usageAdded,
            abortedReason: parseAbortReason(req.signal.reason),
          };
        }

        if (res.error_kind === "payload_mismatch") {
          rollbackUnsentWireCommit("non_network");
          safeSetAttr(attemptSpan, "payload_mismatch", true);
          safeEndSpan(attemptSpan);
          return {
            response: res,
            attemptsAdded,
            capAttemptsAdded,
            usageAdded,
            terminalFailure: { failure: "llm_unavailable", detail: "adapter_internal_error" },
          };
        }

        if (res.error_kind === "http_auth") {
          ensurePostWireCommitted();
          // R51-02 (A2 #2): settle confirmed usage BEFORE any clock-dependent breaker update
          // so a clock throw cannot leave the conservative pre-charge as the terminal usage.
          const overBound = exceedsGrantedUsage(res.usage);
          if (isValidUsage(res.usage)) {
            settleConfirmedUsageWithReserve(res.usage.input_tokens, res.usage.output_tokens);
          } else {
            addUsage(0, -maxTokens);
          }
          if (attemptState.claimedSlot !== null) {
            opts.breakers.recordFailure(breakerKey, attemptState.claimedSlot, "http_auth", readFiniteClockNow());
            attemptState.slotSettled = true;
          }
          if (overBound) safeSetAttr(attemptSpan, "bound_violated", true);
          safeEndSpan(attemptSpan);
          if (usageOverflowed) return usageOverflowOutcome(res);
          if (overBound) return boundViolationOutcome(res);
          return {
            response: res,
            attemptsAdded,
            capAttemptsAdded,
            usageAdded,
            terminalFailure: { failure: "llm_unavailable", detail: "auth_failed" },
          };
        }

        if (res.error_kind === "http_other_4xx") {
          ensurePostWireCommitted();
          // R51-02 (A2 #2): settle confirmed usage before clock-dependent breaker accounting.
          const overBound = exceedsGrantedUsage(res.usage);
          if (isValidUsage(res.usage)) {
            settleConfirmedUsageWithReserve(res.usage.input_tokens, res.usage.output_tokens);
          } else {
            addUsage(0, -maxTokens);
          }
          if (attemptState.claimedSlot !== null) {
            opts.breakers.recordFailure(breakerKey, attemptState.claimedSlot, "http_other_4xx", readFiniteClockNow());
            attemptState.slotSettled = true;
          }
          if (overBound) safeSetAttr(attemptSpan, "bound_violated", true);
          safeEndSpan(attemptSpan);
          if (usageOverflowed) return usageOverflowOutcome(res);
          if (overBound) return boundViolationOutcome(res);
          return {
            response: res,
            attemptsAdded,
            capAttemptsAdded,
            usageAdded,
            terminalFailure: { failure: "llm_unavailable", detail: "retries_exhausted" },
          };
        }

        if (res.error_kind === "unknown_outcome") {
          // R20-01 (Auditor 1 #1): Provably unsent local pre-send call timeouts (`timed_out: true`
          // with `wire_sent: false`) roll back any pre-flush commit (`0` bytes, `0` usage, `0`
          // transmitted attempts, half-open probe released) and MUST NOT increment the shared
          // provider circuit breaker (`C5-LLM-02a [timeout, not-sent]`).
          if (res.timed_out === true && res.wire_sent === false) {
            rollbackUnsentWireCommit("non_network");
            if (req.signal.aborted) {
              safeEndSpan(attemptSpan);
              return {
                response: res,
                attemptsAdded,
                capAttemptsAdded,
                usageAdded,
                abortedReason: parseAbortReason(req.signal.reason),
              };
            }
            if (remainingMs() <= 0 || clampedByTurnDeadline) {
              safeSetAttr(attemptSpan, "turn_timeout_clamped", true);
              safeEndSpan(attemptSpan);
              return {
                response: res,
                attemptsAdded,
                capAttemptsAdded,
                usageAdded,
                abortedReason: "turn_timeout",
              };
            }
            safeSetAttr(attemptSpan, "pre_send_timeout", true);
            safeEndSpan(attemptSpan);
            return {
              response: res,
              attemptsAdded,
              capAttemptsAdded,
              usageAdded,
              terminalFailure: {
                failure: "llm_unavailable",
                detail: "retries_exhausted",
              },
            };
          }
          const overBound = attemptState.wireSent && exceedsGrantedUsage(res.usage);
          if (attemptState.wireSent && isValidUsage(res.usage)) {
            settleConfirmedUsageWithReserve(res.usage.input_tokens, res.usage.output_tokens);
          }
          if (overBound) safeSetAttr(attemptSpan, "bound_violated", true);
          // If wireSent === true and no usage reported, keep conservative pre-charge (reservedInput + maxTokens).
          // If wireSent === false (e.g. connect/TLS handshake timeout before write), 0 bytes were sent -> 0 usage.
          if (req.signal.aborted) {
            if (attemptState.wireSent && attemptState.claimedSlot !== null) {
              if (attemptState.claimedSlot.isProbe) {
                opts.breakers.recordProbeAbort(breakerKey, attemptState.claimedSlot, readClockSafeForCleanup());
              } else {
                opts.breakers.releaseUnsentSlot(breakerKey, attemptState.claimedSlot, readClockSafeForCleanup());
              }
              attemptState.slotSettled = true;
            }
            safeEndSpan(attemptSpan);
            return {
              response: res,
              attemptsAdded,
              capAttemptsAdded,
              usageAdded,
              abortedReason: parseAbortReason(req.signal.reason),
            };
          }
          // R6-04 (A2-C3): Distinguish turn-deadline-clamped in-flight timeout (C5-TURN-04a [deadline-in-flight])
          // from standalone per-attempt supplier timeout (C5-LLM-01a [timeout-no-retry]).
          if (remainingMs() <= 0 || (clampedByTurnDeadline && res.timed_out === true)) {
            if (attemptState.wireSent && attemptState.claimedSlot !== null) {
              if (attemptState.claimedSlot.isProbe) {
                opts.breakers.recordProbeAbort(breakerKey, attemptState.claimedSlot, readClockSafeForCleanup());
              } else {
                opts.breakers.releaseUnsentSlot(breakerKey, attemptState.claimedSlot, readClockSafeForCleanup());
              }
              attemptState.slotSettled = true;
            }
            safeSetAttr(attemptSpan, "turn_timeout_clamped", true);
            safeEndSpan(attemptSpan);
            return {
              response: res,
              attemptsAdded,
              capAttemptsAdded,
              usageAdded,
              abortedReason: "turn_timeout",
            };
          }
          let wasProbe = false;
          const now = readFiniteClockNow();
          if (attemptState.claimedSlot !== null && !attemptState.slotSettled) {
            wasProbe = attemptState.claimedSlot.isProbe;
            opts.breakers.recordFailure(breakerKey, attemptState.claimedSlot, "unknown_outcome", now);
            attemptState.slotSettled = true;
          } else if (!attemptState.wireSent) {
            // R10-04 (A2 #4): Pre-write failure (wireSent === false, no send slot claimed) MUST NOT
            // call tryClaimSendSlot(); only count when still closed in attemptStartGeneration.
            opts.breakers.recordPreWriteConnectionFailure(
              breakerKey,
              attemptStartGeneration,
              "unknown_outcome",
              now,
            );
          }
          safeSetAttr(attemptSpan, "unknown_outcome", true);
          safeEndSpan(attemptSpan);
          // R36-04 (A1 #4): only AFTER breaker settlement (the abort / turn-deadline / recordFailure
          // branches above), and when not aborted, does a confirmed-usage overflow stop with
          // adapter_internal_error and zero further retries. The previous early return skipped
          // recordFailure entirely, leaving closed failures uncounted and probes immediately re-usable.
          if (usageOverflowed) return usageOverflowOutcome(res);
          if (overBound) return boundViolationOutcome(res);
          return {
            response: res,
            attemptsAdded,
            capAttemptsAdded,
            usageAdded,
            terminalFailure: {
              failure: "llm_unavailable",
              detail: wasProbe ? "circuit_open" : "retries_exhausted",
            },
          };
        }

        // Retryable error: http_429 | http_5xx | pre_send_connection
        if (res.error_kind === "pre_send_connection") {
          const now = readFiniteClockNow();
          if (attemptState.wireSent) {
            if (attemptState.claimedSlot !== null) {
              if (attemptState.claimedSlot.isProbe) {
                opts.breakers.releaseUnsentSlot(breakerKey, attemptState.claimedSlot, now);
              } else {
                opts.breakers.recordFailure(breakerKey, attemptState.claimedSlot, "pre_send_connection", now);
              }
              attemptState.slotSettled = true;
            }
            // R6-07 (A1-Imp2 / D-3) + R7-03 (A2-C3 / C5-LLM-01): Exclude provably unsent connect
            // failures from transmitted request_attempts/logical_steps while keeping capAttemptsAdded
            // incremented so the 16-attempt per-turn cap (attempt_cap) is strictly enforced.
            attemptsAdded = Math.max(0, attemptsAdded - 1);
            req.onAttemptUnsent?.("pre_send_connection");
            const overBound = exceedsGrantedUsage(res.usage);
            if (isValidUsage(res.usage)) {
              settleConfirmedUsageWithReserve(res.usage.input_tokens, res.usage.output_tokens);
            } else {
              addUsage(-reservedInput, -maxTokens);
            }
            if (usageOverflowed) {
              safeEndSpan(attemptSpan);
              return usageOverflowOutcome(res);
            }
            if (overBound) {
              safeSetAttr(attemptSpan, "bound_violated", true);
              safeEndSpan(attemptSpan);
              return boundViolationOutcome(res);
            }
          } else {
            // R10-04 (A2 #4): Never claim a half-open probe slot after a pre-write connection failure;
            // only count toward the 5-failure threshold when still closed in attemptStartGeneration.
            opts.breakers.recordPreWriteConnectionFailure(
              breakerKey,
              attemptStartGeneration,
              "pre_send_connection",
              now,
            );
            capAttemptsAdded += 1;
            req.onCapAttemptRecorded?.();
            if (isValidUsage(res.usage)) {
              addUsage(res.usage.input_tokens, res.usage.output_tokens);
            }
            if (usageOverflowed) {
              safeEndSpan(attemptSpan);
              return usageOverflowOutcome(res);
            }
          }
        } else {
          ensurePostWireCommitted();
          // R51-02 (A2 #2): settle confirmed within-reserve usage FIRST, then record the
          // breaker failure (which reads the clock). A clock throw after settlement still
          // yields adapter_internal_error with the provider's actual usage, not the pre-charge.
          const overBound = exceedsGrantedUsage(res.usage);
          if (isValidUsage(res.usage)) {
            settleConfirmedUsageWithReserve(res.usage.input_tokens, res.usage.output_tokens);
          } else {
            addUsage(0, -maxTokens);
          }
          if (attemptState.claimedSlot !== null) {
            opts.breakers.recordFailure(breakerKey, attemptState.claimedSlot, res.error_kind, readFiniteClockNow());
            attemptState.slotSettled = true;
          }
          if (overBound) safeSetAttr(attemptSpan, "bound_violated", true);
          if (usageOverflowed) {
            safeEndSpan(attemptSpan);
            return usageOverflowOutcome(res);
          }
          if (overBound) {
            safeEndSpan(attemptSpan);
            return boundViolationOutcome(res);
          }
        }
        safeEndSpan(attemptSpan);
        // R35-03: a confirmed-usage overflow on a retryable 429/5xx stops immediately (0 further retries).
        if (usageOverflowed) return usageOverflowOutcome(res);

        // If breaker opened on this failure (or probe failed), stop retrying immediately!
        if (opts.breakers.isOpenOrProbeBusy(breakerKey, readFiniteClockNow())) {
          return {
            response: res,
            attemptsAdded,
            capAttemptsAdded,
            usageAdded,
            terminalFailure: { failure: "llm_unavailable", detail: "circuit_open" },
          };
        }

        if (!isRetryableCompletionError(res.error_kind) || retryIndex >= MAX_STEP_RETRIES) {
          return {
            response: res,
            attemptsAdded,
            capAttemptsAdded,
            usageAdded,
            terminalFailure: { failure: "llm_unavailable", detail: "retries_exhausted" },
          };
        }

        if (priorCapAttempts + capAttemptsAdded >= req.maxAttempts) {
          return {
            response: res,
            attemptsAdded,
            capAttemptsAdded,
            usageAdded,
            terminalFailure: { failure: "llm_unavailable", detail: "attempt_cap" },
          };
        }

        retryWaitRes = res.retry_after_ms !== undefined ? { retry_after_ms: res.retry_after_ms } : {};
      } finally {
        if (attemptState.claimedSlot !== null && !attemptState.slotSettled) {
          if (attemptState.wireSent && attemptState.claimedSlot.isProbe) {
            opts.breakers.recordProbeAbort(breakerKey, attemptState.claimedSlot, readClockSafeForCleanup());
          } else {
            opts.breakers.releaseUnsentSlot(breakerKey, attemptState.claimedSlot, readClockSafeForCleanup());
          }
        }
      }

      // Wait jittered exponential backoff before next retry, checking deadline & abort.
      preparingOutboundSend = true;
      // R56-03: the next attempt is always a retry, so a clock fault during backoff owes the 5s
      // LATER reserve — the same threshold the backoff gate below checks.
      activeSendMinNeededMs = LATER_ATTEMPT_MIN_MS;
      const delayMs = computeBackoffMs(retryIndex, random, retryWaitRes?.retry_after_ms);
      if (remainingMs() - delayMs < LATER_ATTEMPT_MIN_MS) {
        return { attemptsAdded, capAttemptsAdded, usageAdded, abortedReason: "turn_timeout" };
      }
      await sleep(delayMs, req.signal);
      if (req.signal.aborted) {
        return {
          attemptsAdded,
          capAttemptsAdded,
          usageAdded,
          abortedReason: parseAbortReason(req.signal.reason),
        };
      }
      if (opts.breakers.isOpenOrProbeBusy(breakerKey, readFiniteClockNow())) {
        return {
          attemptsAdded,
          capAttemptsAdded,
          usageAdded,
          terminalFailure: { failure: "llm_unavailable", detail: "circuit_open" },
        };
      }
    }

    return {
      attemptsAdded,
      capAttemptsAdded,
      usageAdded,
      terminalFailure: { failure: "llm_unavailable", detail: "retries_exhausted" },
    };
    } catch {
      if (req.signal.aborted) {
        return {
          attemptsAdded,
          capAttemptsAdded,
          usageAdded,
          abortedReason: parseAbortReason(req.signal.reason),
        };
      }
      // R52-02: caller abort and an already-expired deadline outrank the pre-send reserve.
      // The 1s/5s gate runs only when this catch interrupted preparation of another send.
      // hostRemainingMs does not read the injected clock, so a breaker-clock fault stays here.
      const hostRem = hostRemainingMs();
      if (hostRem !== null && hostRem <= 0) {
        return {
          attemptsAdded,
          capAttemptsAdded,
          usageAdded,
          abortedReason: "turn_timeout",
        };
      }
      if (preparingOutboundSend) {
        // R56-03: reuse the reserve threshold of the send that was being prepared when this catch
        // fired (a retry owes the 5s LATER reserve even with attemptsAdded rolled back to 0). Fall
        // back to the turn-position derivation only if no send threshold was recorded yet.
        const reserveMs =
          activeSendMinNeededMs ??
          (attemptsAdded > 0 || !req.isFirstAttemptOfTurn
            ? LATER_ATTEMPT_MIN_MS
            : FIRST_ATTEMPT_MIN_MS);
        if (effectiveReserveClosed(reserveMs)) {
          return {
            attemptsAdded,
            capAttemptsAdded,
            usageAdded,
            abortedReason: "turn_timeout",
          };
        }
      }
      // R24-01 (A1 #1 & A2 #1): Contain any unexpected internal/backoff error inside StepExecutorOutcome
      // instead of rethrowing a rejected step Promise that could leak into host teardown.
      return {
        attemptsAdded,
        capAttemptsAdded,
        usageAdded,
        terminalFailure: { failure: "llm_unavailable", detail: "adapter_internal_error" },
      };
    }
  };
}
