// Real HTTP LLMProvider adapters (anthropic & openai) built on @earendil-works/pi-ai@1.6.1.
// Enforces explicit apiKey only (never process.env), temperature: 0, maxRetries: 0,
// cacheRetention: "none" (preventing D0b PI_CACHE_RETENTION leak), official input token
// counting endpoints (/v1/messages/count_tokens & /v1/responses/input_tokens),
// wire-level count/completion payload identity verification, anti-redirect guard, and dispose().

import { addAbortListener } from "node:events";
import {
  normalizeContext,
  type AssistantMessage,
  type JsonObject,
  type Message,
  type Model,
  type SimpleStreamOptions,
  type Tool,
  type ToolCall,
  type ToolResultMessage,
  type TranscriptContext,
  type Usage,
} from "@earendil-works/pi-ai";
import { streamSimple as streamSimpleAnthropic } from "@earendil-works/pi-ai/api/anthropic-messages";
import { streamSimple as streamSimpleOpenAICompletions } from "@earendil-works/pi-ai/api/openai-completions";
import { streamSimple as streamSimpleOpenAIResponses } from "@earendil-works/pi-ai/api/openai-responses";
import { DEEPSEEK_MODELS } from "@earendil-works/pi-ai/providers/deepseek.models";
import { payloadSha256 } from "../../../shared-kernel/index.js";
import { jcs } from "../../domain/jcs.js";
import { utf8ByteLength } from "../../domain/utf8.js";
import type {
  LLMCallOptions,
  LLMCountError,
  LLMCountResult,
  LLMErrorKind,
  LLMProvider,
  LLMProviderMeta,
  LLMRequestPayload,
  LLMStreamResult,
  PreWriteAuthorization,
  SecretProvider,
} from "../../ports/ports.js";
import { createConfigError, isTestProfile } from "./env-guard.js";
import {
  createOwnedHttpTransport,
  parseDeclaredContentLength,
  PreSendConnectError,
  PreSendDeadlineError,
  ResponseTooLargeError,
  RUNTIME_HTTP_TRANSPORT,
  type OwnedHttpTransport,
  type PreWriteGateHooks,
  type PreWritePayloadContext,
} from "./http-transport.js";

// R19-04 (Auditor 2 #2) & R20-03 (Auditor 1 #4 / Auditor 2 Imp #4): Hard byte & frame caps for
// supplier count JSON, SSE streams, and accumulated tool-call arguments so a runaway or hostile
// upstream response cannot exhaust host memory or stall kill/deadline handling in O(N^2) loops.
const MAX_COUNT_RESPONSE_BYTES = 256 * 1024;
const MAX_STREAM_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_SINGLE_TOOL_ARGS_BYTES = 1 * 1024 * 1024;
const MAX_TOTAL_TOOL_ARGS_BYTES = 4 * 1024 * 1024;
const MAX_STREAM_SSE_EVENTS = 16_384;
const MAX_STREAM_SSE_LINES = 65_536;
const MAX_STREAM_SSE_LINE_CHARS = 256 * 1024;
const MAX_STREAM_SSE_EVENT_CHARS = 512 * 1024;
const SSE_COOPERATIVE_YIELD_BYTES = 64 * 1024;
const SSE_COOPERATIVE_YIELD_PULLS = 64;
const MAX_STREAM_TOOL_CALLS = 128;
const MAX_MALFORMED_STREAM_FRAMES = 32;

export interface ModelPricingRates {
  /** USD per 1M input tokens (finite, >= 0). */
  input: number;
  /** USD per 1M output tokens (finite, >= 0). */
  output: number;
  /** Optional USD per 1M cache-read input tokens (finite, >= 0; omitted = unconfigured). */
  cache_read?: number;
  /** Optional USD per 1M cache-write input tokens (finite, >= 0; omitted = unconfigured). */
  cache_write?: number;
}

interface ConfiguredPricingRates {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export interface RealProviderConfig {
  model: string;
  max_output_tokens?: number;
  margin_pct?: number;
  margin_abs?: number;
  guard_tokens?: number;
  count_timeout_ms?: number;
  attempt_timeout_ms?: number;
  base_url?: string;
  fetch?: typeof globalThis.fetch;
  pricing?: ModelPricingRates;
  /** Optional construction-time secret port. Per-call `opts.secrets` wins when both are set. */
  secrets?: SecretProvider;
}

/** Live DeepSeek chat models. Aliases not present in `deepseek.json` reuse Flash pricing. */
const DEEPSEEK_MODEL_IDS = new Set([
  "deepseek-flash",
  "deepseek-chat",
  "deepseek-reasoner",
  "deepseek-v4-pro",
]);

const DEEPSEEK_DEFAULT_MODEL = "deepseek-flash";
const DEEPSEEK_BASE_URL = "https://api.deepseek.com";

type RealProviderKind = "anthropic" | "openai" | "deepseek";

function deepSeekTemplate(modelId: string): Model<"openai-completions"> {
  if (modelId === "deepseek-v4-pro") return DEEPSEEK_MODELS["deepseek-v4-pro"];
  return DEEPSEEK_MODELS["deepseek-flash"];
}

export interface DisposableLLMProvider {
  provider: LLMProvider;
  start(): Promise<void>;
  dispose(): Promise<void>;
}

const ZERO_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const PRE_SEND_ERRNO_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
]);

const PRE_SEND_SYSCALLS = new Set(["connect", "getaddrinfo"]);

const ANTHROPIC_COUNT_FIELDS = [
  "model",
  "system",
  "messages",
  "tools",
  "tool_choice",
  "thinking",
] as const;

const OPENAI_COUNT_FIELDS = [
  "model",
  "input",
  "instructions",
  "tools",
  "tool_choice",
  "parallel_tool_calls",
  "reasoning",
  "text",
  "truncation",
] as const;

class WirePayloadCapturedError extends Error {
  constructor() {
    super("wire_payload_captured");
    this.name = "WirePayloadCapturedError";
  }
}

class PayloadMismatchError extends Error {
  constructor() {
    super("payload_mismatch");
    this.name = "PayloadMismatchError";
  }
}

class RedirectBlockedError extends Error {
  readonly code = "http_redirect_blocked";
  readonly httpStatus: number;
  constructor(status: number) {
    super(`http_redirect_blocked:${status}`);
    this.name = "RedirectBlockedError";
    this.httpStatus = status;
  }
}

class ClockReadError extends Error {
  constructor(cause?: unknown) {
    super("clock_error");
    this.name = "ClockReadError";
    if (cause !== undefined) {
      this.cause = cause;
    }
  }
}

class CircuitOpenError extends Error {
  constructor() {
    super("circuit_open");
    this.name = "CircuitOpenError";
  }
}

class CredentialMissingError extends Error {
  constructor() {
    super("credential_missing");
    this.name = "CredentialMissingError";
  }
}

class SecretGuardError extends Error {
  constructor() {
    super("secret_guard_failed");
    this.name = "SecretGuardError";
  }
}

class CallTimeoutPreSendError extends Error {
  constructor() {
    super("call_timeout_pre_send");
    this.name = "CallTimeoutPreSendError";
  }
}

function makeProviderAbortError(): Error {
  const err = new Error("aborted");
  err.name = "AbortError";
  return err;
}

function hostFromUrl(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function classifyHttpStatus(status: number): Exclude<LLMErrorKind, "payload_mismatch"> {
  if (status === 401 || status === 403) return "http_auth";
  if (status === 429) return "http_429";
  if (status >= 500) return "http_5xx";
  return "http_other_4xx";
}

function isPreSendConnectionError(err: unknown): boolean {
  // R4-10d (A2-Imp3): Trust ONLY structured transport errors localized to connect/DNS phase.
  // Never infer pre-send status from loose substring matches against error message text.
  let cursor: unknown = err;
  for (let depth = 0; depth < 6 && cursor != null; depth += 1) {
    if (cursor instanceof PreSendConnectError) {
      return true;
    }
    if (typeof cursor === "object") {
      const rec = cursor as { code?: unknown; syscall?: unknown; cause?: unknown };
      if (
        typeof rec.code === "string" &&
        PRE_SEND_ERRNO_CODES.has(rec.code.toUpperCase()) &&
        typeof rec.syscall === "string" &&
        PRE_SEND_SYSCALLS.has(rec.syscall.toLowerCase())
      ) {
        return true;
      }
      cursor = rec.cause;
    } else {
      break;
    }
  }
  return false;
}

function projectWireBodyForCount(
  kind: RealProviderKind,
  rawBody: unknown,
): Record<string, unknown> {
  // Round-trip through JSON to drop undefined values identically to wire serialization.
  const normalized = JSON.parse(JSON.stringify(rawBody ?? {})) as Record<string, unknown>;
  if (kind === "deepseek") {
    // Output cap and temperature are forced at send time and are not part of the
    // canonical pre-flight identity. Everything else is the wire payload.
    for (const field of ["max_tokens", "max_completion_tokens", "max_output_tokens", "temperature"]) {
      delete normalized[field];
    }
    return normalized;
  }
  const keep = kind === "anthropic" ? ANTHROPIC_COUNT_FIELDS : OPENAI_COUNT_FIELDS;
  const projected: Record<string, unknown> = {};
  for (const field of keep) {
    if (normalized[field] !== undefined) {
      projected[field] = normalized[field];
    }
  }
  return projected;
}

function toTranscriptContext(
  payload: Omit<LLMRequestPayload, "max_tokens">,
  model: Model<string>,
): TranscriptContext {
  const piTools: Tool[] = payload.tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.parameters,
  }));
  const messages: Message[] = [
    {
      role: "system",
      content: payload.system,
      toolsAdded: piTools,
      timestamp: 0,
    },
  ];
  for (const m of payload.messages) {
    if (m.role === "user") {
      messages.push({ role: "user", content: m.content, timestamp: 0 });
    } else if (m.role === "assistant") {
      const content: AssistantMessage["content"] = m.content.map((b) =>
        b.type === "text"
          ? { type: "text", text: b.text }
          : {
              type: "toolCall",
              id: b.id,
              name: b.name,
              arguments: b.arguments as JsonObject,
            },
      );
      messages.push({
        role: "assistant",
        content,
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: ZERO_USAGE,
        stopReason: content.some((b) => b.type === "toolCall") ? "toolUse" : "stop",
        timestamp: 0,
      });
    } else {
      const tr: ToolResultMessage = {
        role: "toolResult",
        toolCallId: m.tool_call_id,
        toolName: m.tool_name,
        content: [{ type: "text", text: m.content }],
        isError: m.is_error,
        timestamp: 0,
      };
      messages.push(tr);
    }
  }
  return normalizeContext({ messages });
}

function linkTimeoutSignal(
  parentSignal: AbortSignal,
  disposeSignal: AbortSignal,
  timeoutMs: number,
  activeSet: Set<AbortController>,
): { controller: AbortController; timedOut: () => boolean; cleanup: () => void } {
  const controller = new AbortController();
  activeSet.add(controller);
  let didTimeout = false;
  const onParent = (): void => {
    controller.abort(parentSignal.reason);
  };
  const onDispose = (): void => {
    controller.abort("shutdown");
  };
  // R54-01: propagation-resistant forwarding so an earlier stopImmediatePropagation
  // listener on the caller signal can never hide a kill from the attempt controller.
  let parentSubscription: ReturnType<typeof addAbortListener> | undefined;
  let disposeSubscription: ReturnType<typeof addAbortListener> | undefined;
  if (disposeSignal.aborted) {
    controller.abort("shutdown");
  } else if (parentSignal.aborted) {
    controller.abort(parentSignal.reason);
  } else {
    parentSubscription = addAbortListener(parentSignal, onParent);
    disposeSubscription = addAbortListener(disposeSignal, onDispose);
  }
  const timer = setTimeout(() => {
    didTimeout = true;
    controller.abort("attempt_timeout");
  }, Math.max(1, timeoutMs));

  return {
    controller,
    timedOut: () => didTimeout,
    cleanup: () => {
      clearTimeout(timer);
      parentSubscription?.[Symbol.dispose]();
      disposeSubscription?.[Symbol.dispose]();
      activeSet.delete(controller);
    },
  };
}

type RacedProviderOp<T> =
  | { aborted: true }
  | { aborted: false; ok: true; value: T }
  | { aborted: false; ok: false; error: unknown };

function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<RacedProviderOp<T>> {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.resolve({ aborted: true });
  }
  return new Promise<RacedProviderOp<T>>((resolve) => {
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

function normalizeBaseUrl(raw: string): string {
  return raw.endsWith("/") ? raw.slice(0, -1) : raw;
}

function isValidTokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && Number.isSafeInteger(value) && value >= 0;
}

const BODY_CANCEL_CLEANUP_TIMEOUT_MS = 50;

async function awaitBoundedCleanup(
  promise: Promise<unknown>,
  signal?: AbortSignal | null,
  timeoutMs = BODY_CANCEL_CLEANUP_TIMEOUT_MS,
): Promise<void> {
  // R24-04 (A1 Imp #1 / A2 Imp #2): Always attach a rejection handler so detached late-rejecting
  // cancel() Promises never emit `unhandledRejection`, and bound the wait by both the attempt
  // abort signal and a short cleanup ceiling.
  const settled = promise.then(
    () => {},
    () => {},
  );
  if (signal?.aborted) {
    return;
  }
  await new Promise<void>((resolve) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    // R54-01: propagation-resistant wait so cleanup always ends on a caller kill.
    let subscription: ReturnType<typeof addAbortListener> | undefined;
    const finish = (): void => {
      if (done) return;
      done = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      subscription?.[Symbol.dispose]();
      resolve();
    };
    timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    if (signal) {
      subscription = addAbortListener(signal, finish);
    }
    void settled.then(finish);
  });
}

async function cancelReaderBounded(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  reason?: unknown,
  signal?: AbortSignal | null,
): Promise<void> {
  let cancelPromise: Promise<void>;
  try {
    cancelPromise = Promise.resolve(reader.cancel(reason));
  } catch {
    return;
  }
  await awaitBoundedCleanup(cancelPromise, signal);
}

async function cancelResponseBody(
  resp: Response | null,
  signal?: AbortSignal | null,
): Promise<void> {
  // R20-02 (Auditor 2 #1) & R24-04 (A1 Imp #1 / A2 Imp #2): Check `resp.body.locked` (NOT
  // `resp.bodyUsed`) so bodies whose reader was released on early SSE exit are still cancelled,
  // and bound the cancel() wait so a never-resolving cancel() cannot stall ResponseTooLargeError.
  if (!resp || !resp.body || resp.body.locked) return;
  let cancelPromise: Promise<void>;
  try {
    cancelPromise = Promise.resolve(resp.body.cancel());
  } catch {
    return;
  }
  await awaitBoundedCleanup(cancelPromise, signal);
}

interface WireUsageTracker {
  enableWireTapMode(): void;
  freezeOnAbort(): void;
  observe(event: unknown): void;
  observeWireEvent(event: unknown): void;
  noteRawWireViolation(): void;
  isUsagePresentAndValid(): boolean;
  getValidUsage(): { input_tokens: number; output_tokens: number } | undefined;
  wasTamperedAfterTerminal(): boolean;
  hasProtocolViolation(): boolean;
}

function createWireUsageTracker(
  kind: RealProviderKind,
  onSealed?: (usage: { input_tokens: number; output_tokens: number }) => void,
): WireUsageTracker {
  let wireTapObserved = false;
  let abortedFreeze = false;
  let sawValidInput = false;
  let sawValidOutput = false;
  let sawInvalidRaw = false;
  let protocolViolation = false;
  let sawMessageStart = false;
  let sawPostStartEvent = false;
  let lastInput = 0;
  let lastCacheRead = 0;
  let lastCacheWrite = 0;
  let lastOutput = 0;
  let maxInput: number | undefined;
  let maxCacheRead: number | undefined;
  let maxCacheWrite: number | undefined;
  let maxOutput: number | undefined;
  let observedUsage: { input_tokens: number; output_tokens: number } | undefined;
  // R18-03 / R19-02 (Auditor 1 #2/#3 & Auditor 2 #1): Latch & freeze verified wire token usage
  // atomically at the unique terminal event (`message_stop` for Anthropic; `response.{completed,
  // incomplete,failed}` for OpenAI). Never refund conservative reservation from unsealed mid-stream
  // usage on truncated/aborted/timed-out streams, and reject cumulative usage regressions or
  // duplicate/out-of-order `message_start` frames before `message_stop`.
  let sealedAtTerminal = false;
  let sealedUsage: Readonly<{ input_tokens: number; output_tokens: number }> | undefined;
  let tamperedAfterTerminal = false;

  const markProtocolViolation = (): void => {
    sawInvalidRaw = true;
    protocolViolation = true;
    observedUsage = undefined;
    sealedUsage = undefined;
  };

  const applyMonotonic = (currentMax: number | undefined, next: number): number => {
    if (currentMax !== undefined && next < currentMax) {
      markProtocolViolation();
      return currentMax;
    }
    return next;
  };

  const observeOptionalCount = (rec: Record<string, unknown>, field: string): number | undefined => {
    if (!(field in rec) || rec[field] === undefined || rec[field] === null) return undefined;
    const val = rec[field];
    if (!isValidTokenCount(val)) {
      sawInvalidRaw = true;
      return undefined;
    }
    return val;
  };

  const refreshAnthropicUsage = (): void => {
    if (!sawValidInput || !sawValidOutput || sawInvalidRaw || protocolViolation) {
      observedUsage = undefined;
      return;
    }
    const totalInput = lastInput + lastCacheRead + lastCacheWrite;
    if (!isValidTokenCount(totalInput) || !isValidTokenCount(lastOutput)) {
      sawInvalidRaw = true;
      observedUsage = undefined;
      return;
    }
    observedUsage = { input_tokens: totalInput, output_tokens: lastOutput };
  };

  const observeEvent = (event: unknown): void => {
      if (abortedFreeze) return;
      if (!event || typeof event !== "object" || Array.isArray(event)) return;
      const ev = event as Record<string, unknown>;
      const type = ev["type"];

      if (kind === "deepseek") {
        // Chat Completions has no separate count endpoint. Seal the terminal SSE
        // `usage` object exactly as DeepSeek sends it (`prompt_tokens` / `completion_tokens`).
        const usage = ev["usage"];
        if (sealedAtTerminal) {
          if (usage !== undefined && usage !== null) tamperedAfterTerminal = true;
          return;
        }
        if (usage === undefined || usage === null) return;
        if (typeof usage !== "object" || Array.isArray(usage)) {
          sawInvalidRaw = true;
          observedUsage = undefined;
          sealedAtTerminal = true;
          sealedUsage = undefined;
          return;
        }
        const rec = usage as Record<string, unknown>;
        const validIn = isValidTokenCount(rec["prompt_tokens"]);
        const validOut = isValidTokenCount(rec["completion_tokens"]);
        if (!validIn || !validOut) {
          sawInvalidRaw = true;
          observedUsage = undefined;
          sealedAtTerminal = true;
          sealedUsage = undefined;
          return;
        }
        const prompt = rec["prompt_tokens"] as number;
        const completion = rec["completion_tokens"] as number;
        const details = rec["prompt_tokens_details"];
        if (details !== undefined && details !== null) {
          if (typeof details !== "object" || Array.isArray(details)) {
            sawInvalidRaw = true;
            observedUsage = undefined;
            sealedAtTerminal = true;
            sealedUsage = undefined;
            return;
          }
          const cached = observeOptionalCount(details as Record<string, unknown>, "cached_tokens");
          if (cached !== undefined && cached > prompt) {
            sawInvalidRaw = true;
            observedUsage = undefined;
            sealedAtTerminal = true;
            sealedUsage = undefined;
            return;
          }
        }
        const cacheHit = rec["prompt_cache_hit_tokens"];
        if (
          cacheHit !== undefined &&
          cacheHit !== null &&
          (!isValidTokenCount(cacheHit) || (cacheHit as number) > prompt)
        ) {
          sawInvalidRaw = true;
          observedUsage = undefined;
          sealedAtTerminal = true;
          sealedUsage = undefined;
          return;
        }
        sawValidInput = true;
        sawValidOutput = true;
        observedUsage = { input_tokens: prompt, output_tokens: completion };
        sealedUsage = Object.freeze({ ...observedUsage });
        sealedAtTerminal = true;
        if (!abortedFreeze && !protocolViolation && sealedUsage !== undefined) {
          onSealed?.({ ...sealedUsage });
        }
        return;
      }

      if (kind === "anthropic") {
        if (type === "message_stop") {
          if (!sealedAtTerminal) {
            sealedAtTerminal = true;
            if (!sawMessageStart) {
              markProtocolViolation();
            }
            sealedUsage =
              sawMessageStart &&
              !protocolViolation &&
              sawValidInput &&
              sawValidOutput &&
              !sawInvalidRaw &&
              observedUsage !== undefined
                ? Object.freeze({ ...observedUsage })
                : undefined;
            if (!abortedFreeze && !protocolViolation && sealedUsage !== undefined) {
              onSealed?.({ ...sealedUsage });
            }
          } else {
            tamperedAfterTerminal = true;
          }
          return;
        }
        if (sealedAtTerminal) {
          if (
            !tamperedAfterTerminal &&
            (type === "message_start" ||
              type === "message_delta" ||
              type === "content_block_start" ||
              type === "content_block_delta" ||
              type === "content_block_stop")
          ) {
            tamperedAfterTerminal = true;
          }
          return;
        }
        if (protocolViolation) {
          return;
        }
        if (
          type === "content_block_start" ||
          type === "content_block_delta" ||
          type === "content_block_stop"
        ) {
          sawPostStartEvent = true;
          if (!sawMessageStart) {
            markProtocolViolation();
          }
          return;
        }
        if (type === "message_start") {
          if (sawMessageStart || sawPostStartEvent) {
            markProtocolViolation();
            return;
          }
          sawMessageStart = true;
          const msg = ev["message"];
          if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
            sawInvalidRaw = true;
            observedUsage = undefined;
            return;
          }
          const usage = (msg as Record<string, unknown>)["usage"];
          if (usage === undefined || usage === null) {
            return;
          }
          if (typeof usage !== "object" || Array.isArray(usage)) {
            sawInvalidRaw = true;
            observedUsage = undefined;
            return;
          }
          const rec = usage as Record<string, unknown>;
          if ("input_tokens" in rec && rec["input_tokens"] !== undefined) {
            if (isValidTokenCount(rec["input_tokens"])) {
              const nextIn = applyMonotonic(maxInput, rec["input_tokens"]);
              maxInput = nextIn;
              lastInput = nextIn;
              sawValidInput = true;
            } else {
              sawInvalidRaw = true;
            }
          }
          // R4-05 (A1-#5/A2-C2) & R19-02 (A2 #1): message_start.usage.output_tokens is an initial
          // cumulative baseline (final confirmation still requires message_delta.usage.output_tokens),
          // and later message_delta frames must never regress below it.
          if ("output_tokens" in rec && rec["output_tokens"] !== undefined) {
            if (isValidTokenCount(rec["output_tokens"])) {
              maxOutput = applyMonotonic(maxOutput, rec["output_tokens"]);
            } else {
              sawInvalidRaw = true;
            }
          }
          const cr = observeOptionalCount(rec, "cache_read_input_tokens");
          if (cr !== undefined) {
            const nextCr = applyMonotonic(maxCacheRead, cr);
            maxCacheRead = nextCr;
            lastCacheRead = nextCr;
          }
          const cw = observeOptionalCount(rec, "cache_creation_input_tokens");
          if (cw !== undefined) {
            const nextCw = applyMonotonic(maxCacheWrite, cw);
            maxCacheWrite = nextCw;
            lastCacheWrite = nextCw;
          }
          refreshAnthropicUsage();
        } else if (type === "message_delta") {
          sawPostStartEvent = true;
          if (!sawMessageStart) {
            markProtocolViolation();
            return;
          }
          const usage = ev["usage"];
          if (usage === undefined || usage === null) {
            return;
          }
          if (typeof usage !== "object" || Array.isArray(usage)) {
            sawInvalidRaw = true;
            observedUsage = undefined;
            return;
          }
          const rec = usage as Record<string, unknown>;
          if ("input_tokens" in rec && rec["input_tokens"] !== undefined && rec["input_tokens"] !== null) {
            if (isValidTokenCount(rec["input_tokens"])) {
              const nextIn = applyMonotonic(maxInput, rec["input_tokens"]);
              maxInput = nextIn;
              lastInput = nextIn;
              sawValidInput = true;
            } else {
              sawInvalidRaw = true;
            }
          }
          if ("output_tokens" in rec && rec["output_tokens"] !== undefined && rec["output_tokens"] !== null) {
            if (isValidTokenCount(rec["output_tokens"])) {
              const nextOut = applyMonotonic(maxOutput, rec["output_tokens"]);
              maxOutput = nextOut;
              lastOutput = nextOut;
              sawValidOutput = true;
            } else {
              sawInvalidRaw = true;
            }
          }
          const cr = observeOptionalCount(rec, "cache_read_input_tokens");
          if (cr !== undefined) {
            const nextCr = applyMonotonic(maxCacheRead, cr);
            maxCacheRead = nextCr;
            lastCacheRead = nextCr;
          }
          const cw = observeOptionalCount(rec, "cache_creation_input_tokens");
          if (cw !== undefined) {
            const nextCw = applyMonotonic(maxCacheWrite, cw);
            maxCacheWrite = nextCw;
            lastCacheWrite = nextCw;
          }
          refreshAnthropicUsage();
        }
        return;
      }

      if (
        type === "response.completed" ||
        type === "response.incomplete" ||
        type === "response.failed"
      ) {
        if (sealedAtTerminal) {
          tamperedAfterTerminal = true;
          return;
        }
        const resp = ev["response"];
        if (!resp || typeof resp !== "object" || Array.isArray(resp)) {
          sawInvalidRaw = true;
          observedUsage = undefined;
          sealedAtTerminal = true;
          sealedUsage = undefined;
          return;
        }
        const usage = (resp as Record<string, unknown>)["usage"];
        // R13-04 (A2 #3): response.failed may legitimately omit usage; when absent, leave
        // observedUsage undefined so the wrapper keeps its conservative pre-charge.
        if (type === "response.failed" && (usage === undefined || usage === null)) {
          sealedAtTerminal = true;
          sealedUsage = undefined;
          return;
        }
        if (!usage || typeof usage !== "object" || Array.isArray(usage)) {
          sawInvalidRaw = true;
          observedUsage = undefined;
          sealedAtTerminal = true;
          sealedUsage = undefined;
          return;
        }
        const rec = usage as Record<string, unknown>;
        const validIn = isValidTokenCount(rec["input_tokens"]);
        const validOut = isValidTokenCount(rec["output_tokens"]);
        if (validIn) sawValidInput = true;
        else sawInvalidRaw = true;

        if (validOut) sawValidOutput = true;
        else sawInvalidRaw = true;

        const details = rec["input_tokens_details"];
        if (details !== undefined && details !== null) {
          if (typeof details !== "object" || Array.isArray(details)) {
            sawInvalidRaw = true;
          } else {
            const detRec = details as Record<string, unknown>;
            const cached = observeOptionalCount(detRec, "cached_tokens") ?? 0;
            const cacheWrite = observeOptionalCount(detRec, "cache_write_tokens") ?? 0;
            if (validIn && cached + cacheWrite > (rec["input_tokens"] as number)) {
              sawInvalidRaw = true;
            }
          }
        }

        if (validIn && validOut && !sawInvalidRaw) {
          observedUsage = {
            input_tokens: rec["input_tokens"] as number,
            output_tokens: rec["output_tokens"] as number,
          };
          sealedUsage = Object.freeze({ ...observedUsage });
        } else {
          observedUsage = undefined;
          sealedUsage = undefined;
        }
        sealedAtTerminal = true;
        if (!abortedFreeze && !protocolViolation && sealedUsage !== undefined) {
          onSealed?.({ ...sealedUsage });
        }
      }
  };

  return {
    enableWireTapMode(): void {
      wireTapObserved = true;
    },
    freezeOnAbort(): void {
      abortedFreeze = true;
    },
    noteRawWireViolation(): void {
      if (abortedFreeze) return;
      if (sealedAtTerminal) {
        // R21-03 (Auditor 1 #3 / Auditor 2 #3): Preserve already-sealed verified terminal usage
        // across post-terminal malformed frames while marking tampering so tool batches and
        // cost_total remain rejected.
        tamperedAfterTerminal = true;
        return;
      }
      markProtocolViolation();
    },
    observeWireEvent(event: unknown): void {
      wireTapObserved = true;
      observeEvent(event);
    },
    observe(event: unknown): void {
      if (wireTapObserved) return;
      observeEvent(event);
    },
    isUsagePresentAndValid(): boolean {
      // R19-02 (Auditor 1 #2): Never settle/refund from unsealed mid-stream usage.
      return sealedAtTerminal && !protocolViolation && sealedUsage !== undefined;
    },
    getValidUsage(): { input_tokens: number; output_tokens: number } | undefined {
      // R19-02 (Auditor 1 #2): Only sealed terminal snapshots may adjust conservative reservations.
      return sealedAtTerminal && !protocolViolation && sealedUsage !== undefined
        ? { ...sealedUsage }
        : undefined;
    },
    wasTamperedAfterTerminal(): boolean {
      return tamperedAfterTerminal;
    },
    hasProtocolViolation(): boolean {
      return protocolViolation;
    },
  };
}

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function strictParseToolArgsJson(
  rawText: string,
): { ok: true; value: Record<string, unknown> } | { ok: false } {
  if (rawText.length === 0) {
    return { ok: false };
  }
  try {
    const parsed: unknown = JSON.parse(rawText);
    if (!isPlainJsonObject(parsed)) {
      return { ok: false };
    }
    return { ok: true, value: parsed };
  } catch {
    return { ok: false };
  }
}

interface WireToolCallTracker {
  observe(event: unknown): void;
  noteRawWireViolation(): void;
  hasOversizeAbort(): boolean;
  hasMalformedTerminalOutputWithCalls(): boolean;
  resolveFor(piToolCalls: readonly ToolCall[]): Array<{
    id: string;
    name: string;
    raw_arguments: unknown;
  }>;
}

/**
 * Tracks raw wire-level tool call payloads and closing block events (`content_block_stop`
 * for Anthropic; `response.output_item.done` for OpenAI) directly from provider SSE events
 * (R13-03 / A2 #1), bypassing pi-ai's lenient `repairJson` and partial-JSON snapshots.
 */
function createWireToolCallTracker(
  kind: "anthropic" | "openai" | "deepseek",
  trackerOpts?: { onOversizeAbort?: () => void },
): WireToolCallTracker {
  interface TrackedCall {
    id: string;
    callId: string;
    itemId: string;
    name: string;
    initialInput: unknown;
    initialArgsText: string | undefined;
    rawChunks: string[];
    argsBytes: number;
    hasDelta: boolean;
    doneArgsText: string | undefined;
    finalRawText: string | undefined;
    closed: boolean;
    invalid: boolean;
    parsedArgs: Record<string, unknown> | undefined;
  }

  interface TerminalSnapshotEntry {
    itemId: string;
    callId: string;
    name: string;
    arguments: string;
  }

  const calls: TrackedCall[] = [];
  const openByIndex = new Map<unknown, TrackedCall>();
  let streamMalformed = false;
  let malformedFloodFrames = 0;
  let totalArgsBytes = 0;
  let oversizeAborted = false;
  let sawMessageStart = false;
  let sawPostStartEvent = false;
  let sawTerminalEvent = false;
  let postTerminalMutation = false;
  let terminalOutputVerified = false;
  let terminalSnapshot: TerminalSnapshotEntry[] | null = null;
  let sawMalformedTerminalOutput = false;

  const tripOversize = (): void => {
    if (oversizeAborted) return;
    oversizeAborted = true;
    streamMalformed = true;
    terminalOutputVerified = false;
    terminalSnapshot = null;
    for (const c of calls) {
      c.invalid = true;
      c.rawChunks.length = 0;
    }
    openByIndex.clear();
    trackerOpts?.onOversizeAbort?.();
  };

  // R20-03 (Auditor 1 #4 / Auditor 2 Imp #4): Latch stream invalidity in O(1) without scanning
  // `calls`, and abort hostile protocol/post-terminal floods exceeding MAX_MALFORMED_STREAM_FRAMES.
  const recordMalformedFrame = (): void => {
    streamMalformed = true;
    terminalOutputVerified = false;
    terminalSnapshot = null;
    malformedFloodFrames += 1;
    if (malformedFloodFrames > MAX_MALFORMED_STREAM_FRAMES) {
      tripOversize();
    }
  };

  const recordDeltaBytes = (entry: TrackedCall, text: string): boolean => {
    const byteLen = Buffer.byteLength(text, "utf8");
    entry.argsBytes += byteLen;
    totalArgsBytes += byteLen;
    if (entry.argsBytes > MAX_SINGLE_TOOL_ARGS_BYTES || totalArgsBytes > MAX_TOTAL_TOOL_ARGS_BYTES) {
      tripOversize();
      return false;
    }
    return true;
  };

  const recordSnapshotBytes = (entry: TrackedCall, text: string): boolean => {
    const byteLen = Buffer.byteLength(text, "utf8");
    if (byteLen > MAX_SINGLE_TOOL_ARGS_BYTES) {
      tripOversize();
      return false;
    }
    const extra = Math.max(0, byteLen - entry.argsBytes);
    entry.argsBytes += extra;
    totalArgsBytes += extra;
    if (totalArgsBytes > MAX_TOTAL_TOOL_ARGS_BYTES) {
      tripOversize();
      return false;
    }
    return true;
  };

  // R15-02 (Auditor 2 #3): OpenAI Responses SDK contract requires `item_id` on every
  // `response.function_call_arguments.{delta,done}` event; reject missing, empty, or mismatched item_id.
  const verifyArgumentEventIdentity = (ev: Record<string, unknown>, entry: TrackedCall): boolean => {
    if (
      typeof ev["item_id"] !== "string" ||
      ev["item_id"].length === 0 ||
      ev["item_id"] !== entry.itemId
    ) {
      return false;
    }
    if (ev["call_id"] !== undefined) {
      if (typeof ev["call_id"] !== "string" || ev["call_id"] !== entry.callId) {
        return false;
      }
    }
    if (ev["name"] !== undefined) {
      if (typeof ev["name"] !== "string" || ev["name"] !== entry.name) {
        return false;
      }
    }
    return true;
  };

  return {
    noteRawWireViolation(): void {
      recordMalformedFrame();
    },

    observe(event: unknown): void {
      if (oversizeAborted) return;
      if (!event || typeof event !== "object" || Array.isArray(event)) return;
      const ev = event as Record<string, unknown>;
      const type = ev["type"];

      if (kind === "deepseek") {
        // Chat Completions chunks have no Responses `type`. Accumulate function.arguments
        // by stream index and seal them when finish_reason arrives.
        if (sawTerminalEvent) {
          const late = ev["choices"];
          if (Array.isArray(late)) {
            for (const choice of late) {
              if (!choice || typeof choice !== "object" || Array.isArray(choice)) continue;
              const delta = (choice as Record<string, unknown>)["delta"];
              if (!delta || typeof delta !== "object" || Array.isArray(delta)) continue;
              const lateCalls = (delta as Record<string, unknown>)["tool_calls"];
              if (Array.isArray(lateCalls) && lateCalls.length > 0) {
                postTerminalMutation = true;
                recordMalformedFrame();
                return;
              }
            }
          }
          return;
        }
        const choices = ev["choices"];
        if (!Array.isArray(choices)) return;
        for (const choice of choices) {
          if (!choice || typeof choice !== "object" || Array.isArray(choice)) {
            recordMalformedFrame();
            continue;
          }
          const choiceRec = choice as Record<string, unknown>;
          const delta = choiceRec["delta"];
          if (delta && typeof delta === "object" && !Array.isArray(delta)) {
            const toolCalls = (delta as Record<string, unknown>)["tool_calls"];
            if (Array.isArray(toolCalls)) {
              for (const toolCall of toolCalls) {
                if (!toolCall || typeof toolCall !== "object" || Array.isArray(toolCall)) {
                  recordMalformedFrame();
                  continue;
                }
                const tc = toolCall as Record<string, unknown>;
                const index = tc["index"];
                const key = typeof index === "number" && Number.isInteger(index) ? index : calls.length;
                let entry = typeof index === "number" ? openByIndex.get(key) : undefined;
                const fn = tc["function"];
                const fnRec = fn && typeof fn === "object" && !Array.isArray(fn) ? (fn as Record<string, unknown>) : undefined;
                const fnName = typeof fnRec?.["name"] === "string" ? fnRec["name"] : "";
                const callId = typeof tc["id"] === "string" ? tc["id"] : "";
                if (!entry) {
                  if (calls.length >= MAX_STREAM_TOOL_CALLS) {
                    tripOversize();
                    return;
                  }
                  entry = {
                    id: callId,
                    callId,
                    itemId: callId,
                    name: fnName,
                    initialInput: undefined,
                    initialArgsText: undefined,
                    rawChunks: [],
                    argsBytes: 0,
                    hasDelta: false,
                    doneArgsText: undefined,
                    finalRawText: undefined,
                    closed: false,
                    invalid: false,
                    parsedArgs: undefined,
                  };
                  calls.push(entry);
                  openByIndex.set(key, entry);
                }
                if (callId.length > 0 && entry.id.length === 0) {
                  entry.id = callId;
                  entry.callId = callId;
                  entry.itemId = callId;
                }
                if (fnName.length > 0) {
                  if (entry.name.length === 0) entry.name = fnName;
                  else if (entry.name !== fnName) {
                    entry.invalid = true;
                    recordMalformedFrame();
                  }
                }
                const args = fnRec?.["arguments"];
                if (typeof args === "string" && args.length > 0) {
                  if (!recordDeltaBytes(entry, args)) return;
                  entry.hasDelta = true;
                  entry.rawChunks.push(args);
                }
              }
            }
          }
          const finish = choiceRec["finish_reason"];
          if (typeof finish !== "string" || finish.length === 0) continue;
          for (const entry of calls) {
            if (entry.closed) continue;
            entry.closed = true;
            const rawText = entry.rawChunks.join("");
            const parsed = strictParseToolArgsJson(rawText);
            if (!parsed.ok || entry.name.length === 0 || entry.id.length === 0) {
              entry.invalid = true;
              recordMalformedFrame();
            } else {
              entry.parsedArgs = parsed.value;
              entry.finalRawText = rawText;
            }
          }
          openByIndex.clear();
          const sealed =
            !streamMalformed &&
            calls.every(
              (call) =>
                call.closed &&
                !call.invalid &&
                call.parsedArgs !== undefined &&
                call.finalRawText !== undefined,
            );
          if (sealed && (calls.length > 0 || finish === "stop")) {
            terminalSnapshot = calls.map((call) => ({
              itemId: call.itemId,
              callId: call.callId,
              name: call.name,
              arguments: call.finalRawText!,
            }));
            terminalOutputVerified = true;
            sawTerminalEvent = true;
          } else {
            recordMalformedFrame();
            sawTerminalEvent = true;
          }
        }
        return;
      }

      if (kind === "anthropic") {
        // R17-02 / R20-03 (Auditor 1 #3/#4): Seal the Anthropic tool batch on the unique
        // `message_stop` terminal event ONLY after a unique leading `message_start`. Any
        // missing `message_start`, duplicate `message_start`/`message_stop`, or post-terminal
        // frame poisons the batch in O(1) and aborts hostile floods.
        const isAntTerminal = type === "message_stop";
        const isAntPostTerminalFrame =
          type === "message_start" ||
          type === "message_delta" ||
          type === "content_block_start" ||
          type === "content_block_delta" ||
          type === "content_block_stop";
        if (sawTerminalEvent && (isAntTerminal || isAntPostTerminalFrame)) {
          postTerminalMutation = true;
          recordMalformedFrame();
          return;
        }
        if (type === "message_start") {
          if (sawMessageStart || sawPostStartEvent) {
            recordMalformedFrame();
            return;
          }
          sawMessageStart = true;
          return;
        }
        if (type === "message_delta") {
          sawPostStartEvent = true;
          if (!sawMessageStart) {
            recordMalformedFrame();
          }
          return;
        }
        if (type === "content_block_start") {
          sawPostStartEvent = true;
          if (!sawMessageStart || streamMalformed) {
            recordMalformedFrame();
            return;
          }
          const block = ev["content_block"];
          if (!block || typeof block !== "object" || Array.isArray(block)) return;
          const bRec = block as Record<string, unknown>;
          if (bRec["type"] !== "tool_use") return;
          if (calls.length >= MAX_STREAM_TOOL_CALLS) {
            tripOversize();
            return;
          }
          const idx = ev["index"];
          const existing = openByIndex.get(idx);
          if (existing) {
            existing.invalid = true;
            recordMalformedFrame();
            return;
          }
          const blockId = typeof bRec["id"] === "string" ? bRec["id"] : "";
          const blockName = typeof bRec["name"] === "string" ? bRec["name"] : "";
          const entry: TrackedCall = {
            id: blockId,
            callId: blockId,
            itemId: blockId,
            name: blockName,
            initialInput: bRec["input"],
            initialArgsText: undefined,
            rawChunks: [],
            argsBytes: 0,
            hasDelta: false,
            doneArgsText: undefined,
            finalRawText: undefined,
            closed: false,
            invalid: blockId.length === 0 || blockName.length === 0,
            parsedArgs: undefined,
          };
          if (entry.invalid) {
            recordMalformedFrame();
          }
          calls.push(entry);
          openByIndex.set(idx, entry);
          if (isPlainJsonObject(entry.initialInput) && Object.keys(entry.initialInput).length > 0) {
            if (!recordSnapshotBytes(entry, JSON.stringify(entry.initialInput))) {
              return;
            }
          }
        } else if (type === "content_block_delta") {
          sawPostStartEvent = true;
          if (!sawMessageStart || streamMalformed) {
            recordMalformedFrame();
            return;
          }
          const delta = ev["delta"];
          if (!delta || typeof delta !== "object" || Array.isArray(delta)) return;
          const dRec = delta as Record<string, unknown>;
          if (dRec["type"] !== "input_json_delta") return;
          const entry = openByIndex.get(ev["index"]);
          if (!entry || entry.closed) {
            recordMalformedFrame();
            return;
          }
          const partial = dRec["partial_json"];
          if (typeof partial !== "string") {
            entry.invalid = true;
            recordMalformedFrame();
            return;
          }
          if (!recordDeltaBytes(entry, partial)) {
            return;
          }
          entry.hasDelta = true;
          entry.rawChunks.push(partial);
        } else if (type === "content_block_stop") {
          sawPostStartEvent = true;
          if (!sawMessageStart || streamMalformed) {
            recordMalformedFrame();
            return;
          }
          const idx = ev["index"];
          const entry = openByIndex.get(idx);
          if (!entry) return;
          openByIndex.delete(idx);
          entry.closed = true;
          if (entry.invalid) {
            entry.parsedArgs = undefined;
            recordMalformedFrame();
            return;
          }
          if (entry.hasDelta) {
            const rawText = entry.rawChunks.join("");
            if (rawText.length === 0) {
              if (isPlainJsonObject(entry.initialInput)) {
                entry.parsedArgs = entry.initialInput;
                entry.finalRawText = JSON.stringify(entry.initialInput);
              } else {
                entry.invalid = true;
                recordMalformedFrame();
              }
            } else {
              const parsed = strictParseToolArgsJson(rawText);
              if (parsed.ok) {
                entry.parsedArgs = parsed.value;
                entry.finalRawText = rawText;
              } else {
                entry.invalid = true;
                recordMalformedFrame();
              }
            }
          } else if (isPlainJsonObject(entry.initialInput)) {
            entry.parsedArgs = entry.initialInput;
            entry.finalRawText = JSON.stringify(entry.initialInput);
          } else {
            entry.invalid = true;
            recordMalformedFrame();
          }
        } else if (type === "message_stop") {
          sawTerminalEvent = true;
          if (
            !sawMessageStart ||
            streamMalformed ||
            postTerminalMutation ||
            openByIndex.size > 0 ||
            calls.some(
              (c) =>
                !c.closed ||
                c.invalid ||
                c.parsedArgs === undefined ||
                c.finalRawText === undefined,
            )
          ) {
            recordMalformedFrame();
            return;
          }
          terminalSnapshot = calls.map((c) => ({
            itemId: c.itemId,
            callId: c.callId,
            name: c.name,
            arguments: c.finalRawText!,
          }));
          terminalOutputVerified = true;
        }
        return;
      }

      // OpenAI Responses stream events
      // R16-01 / R20-03 (Auditor 1 #4 / Auditor 2 #1 & Imp #4): Once a terminal event
      // (`response.completed` / `response.incomplete`) has arrived, ANY subsequent tool/item/delta/done
      // event or duplicate terminal event poisons the batch in O(1) without scanning or growing `calls`,
      // and aborts hostile floods immediately.
      const isOpenAiTerminal = type === "response.completed" || type === "response.incomplete";
      const isOpenAiToolOrItemEvent =
        type === "response.output_item.added" ||
        type === "response.output_item.done" ||
        type === "response.function_call_arguments.delta" ||
        type === "response.function_call_arguments.done" ||
        type === "response.custom_tool_call_input.delta" ||
        type === "response.custom_tool_call_input.done";
      if (sawTerminalEvent && (isOpenAiTerminal || isOpenAiToolOrItemEvent)) {
        postTerminalMutation = true;
        if (isOpenAiTerminal && !sawMalformedTerminalOutput) {
          const resp = ev["response"];
          if (
            !resp ||
            typeof resp !== "object" ||
            Array.isArray(resp) ||
            !Array.isArray((resp as Record<string, unknown>)["output"])
          ) {
            sawMalformedTerminalOutput = true;
          }
        } else if (
          calls.length === 0 &&
          (type === "response.output_item.added" || type === "response.output_item.done")
        ) {
          const item = ev["item"];
          if (item && typeof item === "object" && !Array.isArray(item)) {
            const iRec = item as Record<string, unknown>;
            if (iRec["type"] === "function_call" || iRec["type"] === "custom_tool_call") {
              const callId = typeof iRec["call_id"] === "string" ? iRec["call_id"] : "";
              const itemId = typeof iRec["id"] === "string" ? iRec["id"] : "";
              const name = typeof iRec["name"] === "string" ? iRec["name"] : "";
              calls.push({
                id: `${callId}|${itemId}`,
                callId,
                itemId,
                name,
                initialInput: undefined,
                initialArgsText: undefined,
                rawChunks: [],
                argsBytes: 0,
                hasDelta: false,
                doneArgsText: undefined,
                finalRawText: undefined,
                closed: true,
                invalid: true,
                parsedArgs: undefined,
              });
            }
          }
        }
        recordMalformedFrame();
        return;
      }

      if (streamMalformed && !isOpenAiTerminal) {
        if (isOpenAiToolOrItemEvent) {
          recordMalformedFrame();
        }
        return;
      }

      if (type === "response.output_item.added") {
        const item = ev["item"];
        if (!item || typeof item !== "object" || Array.isArray(item)) return;
        const iRec = item as Record<string, unknown>;
        const itemType = iRec["type"];
        if (itemType !== "function_call" && itemType !== "custom_tool_call") return;
        if (calls.length >= MAX_STREAM_TOOL_CALLS) {
          tripOversize();
          return;
        }
        const idx = ev["output_index"];
        const existing = openByIndex.get(idx);
        if (existing) {
          existing.invalid = true;
          streamMalformed = true;
        }
        const callId = typeof iRec["call_id"] === "string" ? iRec["call_id"] : "";
        const itemId = typeof iRec["id"] === "string" ? iRec["id"] : "";
        const name = typeof iRec["name"] === "string" ? iRec["name"] : "";
        const rawInit = iRec["arguments"];
        const badInit =
          itemType === "custom_tool_call" ||
          callId.length === 0 ||
          itemId.length === 0 ||
          name.length === 0 ||
          (rawInit !== undefined && rawInit !== null && typeof rawInit !== "string");
        const entry: TrackedCall = {
          id: `${callId}|${itemId}`,
          callId,
          itemId,
          name,
          initialInput: undefined,
          initialArgsText: typeof rawInit === "string" && rawInit.length > 0 ? rawInit : undefined,
          rawChunks: [],
          argsBytes: 0,
          hasDelta: false,
          doneArgsText: undefined,
          finalRawText: undefined,
          closed: false,
          invalid: badInit,
          parsedArgs: undefined,
        };
        if (badInit) {
          streamMalformed = true;
        }
        calls.push(entry);
        openByIndex.set(idx, entry);
        if (entry.initialArgsText !== undefined && !recordSnapshotBytes(entry, entry.initialArgsText)) {
          return;
        }
      } else if (type === "response.function_call_arguments.delta") {
        const entry = openByIndex.get(ev["output_index"]);
        if (!entry || entry.closed) {
          streamMalformed = true;
          return;
        }
        if (!verifyArgumentEventIdentity(ev, entry)) {
          entry.invalid = true;
          streamMalformed = true;
          return;
        }
        const delta = ev["delta"];
        if (typeof delta !== "string") {
          entry.invalid = true;
          streamMalformed = true;
          return;
        }
        if (!recordDeltaBytes(entry, delta)) {
          return;
        }
        entry.hasDelta = true;
        entry.rawChunks.push(delta);
      } else if (type === "response.function_call_arguments.done") {
        const entry = openByIndex.get(ev["output_index"]);
        if (!entry || entry.closed) {
          streamMalformed = true;
          return;
        }
        if (!verifyArgumentEventIdentity(ev, entry)) {
          entry.invalid = true;
          streamMalformed = true;
          return;
        }
        const argsStr = ev["arguments"];
        if (typeof argsStr !== "string") {
          entry.invalid = true;
          streamMalformed = true;
          return;
        }
        if (!recordSnapshotBytes(entry, argsStr)) {
          return;
        }
        if (entry.doneArgsText !== undefined && entry.doneArgsText !== argsStr) {
          entry.invalid = true;
          streamMalformed = true;
          return;
        }
        entry.doneArgsText = argsStr;
      } else if (
        type === "response.custom_tool_call_input.delta" ||
        type === "response.custom_tool_call_input.done"
      ) {
        streamMalformed = true;
      } else if (type === "response.output_item.done") {
        const item = ev["item"];
        if (!item || typeof item !== "object" || Array.isArray(item)) return;
        const iRec = item as Record<string, unknown>;
        const itemType = iRec["type"];
        if (itemType !== "function_call" && itemType !== "custom_tool_call") return;
        const idx = ev["output_index"];
        const doneCallId = typeof iRec["call_id"] === "string" ? iRec["call_id"] : "";
        const doneItemId = typeof iRec["id"] === "string" ? iRec["id"] : "";
        const doneName = typeof iRec["name"] === "string" ? iRec["name"] : "";
        let entry = openByIndex.get(idx);
        if (entry) {
          // R14-02 (A1 #4 / A2 #2): End event identity must exactly match the opened tool call.
          if (
            doneCallId.length === 0 ||
            doneItemId.length === 0 ||
            doneName.length === 0 ||
            doneCallId !== entry.callId ||
            doneItemId !== entry.itemId ||
            doneName !== entry.name
          ) {
            entry.invalid = true;
            streamMalformed = true;
          }
        } else {
          if (calls.length >= MAX_STREAM_TOOL_CALLS) {
            tripOversize();
            return;
          }
          const badIdentity =
            itemType === "custom_tool_call" ||
            doneCallId.length === 0 ||
            doneItemId.length === 0 ||
            doneName.length === 0;
          entry = {
            id: `${doneCallId}|${doneItemId}`,
            callId: doneCallId,
            itemId: doneItemId,
            name: doneName,
            initialInput: undefined,
            initialArgsText: undefined,
            rawChunks: [],
            argsBytes: 0,
            hasDelta: false,
            doneArgsText: undefined,
            finalRawText: undefined,
            closed: false,
            invalid: badIdentity,
            parsedArgs: undefined,
          };
          if (badIdentity) {
            streamMalformed = true;
          }
          calls.push(entry);
        }
        openByIndex.delete(idx);
        entry.closed = true;
        if (itemType === "custom_tool_call" || entry.invalid) {
          entry.invalid = true;
          entry.parsedArgs = undefined;
          streamMalformed = true;
          return;
        }
        const itemArgs = iRec["arguments"];
        if (itemArgs !== undefined && itemArgs !== null && typeof itemArgs !== "string") {
          entry.invalid = true;
          streamMalformed = true;
          return;
        }
        if (typeof itemArgs === "string" && itemArgs.length > 0 && !recordSnapshotBytes(entry, itemArgs)) {
          return;
        }

        // R14-02: Every observed raw argument payload (initial, concatenated deltas, arguments.done,
        // and output_item.done) must independently parse as strict JSON object and agree identically,
        // so malformed or conflicting deltas can never be masked by a valid closing payload.
        const rawSources: string[] = [];
        if (entry.initialArgsText !== undefined) {
          rawSources.push(entry.initialArgsText);
        }
        if (entry.hasDelta) {
          rawSources.push(entry.rawChunks.join(""));
        }
        if (entry.doneArgsText !== undefined) {
          rawSources.push(entry.doneArgsText);
        }
        if (typeof itemArgs === "string" && itemArgs.length > 0) {
          rawSources.push(itemArgs);
        }
        if (rawSources.length === 0) {
          entry.invalid = true;
          streamMalformed = true;
          return;
        }
        let canonicalRaw: string | undefined;
        let canonicalParsed: Record<string, unknown> | undefined;
        for (const raw of rawSources) {
          const parsed = strictParseToolArgsJson(raw);
          if (!parsed.ok) {
            entry.invalid = true;
            streamMalformed = true;
            return;
          }
          if (canonicalRaw === undefined) {
            canonicalRaw = raw;
            canonicalParsed = parsed.value;
          } else if (raw !== canonicalRaw) {
            entry.invalid = true;
            streamMalformed = true;
            return;
          }
        }
        if (canonicalRaw === undefined || canonicalParsed === undefined) {
          entry.invalid = true;
          streamMalformed = true;
          return;
        }
        entry.finalRawText = canonicalRaw;
        entry.parsedArgs = canonicalParsed;
      } else if (type === "response.completed" || type === "response.incomplete") {
        // R15-02 (Auditor 1 #1 & Auditor 2 #3) / R16-01 (Auditor 2 #1): Mandatory 1-to-1
        // reconciliation of terminal `response.output` against tracked tool calls, snapshotting
        // the exact verified batch on the single allowed terminal event.
        sawTerminalEvent = true;
        const resp = ev["response"];
        if (!resp || typeof resp !== "object" || Array.isArray(resp)) {
          terminalOutputVerified = false;
          terminalSnapshot = null;
          sawMalformedTerminalOutput = true;
          streamMalformed = true;
          for (const c of calls) c.invalid = true;
          return;
        }
        const output = (resp as Record<string, unknown>)["output"];
        if (!Array.isArray(output)) {
          terminalOutputVerified = false;
          terminalSnapshot = null;
          sawMalformedTerminalOutput = true;
          streamMalformed = true;
          for (const c of calls) c.invalid = true;
          return;
        }
        const outputToolItems: Array<Record<string, unknown>> = [];
        for (const item of output) {
          if (!item || typeof item !== "object" || Array.isArray(item)) {
            terminalOutputVerified = false;
            terminalSnapshot = null;
            sawMalformedTerminalOutput = true;
            streamMalformed = true;
            for (const c of calls) c.invalid = true;
            return;
          }
          const iRec = item as Record<string, unknown>;
          if (iRec["type"] === "function_call" || iRec["type"] === "custom_tool_call") {
            outputToolItems.push(iRec);
          }
        }
        if (openByIndex.size > 0 || outputToolItems.length !== calls.length) {
          terminalOutputVerified = false;
          terminalSnapshot = null;
          streamMalformed = true;
          for (const c of calls) c.invalid = true;
          return;
        }
        let allMatched = true;
        const verifiedEntries: TerminalSnapshotEntry[] = [];
        for (let i = 0; i < outputToolItems.length; i += 1) {
          const cItem = outputToolItems[i]!;
          const tracked = calls[i]!;
          const cType = cItem["type"];
          const cId = typeof cItem["id"] === "string" ? cItem["id"] : "";
          const cCallId = typeof cItem["call_id"] === "string" ? cItem["call_id"] : "";
          const cName = typeof cItem["name"] === "string" ? cItem["name"] : "";
          const cArgs = cItem["arguments"];
          if (
            cType !== "function_call" ||
            cId !== tracked.itemId ||
            cCallId !== tracked.callId ||
            cName !== tracked.name ||
            typeof cArgs !== "string" ||
            tracked.finalRawText === undefined ||
            cArgs !== tracked.finalRawText
          ) {
            tracked.invalid = true;
            streamMalformed = true;
            allMatched = false;
          } else {
            verifiedEntries.push({
              itemId: cId,
              callId: cCallId,
              name: cName,
              arguments: cArgs,
            });
          }
        }
        terminalOutputVerified = allMatched && !streamMalformed && !postTerminalMutation;
        terminalSnapshot = terminalOutputVerified ? verifiedEntries : null;
      }
    },

    hasOversizeAbort(): boolean {
      return oversizeAborted;
    },

    hasMalformedTerminalOutputWithCalls(): boolean {
      return sawMalformedTerminalOutput && calls.length > 0;
    },

    resolveFor(piToolCalls: readonly ToolCall[]) {
      if (piToolCalls.length === 0 && calls.length === 0) {
        return [];
      }
      const terminalOk =
        sawTerminalEvent &&
        terminalOutputVerified &&
        !postTerminalMutation &&
        terminalSnapshot !== null &&
        terminalSnapshot.length === calls.length &&
        terminalSnapshot.every((snap, idx) => {
          const tracked = calls[idx]!;
          return (
            tracked.itemId === snap.itemId &&
            tracked.callId === snap.callId &&
            tracked.name === snap.name &&
            tracked.finalRawText === snap.arguments
          );
        });
      const batchValid =
        terminalOk &&
        !streamMalformed &&
        openByIndex.size === 0 &&
        calls.length === piToolCalls.length &&
        piToolCalls.every((tc, idx) => {
          const tracked = calls[idx]!;
          const piHasError =
            (tc as ToolCall & { argumentsError?: unknown }).argumentsError !== undefined;
          return (
            !piHasError &&
            tracked.closed &&
            !tracked.invalid &&
            tracked.parsedArgs !== undefined &&
            tracked.id === tc.id &&
            tracked.name === tc.name
          );
        });
      if (!batchValid) {
        if (piToolCalls.length > 0) {
          return piToolCalls.map((tc) => ({
            id: tc.id,
            name: tc.name,
            raw_arguments: undefined,
          }));
        }
        return calls.map((c) => ({
          id: c.id,
          name: c.name,
          raw_arguments: undefined,
        }));
      }
      return piToolCalls.map((tc, idx) => ({
        id: tc.id,
        name: tc.name,
        raw_arguments: calls[idx]!.parsedArgs,
      }));
    },
  };
}

function parseAssistantOutput(
  finalMsg: AssistantMessage,
  httpStatus: number | undefined,
  usageTracker: WireUsageTracker,
  toolCallTracker: WireToolCallTracker,
  configuredRates: ConfiguredPricingRates | null,
): LLMStreamResult {
  const wireUsage = usageTracker.getValidUsage();
  const usage = finalMsg.usage;
  if (
    usageTracker.hasProtocolViolation() ||
    !usageTracker.isUsagePresentAndValid() ||
    wireUsage === undefined ||
    !isValidTokenCount(wireUsage.input_tokens) ||
    !isValidTokenCount(wireUsage.output_tokens)
  ) {
    const out: LLMStreamResult = { ok: false, error_kind: "invalid_usage" };
    if (httpStatus !== undefined) out.http_status = httpStatus;
    return out;
  }

  const tampered = usageTracker.wasTamperedAfterTerminal();
  if (!tampered) {
    if (
      !usage ||
      typeof usage !== "object" ||
      !isValidTokenCount(usage.input) ||
      !isValidTokenCount(usage.output) ||
      !isValidTokenCount(usage.cacheRead) ||
      !isValidTokenCount(usage.cacheWrite) ||
      !isValidTokenCount(usage.input + usage.cacheRead + usage.cacheWrite)
    ) {
      const out: LLMStreamResult = { ok: false, error_kind: "invalid_usage" };
      if (httpStatus !== undefined) out.http_status = httpStatus;
      return out;
    }
  }

  const piToolCalls = finalMsg.content.filter((b): b is ToolCall => b.type === "toolCall");
  const toolCalls = toolCallTracker.resolveFor(piToolCalls);
  const text = finalMsg.content
    .filter((b): b is { type: "text"; text: string } => b.type === "text")
    .map((b) => b.text)
    .join("");
  const stopReason =
    finalMsg.stopReason === "toolUse"
      ? "tool_use"
      : finalMsg.stopReason === "length"
        ? "length"
        : "stop";

  // R22-04 / R23-03 / R24-04 (A1 Imp #3/#4, A2 Imp #2/#3 / eval.md K2 / R34): Emit `cost_total`
  // (including known `$0` when every incurred token bucket has an explicit `0` rate) ONLY when
  // non-placeholder pricing is configured AND every incurred token bucket (`input`, `output`,
  // `cacheRead`, `cacheWrite` with count > 0) has an explicitly configured finite >= 0 rate.
  const hasAllIncurredRates =
    !tampered &&
    usage !== undefined &&
    configuredRates !== null &&
    (usage.input === 0 || configuredRates.input !== undefined) &&
    (usage.output === 0 || configuredRates.output !== undefined) &&
    (usage.cacheRead === 0 || configuredRates.cacheRead !== undefined) &&
    (usage.cacheWrite === 0 || configuredRates.cacheWrite !== undefined);
  const rawCostTotal = hasAllIncurredRates ? usage.cost.total : undefined;
  const knownCostTotal =
    typeof rawCostTotal === "number" &&
    Number.isFinite(rawCostTotal) &&
    rawCostTotal >= 0
      ? rawCostTotal
      : undefined;

  const outcome: LLMStreamResult = {
    ok: true,
    text,
    tool_calls: toolCalls,
    usage: {
      input_tokens: wireUsage.input_tokens,
      output_tokens: wireUsage.output_tokens,
    },
    usage_present: true,
    ...(knownCostTotal !== undefined ? { cost_total: knownCostTotal, cost_known: true } : {}),
    stop_reason: stopReason,
  };
  if (httpStatus !== undefined) outcome.http_status = httpStatus;
  return outcome;
}

const ALLOWED_ACCEPT_VALUES = new Set(["application/json", "text/event-stream"]);

function sanitizeOutboundHeaders(
  kind: RealProviderKind,
  expectedApiKey: string,
  rawInput: RequestInit["headers"],
  closeConnection: boolean,
): Headers {
  // R4-01 (A1-#1): Build outbound headers strictly from a closed allowlist without reading process.env,
  // blocking ANTHROPIC_CUSTOM_HEADERS, OPENAI_CUSTOM_HEADERS, ANTHROPIC_AUTH_TOKEN, OPENAI_ORG_ID,
  // OPENAI_PROJECT_ID, and any arbitrary env-injected headers from reaching the wire.
  const incoming = new Headers(rawInput);
  const clean = new Headers();

  clean.set("content-type", "application/json");
  const accept = incoming.get("accept")?.trim().toLowerCase();
  if (accept && ALLOWED_ACCEPT_VALUES.has(accept)) {
    clean.set("accept", accept);
  }

  if (kind === "anthropic") {
    clean.set("anthropic-version", "2023-06-01");
    clean.set("x-api-key", expectedApiKey);
  } else {
    clean.set("authorization", `Bearer ${expectedApiKey}`);
  }

  if (closeConnection) {
    clean.set("connection", "close");
  }
  return clean;
}

function checkCallDeadlineFailClosed(opts: LLMCallOptions, callDeadlineAtMs?: number): number | null {
  if (!opts.clock) return null;
  let now: number;
  try {
    now = opts.clock.now();
  } catch (err) {
    throw new ClockReadError(err);
  }
  if (typeof now !== "number" || !Number.isFinite(now)) {
    throw new ClockReadError();
  }
  if (opts.deadlineAtMs !== undefined && now >= opts.deadlineAtMs) {
    throw new PreSendDeadlineError();
  }
  // R6-03 / R8-02 (A1-2/A2-Imp1): Fail closed on throwing/non-finite clock.now() and enforce
  // strict remaining >= minNeeded (`now > deadlineAt - minNeeded`) right before wire transmission.
  if (opts.latestSendAtMs !== undefined && now > opts.latestSendAtMs) {
    throw new PreSendDeadlineError();
  }
  // R19-03 (Auditor 1 #3): Enforce per-call monotonic timeout deadline (`countTimeoutMs` / `attemptTimeoutMs`)
  // synchronously right before wire write, even when wall-clock `setTimeout` has not yet fired.
  if (callDeadlineAtMs !== undefined && now >= callDeadlineAtMs) {
    throw new CallTimeoutPreSendError();
  }
  return now;
}

// R36-01 (A1 #1 + A2 #3 + A1 Imp #1/#4 + A2 Imp #1/#2): ONE bracketed final-commit boundary shared by
// count AND stream that charges the FINAL clock sample's own duration against the budget and closes the
// injected-clock gap after the last credential confirmation:
//   monoEntry -> t0 sample -> c0 confirm -> monoBeforeT1 -> t1 sample -> c1 confirm -> t2 sample ->
//   c2 confirm -> trusted projected budget check, with ZERO clock.now() calls after c2.
// The trusted monotonic anchors are captured BEFORE each clock sample, so a busy-wait INSIDE the t1
// sample (timer blocked) is charged via `performance.now() - monoBeforeT1`; an injected clock advance
// inside c1 is caught by the t2 sample; and a credential revoked inside t2 is caught by c2 (which must
// still match c1). Every rejection throws a pre-send error so the transport's onAbortBeforeFlush rolls
// back the conservative pre-charge and releases the unique half-open probe slot (0 bytes, 0 usage, 0
// transmitted attempts, probe immediately re-acquirable at the same monotonic timestamp).
function runBracketedFinalCommit(
  deadlineCheck: () => number | null,
  confirmCredential: (() => PreWriteAuthorization) | undefined,
  enforceAuth: (auth: PreWriteAuthorization) => void,
  isAborted: () => boolean,
  opts: LLMCallOptions,
  callDeadlineAtMs: number | undefined,
  markPreSendDeadline: () => void,
  markCallTimeout: () => void,
): void {
  const enforceProjectedValue = (projected: number): void => {
    if (opts.deadlineAtMs !== undefined && projected >= opts.deadlineAtMs) {
      markPreSendDeadline();
      throw new PreSendDeadlineError();
    }
    if (opts.latestSendAtMs !== undefined && projected > opts.latestSendAtMs) {
      markPreSendDeadline();
      throw new PreSendDeadlineError();
    }
    if (callDeadlineAtMs !== undefined && projected >= callDeadlineAtMs) {
      markCallTimeout();
      throw new CallTimeoutPreSendError();
    }
  };
  const enforceProjectedBudget = (base: number | null, elapsed: number): void => {
    if (base === null) return;
    enforceProjectedValue(base + Math.max(0, elapsed));
  };
  if (isAborted()) {
    throw makeProviderAbortError();
  }
  const monoEntry = performance.now();
  let latestSample: number | null = null;
  let monoAtLatestSample = monoEntry;
  const recordSample = (sample: number | null, monoBefore: number): void => {
    if (sample !== null) {
      latestSample = sample;
      monoAtLatestSample = monoBefore;
    }
  };
  const monoBeforeT0 = performance.now();
  const t0 = deadlineCheck();
  recordSample(t0, monoBeforeT0);
  const c0 = confirmCredential ? confirmCredential() : null;
  if (c0 !== null) enforceAuth(c0);
  const monoBeforeT1 = performance.now();
  enforceProjectedBudget(t0, monoBeforeT1 - monoEntry);
  const t1 = deadlineCheck();
  recordSample(t1, monoBeforeT1);
  const c1 = confirmCredential ? confirmCredential() : null;
  if (c1 !== null) enforceAuth(c1);
  // t2 catches ANY injected clock advance inside c1; c2 (zero clock reads afterwards) catches a
  // credential revoked inside t2 and must agree with c1.
  const monoBeforeT2 = performance.now();
  const t2 = deadlineCheck();
  recordSample(t2, monoBeforeT2);
  const c2 = confirmCredential ? confirmCredential() : null;
  if (c2 !== null) enforceAuth(c2);
  if (c1 !== null && c2 !== null && (c1.ok !== c2.ok || (!c1.ok && !c2.ok && c1.reason !== c2.reason))) {
    throw makeProviderAbortError();
  }
  if (isAborted()) {
    throw makeProviderAbortError();
  }
  // R37-03 (A1 #3 + A2 #2): a final clock sample AFTER c2 catches an injected monotonic advance during
  // c2 (credential still valid) right up to the commit; c3 re-confirms the credential so a rotation
  // inside t3 is not delivered. Zero clock reads after t3.
  const monoBeforeT3 = performance.now();
  const t3 = deadlineCheck();
  recordSample(t3, monoBeforeT3);
  const c3 = confirmCredential ? confirmCredential() : null;
  if (c3 !== null) enforceAuth(c3);
  if (c2 !== null && c3 !== null && (c2.ok !== c3.ok || (!c2.ok && !c3.ok && c2.reason !== c3.reason))) {
    throw makeProviderAbortError();
  }
  if (isAborted()) {
    throw makeProviderAbortError();
  }
  const monoAfterC3 = performance.now();
  const base = t3 ?? t2 ?? t1;
  if (base !== null) {
  // R37-03: conservative legacy envelope (near-deadline in-budget count/stream must not false-reject).
    const realFromT1 = Math.max(0, monoAfterC3 - monoBeforeT1);
    const projected = Math.max(base, (t1 ?? base) + realFromT1);
    enforceProjectedValue(projected);
  }
  // R39-04 (A1 #1 + A2 #4): charge the FINAL credential confirmation's wall time onto the last clock
  // sample (t3 + mono since the t3 sample) UNCONDITIONALLY. The old `paired > legacy` guard was dead:
  // with base = t3 and monoAtLatestSample >= monoBeforeT1, paired could never exceed the legacy
  // envelope, so a t3 still in budget followed by a c3 that burns past the deadline wrote bytes.
  // R40-01 (A1 #1 + A2 #5): the paired projection now enforces ALL THREE bounds, including the
  // latestSendAtMs minimum-remaining reserve: t3 passing the reserve gate at the sample does not
  // license c3 to burn the 1s/5s send reserve while deadlineAtMs is still ahead.
  // R41-03 (A2 #3): the reserve bound uses the SAME exact un-rounded monotonic projection as the two
  // absolute deadlines (paired = t3 + c3Elapsed). The previous Math.floor(c3Elapsed) quantized a sub-ms
  // final confirmation to 0, so at t3 === latestSendAtMs a < 1ms c3 wrote bytes BELOW the 1s/5s reserve
  // (MonotonicClock allows fractional ms; the frozen spec gives no tolerance). Exact equality
  // (paired === latestSendAtMs) still passes the strict > gate; any positive elapsed past the line is
  // rejected (0 bytes, pre-charge rolled back, half-open probe released). Covers count AND completion.
  if (t3 !== null) {
    const c3Elapsed = Math.max(0, monoAfterC3 - monoBeforeT3);
    const paired = t3 + c3Elapsed;
    if (opts.deadlineAtMs !== undefined && paired >= opts.deadlineAtMs) {
      markPreSendDeadline();
      throw new PreSendDeadlineError();
    }
    if (opts.latestSendAtMs !== undefined && paired > opts.latestSendAtMs) {
      markPreSendDeadline();
      throw new PreSendDeadlineError();
    }
    if (callDeadlineAtMs !== undefined && paired >= callDeadlineAtMs) {
      markCallTimeout();
      throw new CallTimeoutPreSendError();
    }
  }
  // R49-03 / R50-01: host-domain 1s/5s cutoff after the final secret read. Prefer the
  // live getter so authorizeWrite / credential rechecks that tightened the effective
  // deadline after options were built are visible here. A stale injected timestamp can
  // still show the send inside latestSendAtMs while host time has already crossed.
  const latestHostCutoff =
    typeof opts.getLatestSendHostDeadlineMs === "function"
      ? opts.getLatestSendHostDeadlineMs()
      : opts.latestSendHostDeadlineMs;
  if (
    typeof latestHostCutoff === "number" &&
    Number.isFinite(latestHostCutoff) &&
    !(performance.now() < latestHostCutoff)
  ) {
    markPreSendDeadline();
    throw new PreSendDeadlineError();
  }
}

async function enforceBoundedResponseBody(
  resp: Response,
  maxBytes: number,
  onTooLarge?: () => void,
  signal?: AbortSignal | null,
): Promise<Response> {
  // R23-04 / R24-04 (A1 Imp #1 / A2 Imp #1/#2): Use the exact same RFC 9110 Content-Length parser
  // as owned http-transport and bound body cancellation by signal + cleanup timeout BEFORE rejecting
  // so over-limit Content-Length rejects pre-body promptly even if cancel() never resolves.
  const declaredLen = parseDeclaredContentLength(resp.headers.get("content-length"));
  if (declaredLen !== undefined && declaredLen > maxBytes) {
    onTooLarge?.();
    await cancelResponseBody(resp, signal);
    throw new ResponseTooLargeError(maxBytes, declaredLen);
  }
  const sourceBody = resp.body;
  if (sourceBody === null) return resp;
  const reader = sourceBody.getReader();
  let receivedBytes = 0;
  let pendingOversizeErr: ResponseTooLargeError | null = null;
  const boundedStream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (pendingOversizeErr !== null) {
        const err = pendingOversizeErr;
        pendingOversizeErr = null;
        controller.error(err);
        return;
      }
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        chunk = await reader.read();
      } catch (err) {
        controller.error(err);
        return;
      }
      if (chunk.done) {
        controller.close();
        return;
      }
      const prevReceived = receivedBytes;
      receivedBytes += chunk.value.byteLength;
      if (receivedBytes > maxBytes) {
        const remaining = maxBytes - prevReceived;
        const oversizeErr = new ResponseTooLargeError(maxBytes, receivedBytes);
        onTooLarge?.();
        await cancelReaderBounded(reader, oversizeErr, signal);
        // R22-01 (A1 #1 & A2 #2): Deliver the exact remaining in-bounds prefix first so
        // downstream wire SSE validation is invariant to chunk boundaries, then error.
        if (remaining > 0) {
          pendingOversizeErr = oversizeErr;
          controller.enqueue(chunk.value.subarray(0, remaining));
          return;
        }
        controller.error(oversizeErr);
        return;
      }
      controller.enqueue(chunk.value);
    },
    async cancel(reason) {
      pendingOversizeErr = null;
      await cancelReaderBounded(reader, reason, signal);
    },
  });
  return new Response(boundedStream, {
    status: resp.status,
    statusText: resp.statusText,
    headers: resp.headers,
  });
}

const EMPTY_UINT8 = new Uint8Array(0);

function concatUint8(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

/**
 * R22-02 (A1 #2): Locates the exact byte offset where the first invalid RFC 3629 UTF-8 sequence
 * starts, so strict `TextDecoder("utf-8", { fatal: true })` failures can still validate any
 * preceding complete valid UTF-8 SSE frames in the same TCP chunk before aborting.
 */
function findFirstInvalidUtf8Offset(bytes: Uint8Array): number {
  let i = 0;
  const len = bytes.byteLength;
  while (i < len) {
    const b0 = bytes[i]!;
    if (b0 <= 0x7f) {
      i += 1;
      continue;
    }
    if (b0 >= 0xc2 && b0 <= 0xdf) {
      if (i + 1 >= len) return i;
      const b1 = bytes[i + 1]!;
      if ((b1 & 0xc0) !== 0x80) return i;
      i += 2;
      continue;
    }
    if (b0 >= 0xe0 && b0 <= 0xef) {
      if (i + 2 >= len) return i;
      const b1 = bytes[i + 1]!;
      const b2 = bytes[i + 2]!;
      if (
        (b1 & 0xc0) !== 0x80 ||
        (b2 & 0xc0) !== 0x80 ||
        (b0 === 0xe0 && b1 < 0xa0) ||
        (b0 === 0xed && b1 > 0x9f)
      ) {
        return i;
      }
      i += 3;
      continue;
    }
    if (b0 >= 0xf0 && b0 <= 0xf4) {
      if (i + 3 >= len) return i;
      const b1 = bytes[i + 1]!;
      const b2 = bytes[i + 2]!;
      const b3 = bytes[i + 3]!;
      if (
        (b1 & 0xc0) !== 0x80 ||
        (b2 & 0xc0) !== 0x80 ||
        (b3 & 0xc0) !== 0x80 ||
        (b0 === 0xf0 && b1 < 0x90) ||
        (b0 === 0xf4 && b1 > 0x8f)
      ) {
        return i;
      }
      i += 4;
      continue;
    }
    return i;
  }
  return len;
}

/** O(1) extractor for any trailing 1..3-byte incomplete UTF-8 lead sequence after a valid chunk. */
function extractTrailingIncompleteUtf8(pending: Uint8Array, chunk: Uint8Array): Uint8Array {
  if (chunk.byteLength === 0) return pending;
  const lastByte = chunk[chunk.byteLength - 1]!;
  if (lastByte <= 0x7f) return EMPTY_UINT8;
  const tailSlice =
    chunk.byteLength >= 4
      ? chunk.subarray(chunk.byteLength - 4)
      : pending.byteLength > 0
        ? concatUint8(pending, chunk)
        : chunk;
  const n = tailSlice.byteLength;
  const minStart = Math.max(0, n - 3);
  for (let start = n - 1; start >= minStart; start -= 1) {
    const b = tailSlice[start]!;
    if ((b & 0xc0) === 0x80) continue; // continuation byte; keep scanning left for lead byte
    let expectedLen = 1;
    if (b >= 0xc2 && b <= 0xdf) expectedLen = 2;
    else if (b >= 0xe0 && b <= 0xef) expectedLen = 3;
    else if (b >= 0xf0 && b <= 0xf4) expectedLen = 4;
    if (n - start < expectedLen) {
      return tailSlice.slice(start);
    }
    return EMPTY_UINT8;
  }
  return EMPTY_UINT8;
}

const ANTHROPIC_SSE_MESSAGE_EVENTS = new Set([
  "message_start",
  "message_delta",
  "message_stop",
  "content_block_start",
  "content_block_delta",
  "content_block_stop",
]);

interface SseWireValidationCallbacks {
  onWireTapAttached?: () => void;
  onRawToolWireViolation(): void;
  onRawUsageWireViolation(): void;
  onValidWireEvent?: (parsedEvent: Record<string, unknown>) => void;
  onStreamLimitAbort(): void;
  isAborted?: () => boolean;
}

/**
 * R20-03 / R21-02 / R22-02 / R22-03: Pull-driven pre-`pi-ai` SSE wire tap that strictly decodes
 * UTF-8 (`fatal: true`), validates raw SSE `data:` JSON BEFORE `@earendil-works/pi-ai` runs
 * `parseJsonWithRepair`, enforces exact SDK protocol event filtering (matching Anthropic's
 * `ANTHROPIC_MESSAGE_EVENTS` + `error` stop and OpenAI's `[DONE]` / `error` / `thread.*` rules and
 * SSE `event:` vs JSON `type` parity), scans ONLY newly decoded characters in strict O(N) time with
 * bounded caps, and cooperatively yields to the event loop so `kill` and `deadline_ms` fire promptly.
 */
function wrapSseValidationBody(
  resp: Response,
  kind: RealProviderKind,
  callbacks: SseWireValidationCallbacks,
): Response {
  const sourceBody = resp.body;
  if (sourceBody === null) return resp;
  callbacks.onWireTapAttached?.();
  const reader = sourceBody.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pendingUtf8Tail: Uint8Array = EMPTY_UINT8;
  let streamBytesBeforePending = 0;
  let lineParts: string[] = [];
  let currentLineChars = 0;
  let sawTrailingCr = false;
  let currentEvent = "";
  let dataLines: string[] = [];
  let currentEventChars = 0;
  let sseLineCount = 0;
  let sseEventCount = 0;
  let limitTripped = false;
  let protocolStopped = false;
  let bytesSinceYield = 0;
  let pullsSinceYield = 0;

  const dispatchSseBlock = (): boolean => {
    const evName = currentEvent;
    const rawData = dataLines.join("\n");
    currentEvent = "";
    dataLines = [];
    currentEventChars = 0;
    if (evName.length === 0 && rawData.length === 0) {
      return true;
    }
    sseEventCount += 1;
    if (sseEventCount > MAX_STREAM_SSE_EVENTS) {
      limitTripped = true;
      return false;
    }
    if (evName === "error") {
      // Both locked Anthropic (`anthropic-messages.js:437`) and OpenAI (`streaming.js:123`) SDKs
      // immediately terminate on `event: error`; stop observing any subsequent frames for usage.
      protocolStopped = true;
      callbacks.onRawToolWireViolation();
      callbacks.onRawUsageWireViolation();
      return true;
    }
    if (rawData.length === 0) {
      return true;
    }
    if (kind !== "anthropic" && rawData.trim() === "[DONE]") {
      // OpenAI SDK (`streaming.js:104`) breaks out of SSE iteration on `[DONE]`.
      protocolStopped = true;
      return true;
    }
    if (protocolStopped) {
      return true;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawData);
    } catch {
      const isAnthropicContentBlock =
        kind === "anthropic" &&
        (evName === "content_block_start" ||
          evName === "content_block_delta" ||
          evName === "content_block_stop" ||
          /"type"\s*:\s*"content_block_(?:start|delta|stop)"/.test(rawData));
      if (kind !== "anthropic") {
        // OpenAI SDK (`streaming.js:115`) throws SyntaxError immediately on malformed JSON.
        protocolStopped = true;
      }
      callbacks.onRawToolWireViolation();
      if (!isAnthropicContentBlock) {
        callbacks.onRawUsageWireViolation();
      }
      return true;
    }
    if (!isPlainJsonObject(parsed)) {
      callbacks.onRawToolWireViolation();
      callbacks.onRawUsageWireViolation();
      return true;
    }
    const parsedType = typeof parsed["type"] === "string" ? parsed["type"] : undefined;
    if (kind === "anthropic") {
      // Locked Anthropic SDK (`anthropic-messages.js:440`) ignores all events outside
      // `ANTHROPIC_MESSAGE_EVENTS`; never observe or seal usage from ignored frames.
      if (!ANTHROPIC_SSE_MESSAGE_EVENTS.has(evName)) {
        return true;
      }
      // Require exact parity between SSE `event:` header and JSON `data.type`.
      if (parsedType !== evName) {
        callbacks.onRawToolWireViolation();
        callbacks.onRawUsageWireViolation();
        return true;
      }
      callbacks.onValidWireEvent?.(parsed);
      if (parsedType === "content_block_start") {
        const cb = parsed["content_block"];
        if (isPlainJsonObject(cb) && cb["type"] === "tool_use") {
          if ("input" in cb && cb["input"] !== undefined && !isPlainJsonObject(cb["input"])) {
            callbacks.onRawToolWireViolation();
          }
        }
      }
      return true;
    }
    // OpenAI (`streaming.js:118-128` + `openai-responses-shared.js:714`):
    if (evName.startsWith("thread.")) {
      return true;
    }
    if (Boolean(parsed["error"]) || parsedType === "error") {
      protocolStopped = true;
      callbacks.onRawToolWireViolation();
      callbacks.onRawUsageWireViolation();
      return true;
    }
    if (evName.length > 0 && parsedType !== undefined && evName !== parsedType) {
      callbacks.onRawToolWireViolation();
      callbacks.onRawUsageWireViolation();
      return true;
    }
    if (evName.length > 0 && parsedType === undefined) {
      return true;
    }
    callbacks.onValidWireEvent?.(parsed);
    return true;
  };

  const processLine = (line: string): boolean => {
    sseLineCount += 1;
    if (sseLineCount > MAX_STREAM_SSE_LINES) {
      limitTripped = true;
      return false;
    }
    if (line.length === 0) {
      return dispatchSseBlock();
    }
    if (line.startsWith(":")) {
      return true;
    }
    const colonIdx = line.indexOf(":");
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    let value = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
    if (value.startsWith(" ")) {
      value = value.slice(1);
    }
    if (field === "event") {
      const nextEventChars = currentEventChars - currentEvent.length + value.length;
      if (nextEventChars > MAX_STREAM_SSE_EVENT_CHARS) {
        limitTripped = true;
        currentEvent = "";
        dataLines = [];
        currentEventChars = 0;
        return false;
      }
      currentEventChars = nextEventChars;
      currentEvent = value;
    } else if (field === "data") {
      const nextEventChars = currentEventChars + value.length + (dataLines.length > 0 ? 1 : 0);
      if (nextEventChars > MAX_STREAM_SSE_EVENT_CHARS) {
        limitTripped = true;
        currentEvent = "";
        dataLines = [];
        currentEventChars = 0;
        return false;
      }
      currentEventChars = nextEventChars;
      dataLines.push(value);
    }
    return true;
  };

  const appendLineSlice = (text: string, from: number, to: number): boolean => {
    const addLen = to - from;
    if (addLen <= 0) return true;
    currentLineChars += addLen;
    if (currentLineChars > MAX_STREAM_SSE_LINE_CHARS) {
      limitTripped = true;
      lineParts = [];
      currentLineChars = 0;
      return false;
    }
    lineParts.push(text.slice(from, to));
    return true;
  };

  const flushCurrentLine = (): boolean => {
    const line =
      lineParts.length === 0
        ? ""
        : lineParts.length === 1
          ? lineParts[0]!
          : lineParts.join("");
    lineParts = [];
    currentLineChars = 0;
    return processLine(line);
  };

  const consumeText = (text: string, final: boolean): boolean => {
    let i = 0;
    const len = text.length;
    // R24-02 (A1 #2 & A2 #2): Preserve pending trailing CR across empty decoded chunks (`len === 0`,
    // e.g. 0-byte transport chunks or buffered multi-byte UTF-8 lead bytes) until the next non-empty
    // character arrives or EOF (`final === true`) clears it.
    if (sawTrailingCr && len > 0) {
      sawTrailingCr = false;
      if (text.charCodeAt(0) === 10 /* \n */) {
        // Complete the CRLF pair whose CR already terminated the previous line.
        i = 1;
      }
    }
    let segStart = i;
    for (; i < len; i += 1) {
      const ch = text.charCodeAt(i);
      if (ch === 10 /* \n */ || ch === 13 /* \r */) {
        if (i > segStart && !appendLineSlice(text, segStart, i)) return false;
        if (!flushCurrentLine()) return false;
        if (ch === 13 /* \r */) {
          if (i + 1 < len) {
            if (text.charCodeAt(i + 1) === 10 /* \n */) {
              i += 1;
            }
          } else if (!final) {
            sawTrailingCr = true;
          }
        }
        segStart = i + 1;
      }
    }
    if (segStart < len && !appendLineSlice(text, segStart, len)) {
      return false;
    }
    if (final) {
      sawTrailingCr = false;
      // R23-01 (A2 #1): Per SSE framing rules, an event is ONLY complete when terminated by a
      // blank line (`\n\n`, `\r\n\r\n`, or `\r\r`). Discard any buffered incomplete line/event
      // lacking its terminating blank line at EOF (NEVER dispatch or seal usage from it) and
      // mark a raw wire violation so truncated trailing frames cannot smuggle tools or usage.
      if (currentLineChars > 0 || currentEvent.length > 0 || dataLines.length > 0) {
        lineParts = [];
        currentLineChars = 0;
        currentEvent = "";
        dataLines = [];
        currentEventChars = 0;
        callbacks.onRawToolWireViolation();
        callbacks.onRawUsageWireViolation();
      }
    }
    return true;
  };

  const abortIfCancelled = async (
    controller: ReadableStreamDefaultController<Uint8Array>,
  ): Promise<boolean> => {
    if (callbacks.isAborted?.() !== true) return false;
    const abortErr = makeProviderAbortError();
    try {
      await reader.cancel(abortErr);
    } catch {
      // Best-effort cancellation.
    }
    controller.error(abortErr);
    return true;
  };

  const tappedStream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (await abortIfCancelled(controller)) return;
      if (
        bytesSinceYield >= SSE_COOPERATIVE_YIELD_BYTES ||
        pullsSinceYield >= SSE_COOPERATIVE_YIELD_PULLS
      ) {
        bytesSinceYield = 0;
        pullsSinceYield = 0;
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
        if (await abortIfCancelled(controller)) return;
      }
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        chunk = await reader.read();
      } catch (err) {
        controller.error(err);
        return;
      }
      if (await abortIfCancelled(controller)) return;
      if (chunk.done) {
        let tail: string;
        try {
          tail = decoder.decode(EMPTY_UINT8, { stream: false });
        } catch (utf8Err) {
          pendingUtf8Tail = EMPTY_UINT8;
          callbacks.onRawToolWireViolation();
          callbacks.onRawUsageWireViolation();
          controller.error(utf8Err);
          return;
        }
        pendingUtf8Tail = EMPTY_UINT8;
        if (!consumeText(tail, true) || limitTripped) {
          const limitErr = new ResponseTooLargeError(MAX_STREAM_SSE_EVENTS, sseEventCount || sseLineCount);
          callbacks.onStreamLimitAbort();
          controller.error(limitErr);
          return;
        }
        controller.close();
        return;
      }
      pullsSinceYield += 1;
      bytesSinceYield += chunk.value.byteLength;
      const prevPendingLen = pendingUtf8Tail.byteLength;
      const combinedStartByteOffset = streamBytesBeforePending;
      let decoded: string;
      try {
        decoded = decoder.decode(chunk.value, { stream: true });
        pendingUtf8Tail = extractTrailingIncompleteUtf8(pendingUtf8Tail, chunk.value);
        streamBytesBeforePending +=
          chunk.value.byteLength + prevPendingLen - pendingUtf8Tail.byteLength;
      } catch (utf8Err) {
        const combined =
          pendingUtf8Tail.byteLength > 0
            ? concatUint8(pendingUtf8Tail, chunk.value)
            : chunk.value;
        const badOffset = findFirstInvalidUtf8Offset(combined);
        if (badOffset > 0) {
          try {
            // R23-01 (A1 #1): Preserve continuous stream BOM semantics (`ignoreBOM: true` for any
            // non-zero stream offset; strip leading UTF-8 BOM only at byte offset 0).
            const validPrefix = new TextDecoder("utf-8", {
              fatal: true,
              ignoreBOM: combinedStartByteOffset > 0,
            }).decode(combined.subarray(0, badOffset));
            consumeText(validPrefix, false);
          } catch {
            // Best-effort valid prefix scan before rejecting invalid UTF-8 bytes.
          }
        }
        pendingUtf8Tail = EMPTY_UINT8;
        callbacks.onRawToolWireViolation();
        callbacks.onRawUsageWireViolation();
        try {
          await reader.cancel(utf8Err);
        } catch {
          // Best-effort cancellation.
        }
        controller.error(utf8Err);
        return;
      }
      if (!consumeText(decoded, false) || limitTripped) {
        const limitErr = new ResponseTooLargeError(MAX_STREAM_SSE_EVENTS, sseEventCount || sseLineCount);
        callbacks.onStreamLimitAbort();
        try {
          await reader.cancel(limitErr);
        } catch {
          // Best-effort cancellation.
        }
        controller.error(limitErr);
        return;
      }
      controller.enqueue(chunk.value);
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } catch {
        // Best-effort cancellation.
      }
    },
  });
  return new Response(tappedStream, {
    status: resp.status,
    statusText: resp.statusText,
    headers: resp.headers,
  });
}

export function wrapGuardedFetch(
  baseFetch: typeof globalThis.fetch,
  hooks: {
    kind: RealProviderKind;
    expectedApiKey: string;
    closeConnection?: boolean;
    ownedTransport?: OwnedHttpTransport;
    isDisposed?: () => boolean;
    preCheckBeforeConnect?: () => void;
    beforeWrite?: (ctx: PreWritePayloadContext) => void | Promise<void>;
    authorizeBeforeWrite?: () => void;
    finalCommitCheck?: () => void;
    onAbortBeforeFlush?: () => void;
    latestSendHostDeadlineMs?: number;
    getLatestSendHostDeadlineMs?: () => number | undefined;
    onTransportPhase?: (state: { flushed: boolean; inLocalPreWriteGate: boolean }) => void;
    maxResponseBytes?: number;
    onResponseTooLarge?: () => void;
    onResponseReturned?: (resp: Response) => void;
    sseWireValidation?: SseWireValidationCallbacks;
    onPreSendDeadlineExpired?: () => void;
    onCallTimeoutPreSend?: () => void;
    onCircuitOpen?: () => void;
    onClockError?: () => void;
    onCredentialMissing?: () => void;
    onSecretGuardFailed?: () => void;
    expectedCountPayloadHash?: string;
    expectedMaxTokens?: number;
    onPayloadMismatch?: () => void;
    onRedirect?: (status: number) => void;
    onFetchError?: (err: unknown) => void;
  },
): typeof globalThis.fetch {
  return async (input, init) => {
    if (hooks.isDisposed?.() || init?.signal?.aborted) {
      throw makeProviderAbortError();
    }
    if (hooks.expectedCountPayloadHash !== undefined || hooks.expectedMaxTokens !== undefined) {
      let parsedBody: unknown;
      try {
        const rawText =
          typeof init?.body === "string"
            ? init.body
            : init?.body instanceof Uint8Array
              ? new TextDecoder("utf-8").decode(init.body)
              : null;
        if (rawText === null) {
          hooks.onPayloadMismatch?.();
          throw new PayloadMismatchError();
        }
        parsedBody = JSON.parse(rawText) as unknown;
      } catch (err) {
        if (err instanceof PayloadMismatchError) throw err;
        hooks.onPayloadMismatch?.();
        throw new PayloadMismatchError();
      }
      if (hooks.expectedCountPayloadHash !== undefined) {
        const projected = projectWireBodyForCount(hooks.kind, parsedBody);
        const actualHash = payloadSha256(projected);
        if (actualHash !== hooks.expectedCountPayloadHash) {
          hooks.onPayloadMismatch?.();
          throw new PayloadMismatchError();
        }
      }
      if (hooks.expectedMaxTokens !== undefined) {
        // R4-04 (A1-#4): Enforce output token cap and temperature === 0 on the final outbound wire JSON
        // regardless of API key prefix (e.g. non-'sk-' credentials on production OpenAI endpoint).
        if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
          hooks.onPayloadMismatch?.();
          throw new PayloadMismatchError();
        }
        const rec = parsedBody as Record<string, unknown>;
        const limitField = hooks.kind === "openai" ? "max_output_tokens" : "max_tokens";
        if (rec[limitField] !== hooks.expectedMaxTokens || rec["temperature"] !== 0) {
          hooks.onPayloadMismatch?.();
          throw new PayloadMismatchError();
        }
      }
    }

    const headers = sanitizeOutboundHeaders(
      hooks.kind,
      hooks.expectedApiKey,
      init?.headers,
      hooks.closeConnection === true,
    );
    const requestInit: RequestInit = { ...init, headers, redirect: "manual" };

    // R25-02 (A1 Imp #1 / A2 Imp #1): Guarantee per-invocation idempotent single-fire notification
    // across owned transport pre-body/mid-stream checks, enforceBoundedResponseBody, and catch blocks.
    let responseTooLargeNotified = false;
    const notifyResponseTooLarge =
      hooks.onResponseTooLarge !== undefined
        ? (): void => {
            if (responseTooLargeNotified) return;
            responseTooLargeNotified = true;
            hooks.onResponseTooLarge?.();
          }
        : undefined;

    const gateHooks: PreWriteGateHooks = {};
    if (hooks.preCheckBeforeConnect !== undefined) {
      gateHooks.preCheck = hooks.preCheckBeforeConnect;
    }
    if (hooks.beforeWrite !== undefined) {
      gateHooks.beforeWrite = hooks.beforeWrite;
    }
    if (hooks.authorizeBeforeWrite !== undefined) {
      gateHooks.authorizeBeforeWrite = hooks.authorizeBeforeWrite;
    }
    if (hooks.finalCommitCheck !== undefined) {
      gateHooks.finalCommitCheck = hooks.finalCommitCheck;
    }
    if (hooks.onAbortBeforeFlush !== undefined) {
      gateHooks.onAbortBeforeFlush = hooks.onAbortBeforeFlush;
    }
    if (
      typeof hooks.latestSendHostDeadlineMs === "number" &&
      Number.isFinite(hooks.latestSendHostDeadlineMs)
    ) {
      gateHooks.latestSendHostDeadlineMs = hooks.latestSendHostDeadlineMs;
    }
    if (typeof hooks.getLatestSendHostDeadlineMs === "function") {
      gateHooks.getLatestSendHostDeadlineMs = hooks.getLatestSendHostDeadlineMs;
    }
    if (hooks.onTransportPhase !== undefined) {
      gateHooks.onTransportPhase = hooks.onTransportPhase;
    }
    if (hooks.maxResponseBytes !== undefined) {
      gateHooks.maxResponseBytes = hooks.maxResponseBytes;
    }
    if (notifyResponseTooLarge !== undefined) {
      gateHooks.onResponseTooLarge = notifyResponseTooLarge;
    }

    const usedOwnedTransport = Boolean(hooks.ownedTransport && baseFetch === hooks.ownedTransport.fetch);
    let resp: Response;
    try {
      if (usedOwnedTransport && hooks.ownedTransport) {
        resp = await hooks.ownedTransport.fetchWithPreWriteGate(input, requestInit, gateHooks);
      } else {
        hooks.onTransportPhase?.({ flushed: false, inLocalPreWriteGate: true });
        hooks.preCheckBeforeConnect?.();
        if (hooks.beforeWrite !== undefined) {
          const customHeaders: Record<string, string> = {};
          headers.forEach((v, k) => {
            customHeaders[k] = v;
          });
          const rawUrl =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.toString()
                : input.url;
          const bodyText =
            typeof requestInit.body === "string"
              ? requestInit.body
              : requestInit.body instanceof Uint8Array
                ? new TextDecoder("utf-8").decode(requestInit.body)
                : undefined;
          await hooks.beforeWrite({
            method: (requestInit.method ?? "POST").toUpperCase(),
            url: rawUrl,
            headers: customHeaders,
            bodyText,
          });
        }
        let customRolledBack = false;
        const rollbackCustomBeforeSend = (): void => {
          if (customRolledBack) return;
          customRolledBack = true;
          hooks.onAbortBeforeFlush?.();
        };
        try {
          hooks.authorizeBeforeWrite?.();
          if (hooks.isDisposed?.() || init?.signal?.aborted) {
            throw makeProviderAbortError();
          }
          hooks.finalCommitCheck?.();
          if (hooks.isDisposed?.() || init?.signal?.aborted) {
            throw makeProviderAbortError();
          }
        } catch (preFlushErr) {
          rollbackCustomBeforeSend();
          throw preFlushErr;
        }
        hooks.onTransportPhase?.({ flushed: true, inLocalPreWriteGate: false });
        resp = await baseFetch(input, requestInit);
      }
    } catch (err) {
      if (err instanceof ClockReadError) {
        hooks.onClockError?.();
      } else if (err instanceof CircuitOpenError) {
        hooks.onCircuitOpen?.();
      } else if (err instanceof PreSendDeadlineError) {
        hooks.onPreSendDeadlineExpired?.();
      } else if (err instanceof CallTimeoutPreSendError) {
        hooks.onCallTimeoutPreSend?.();
      } else if (err instanceof CredentialMissingError) {
        hooks.onCredentialMissing?.();
      } else if (err instanceof SecretGuardError) {
        hooks.onSecretGuardFailed?.();
      } else if (err instanceof ResponseTooLargeError) {
        notifyResponseTooLarge?.();
      }
      hooks.onFetchError?.(err);
      throw err;
    }

    if (resp.status >= 300 && resp.status < 400) {
      await cancelResponseBody(resp, requestInit.signal);
      hooks.onRedirect?.(resp.status);
      throw new RedirectBlockedError(resp.status);
    }
    // R9-02 (A1 #2): Drain and strip raw upstream 4xx/5xx error response bodies BEFORE returning
    // to @earendil-works/pi-ai or underlying SDKs, so echoed credentials in 401/403/500 plaintext
    // responses never enter SDK error objects or debug logs. Preserve status and retry-after only.
    if (resp.status >= 400) {
      const status = resp.status;
      const retryAfter = resp.headers.get("retry-after");
      await cancelResponseBody(resp, requestInit.signal);
      const safeHeaders = new Headers({ "content-type": "application/json" });
      if (retryAfter !== null) {
        safeHeaders.set("retry-after", retryAfter);
      }
      return new Response(JSON.stringify({ error: { message: `http_${status}` } }), {
        status,
        headers: safeHeaders,
      });
    }
    let finalResp: Response;
    if (!usedOwnedTransport && hooks.maxResponseBytes !== undefined) {
      try {
        finalResp = await enforceBoundedResponseBody(
          resp,
          hooks.maxResponseBytes,
          notifyResponseTooLarge,
          requestInit.signal,
        );
      } catch (err) {
        if (err instanceof ResponseTooLargeError) {
          notifyResponseTooLarge?.();
        }
        hooks.onFetchError?.(err);
        throw err;
      }
    } else {
      finalResp = resp;
    }
    if (hooks.sseWireValidation !== undefined) {
      finalResp = wrapSseValidationBody(finalResp, hooks.kind, hooks.sseWireValidation);
    }
    hooks.onResponseReturned?.(finalResp);
    return finalResp;
  };
}

const NOOP_SDK_CONSOLE: Console = Object.assign(Object.create(console) as Console, {
  debug(): void {},
  info(): void {},
  log(): void {},
  warn(): void {},
  error(): void {},
});

/**
 * R9-02 (A1 #2): Synchronously silences OpenAI and Anthropic SDK native logging during
 * client construction inside direct `streamSimple` entrypoints (which instantiate `new OpenAI`
 * and `new PiAnthropic` before their first `await`), binding a no-op logger (`this.logger`)
 * without touching `process.env` (respecting C1 `no-restricted-properties`) so SDK clients
 * permanently capture silent logging even when `OPENAI_LOG=debug` / `ANTHROPIC_LOG=debug` are set.
 */
function invokeSilentPiStream<T>(fn: () => T): T {
  const prevConsoleDescriptor = Object.getOwnPropertyDescriptor(globalThis, "console");
  const prevConsole = globalThis.console;

  try {
    Object.defineProperty(globalThis, "console", {
      value: NOOP_SDK_CONSOLE,
      configurable: true,
      writable: true,
      enumerable: prevConsoleDescriptor?.enumerable ?? false,
    });
    return fn();
  } finally {
    if (prevConsoleDescriptor) {
      Object.defineProperty(globalThis, "console", prevConsoleDescriptor);
    } else {
      globalThis.console = prevConsole;
    }
  }
}

function makeRealProvider(
  kind: RealProviderKind,
  config: RealProviderConfig,
): DisposableLLMProvider {
  // R6-05 (A2-C4): Snapshot ALL config fields immutably at construction time so post-create
  // mutation of caller config (especially `cfg.fetch` under NODE_ENV=production) has zero effect.
  const testProfileAtCreate = isTestProfile();
  const requestedModel = typeof config.model === "string" ? config.model.trim() : "";
  const modelId =
    kind === "deepseek" && requestedModel.length === 0 ? DEEPSEEK_DEFAULT_MODEL : config.model;
  if (kind === "deepseek" && !DEEPSEEK_MODEL_IDS.has(modelId)) {
    throw createConfigError("/model");
  }
  const boundSecrets = config.secrets;
  const configuredBaseUrl = config.base_url;
  const configuredFetch = config.fetch;
  const maxOutputTokens = config.max_output_tokens ?? 2048;
  const marginPct = config.margin_pct ?? 10;
  const marginAbs = config.margin_abs ?? 512;
  const guardTokens = config.guard_tokens ?? 2048;
  const countTimeoutMs = config.count_timeout_ms ?? 5000;
  const attemptTimeoutMs = config.attempt_timeout_ms ?? 60000;
  const rawPricing = config.pricing;

  let modelCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let configuredRates: ConfiguredPricingRates | null = null;
  if (rawPricing !== undefined) {
    if (
      !isPlainJsonObject(rawPricing) ||
      typeof rawPricing["input"] !== "number" ||
      !Number.isFinite(rawPricing["input"]) ||
      rawPricing["input"] < 0 ||
      typeof rawPricing["output"] !== "number" ||
      !Number.isFinite(rawPricing["output"]) ||
      rawPricing["output"] < 0 ||
      (rawPricing["cache_read"] !== undefined &&
        (typeof rawPricing["cache_read"] !== "number" ||
          !Number.isFinite(rawPricing["cache_read"]) ||
          rawPricing["cache_read"] < 0)) ||
      (rawPricing["cache_write"] !== undefined &&
        (typeof rawPricing["cache_write"] !== "number" ||
          !Number.isFinite(rawPricing["cache_write"]) ||
          rawPricing["cache_write"] < 0))
    ) {
      throw createConfigError("/pricing");
    }
    const snapInput = rawPricing["input"];
    const snapOutput = rawPricing["output"];
    const snapCacheRead =
      typeof rawPricing["cache_read"] === "number" ? rawPricing["cache_read"] : undefined;
    const snapCacheWrite =
      typeof rawPricing["cache_write"] === "number" ? rawPricing["cache_write"] : undefined;
    const isAllZeroPlaceholder =
      snapInput === 0 &&
      snapOutput === 0 &&
      (snapCacheRead === undefined || snapCacheRead === 0) &&
      (snapCacheWrite === undefined || snapCacheWrite === 0);
    if (!isAllZeroPlaceholder) {
      configuredRates = {
        input: snapInput,
        output: snapOutput,
        ...(snapCacheRead !== undefined ? { cacheRead: snapCacheRead } : {}),
        ...(snapCacheWrite !== undefined ? { cacheWrite: snapCacheWrite } : {}),
      };
      modelCost = {
        input: snapInput,
        output: snapOutput,
        cacheRead: snapCacheRead ?? 0,
        cacheWrite: snapCacheWrite ?? 0,
      };
    }
  }

  if (configuredBaseUrl !== undefined) {
    if (!testProfileAtCreate || configuredBaseUrl.length === 0) {
      throw createConfigError("/base_url");
    }
    try {
      const parsed = new URL(configuredBaseUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw createConfigError("/base_url");
      }
    } catch {
      throw createConfigError("/base_url");
    }
  }
  if (configuredFetch !== undefined && !testProfileAtCreate) {
    throw createConfigError("/fetch");
  }
  const capturedCustomFetch =
    testProfileAtCreate && typeof configuredFetch === "function" ? configuredFetch : undefined;

  const ownedTransport = createOwnedHttpTransport();
  const attachedRuntimeTransports = new Set<OwnedHttpTransport>();
  // R5-08d / R6-05 / R6-06: Always use captured test-only fetch (when explicitly provided in test
  // profile at create time), otherwise use the calling runtime's owned HTTP/TLS transport (so
  // `runtime.dispose()` alone closes all of that runtime's sockets without affecting siblings),
  // falling back to this provider's own closable transport for direct provider calls.
  const resolveTransport = (
    opts: LLMCallOptions,
  ): { baseFetch: typeof globalThis.fetch; activeTransport?: OwnedHttpTransport } => {
    if (capturedCustomFetch !== undefined) {
      return { baseFetch: capturedCustomFetch };
    }
    const candidate = (opts as unknown as Record<symbol, unknown>)[
      RUNTIME_HTTP_TRANSPORT
    ] as OwnedHttpTransport | undefined;
    if (
      candidate !== undefined &&
      typeof candidate.fetch === "function" &&
      typeof candidate.fetchWithPreWriteGate === "function" &&
      typeof candidate.dispose === "function" &&
      typeof candidate.isDisposed === "function" &&
      typeof candidate.onDispose === "function"
    ) {
      if (!candidate.isDisposed() && !attachedRuntimeTransports.has(candidate)) {
        attachedRuntimeTransports.add(candidate);
        candidate.onDispose(() => {
          attachedRuntimeTransports.delete(candidate);
        });
      }
      return { baseFetch: candidate.fetch, activeTransport: candidate };
    }
    return { baseFetch: ownedTransport.fetch, activeTransport: ownedTransport };
  };

  if (kind === "deepseek" && rawPricing === undefined) {
    const templateCost = deepSeekTemplate(modelId).cost;
    configuredRates = {
      input: templateCost.input,
      output: templateCost.output,
      cacheRead: templateCost.cacheRead,
      cacheWrite: templateCost.cacheWrite,
    };
    modelCost = {
      input: templateCost.input,
      output: templateCost.output,
      cacheRead: templateCost.cacheRead,
      cacheWrite: templateCost.cacheWrite,
    };
  }

  const defaultBase =
    kind === "anthropic"
      ? "https://api.anthropic.com"
      : kind === "deepseek"
        ? DEEPSEEK_BASE_URL
        : "https://api.openai.com/v1";
  const baseUrl = normalizeBaseUrl(configuredBaseUrl ?? defaultBase);
  const activeControllers = new Set<AbortController>();
  const disposeController = new AbortController();
  let disposed = false;

  const antModel: Model<"anthropic-messages"> = {
    id: modelId,
    name: modelId,
    api: "anthropic-messages",
    provider: "anthropic",
    baseUrl,
    reasoning: false,
    input: ["text"],
    cost: { ...modelCost },
    contextWindow: 200000,
    maxTokens: maxOutputTokens,
    compat: {
      supportsTemperature: true,
      supportsMessageThreads: false,
      supportsEagerToolInputStreaming: false,
    },
  };

  const oaiModel: Model<"openai-responses"> = {
    id: modelId,
    name: modelId,
    api: "openai-responses",
    provider: "openai",
    baseUrl,
    reasoning: false,
    input: ["text"],
    cost: { ...modelCost },
    contextWindow: 128000,
    maxTokens: maxOutputTokens,
  };

  const dsTemplate = kind === "deepseek" ? deepSeekTemplate(modelId) : undefined;
  const dsModel: Model<"openai-completions"> = {
    ...(dsTemplate ?? DEEPSEEK_MODELS["deepseek-flash"]),
    id: modelId,
    name: dsTemplate?.name ?? modelId,
    api: "openai-completions",
    provider: "deepseek",
    baseUrl,
    reasoning: modelId === "deepseek-chat" ? false : (dsTemplate?.reasoning ?? true),
    input: dsTemplate?.input ?? ["text"],
    cost: { ...modelCost },
    contextWindow: dsTemplate?.contextWindow ?? 1_000_000,
    maxTokens: maxOutputTokens,
  };

  const activeModel = kind === "anthropic" ? antModel : kind === "deepseek" ? dsModel : oaiModel;

  const streamWithProvider = (ctx: TranscriptContext, options: SimpleStreamOptions) =>
    invokeSilentPiStream(() =>
      kind === "anthropic"
        ? streamSimpleAnthropic(antModel, ctx, options)
        : kind === "deepseek"
          ? streamSimpleOpenAICompletions(dsModel, ctx, options)
          : streamSimpleOpenAIResponses(oaiModel, ctx, options),
    );

  const capturePiWireBody = async (
    payload: Omit<LLMRequestPayload, "max_tokens">,
    apiKey: string,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> => {
    const ctx = toTranscriptContext(payload, activeModel);
    let captured: unknown = null;
    const neverFetch: typeof globalThis.fetch = async () => {
      throw new Error("unexpected_fetch_during_payload_capture");
    };
    const dryStream = streamWithProvider(ctx, {
      apiKey,
      env: {},
      fetch: neverFetch,
      temperature: 0,
      maxTokens: maxOutputTokens,
      maxRetries: 0,
      cacheRetention: "none",
      toolChoice: payload.tool_choice,
      signal,
      onPayload: (wireParams) => {
        captured = JSON.parse(JSON.stringify(wireParams ?? {})) as Record<string, unknown>;
        throw new WirePayloadCapturedError();
      },
    });
    await dryStream.result();
    if (captured === null || typeof captured !== "object" || Array.isArray(captured)) {
      throw new Error("failed_to_capture_wire_payload");
    }
    return captured as Record<string, unknown>;
  };

  const secretName =
    kind === "anthropic" ? "ANTHROPIC_API_KEY" : kind === "deepseek" ? "DEEPSEEK_API_KEY" : "OPENAI_API_KEY";
  const providerMeta: LLMProviderMeta = {
    providerId: kind,
    hostKey: hostFromUrl(baseUrl),
    model: modelId,
    maxOutputTokens,
    marginPct,
    marginAbs,
    guardTokens,
    countTimeoutMs,
    attemptTimeoutMs,
    requiresApiKey: true,
    secretName,
  };

  const normalizeOpts = (
    optsOrSignal: LLMCallOptions | AbortSignal,
    defaultTimeoutMs: number,
  ): LLMCallOptions => {
    if (optsOrSignal instanceof AbortSignal) {
      return { signal: optsOrSignal, timeoutMs: defaultTimeoutMs };
    }
    return optsOrSignal;
  };

  const provider: LLMProvider = {
    providerId: providerMeta.providerId,
    hostKey: providerMeta.hostKey,
    model: providerMeta.model,
    maxOutputTokens: providerMeta.maxOutputTokens,
    marginPct: providerMeta.marginPct,
    marginAbs: providerMeta.marginAbs,
    guardTokens: providerMeta.guardTokens,
    countTimeoutMs: providerMeta.countTimeoutMs,
    attemptTimeoutMs: providerMeta.attemptTimeoutMs,
    requiresApiKey: true,
    secretName,
    supportsDeferredSendGate: true,

    async countInputTokens(
      payload,
      optsOrSignal,
    ): Promise<LLMCountResult | LLMCountError> {
      const opts = normalizeOpts(optsOrSignal, providerMeta.countTimeoutMs);
      opts.onMeta?.(providerMeta);
      const countGate = opts.useDeferredSendGate?.();
      if (disposed || opts.signal.aborted) {
        return { ok: false, error_kind: "aborted" };
      }

      let callDeadlineAtMs: number | undefined;
      if (opts.clock) {
        let startNow: number;
        try {
          startNow = opts.clock.now();
        } catch {
          return { ok: false, error_kind: "clock_error" };
        }
        if (typeof startNow !== "number" || !Number.isFinite(startNow)) {
          return { ok: false, error_kind: "clock_error" };
        }
        callDeadlineAtMs = startNow + Math.max(1, opts.timeoutMs);
      }

      const linked = linkTimeoutSignal(
        opts.signal,
        disposeController.signal,
        opts.timeoutMs,
        activeControllers,
      );
      let resp: Response | null = null;
      let bodyConsumed = false;
      let preSendDeadlineDetected = false;
      let callTimeoutPreSendDetected = false;
      let responseTooLargeDetected = false;
      let circuitOpenDetected = false;
      let clockErrorDetected = false;
      let credentialMissingDetected = false;
      let secretGuardFailedDetected = false;
      const enforceCountGateAuth = (auth: PreWriteAuthorization): void => {
        if (auth.ok) return;
        if (auth.reason === "credential_missing") {
          credentialMissingDetected = true;
          throw new CredentialMissingError();
        }
        if (auth.reason === "secret_guard_failed") {
          secretGuardFailedDetected = true;
          throw new SecretGuardError();
        }
        if (auth.reason === "clock_error") {
          clockErrorDetected = true;
          throw new ClockReadError();
        }
        if (auth.reason === "circuit_open") {
          circuitOpenDetected = true;
          throw new CircuitOpenError();
        }
        if (auth.reason === "pre_send_deadline") {
          preSendDeadlineDetected = true;
          throw new PreSendDeadlineError();
        }
        throw makeProviderAbortError();
      };
      const runCountDeadlineCheck = (): number | null => {
        try {
          return checkCallDeadlineFailClosed(opts, callDeadlineAtMs);
        } catch (err) {
          if (err instanceof ClockReadError) clockErrorDetected = true;
          else if (err instanceof PreSendDeadlineError) preSendDeadlineDetected = true;
          else if (err instanceof CallTimeoutPreSendError) callTimeoutPreSendDetected = true;
          throw err;
        }
      };
      const runCountPreCheck = (): void => {
        runCountDeadlineCheck();
        if (countGate) {
          enforceCountGateAuth(countGate.preCheck());
        }
      };
      const runCountAuthorizeWrite = (): void => {
        runCountDeadlineCheck();
        if (countGate) {
          enforceCountGateAuth(countGate.authorizeWrite());
        }
      };
      try {
        runCountPreCheck();
        let apiKey = opts.apiKey;
        const secretSource = opts.secrets ?? boundSecrets;
        if (!apiKey && secretSource) {
          let secPromise: Promise<string | undefined>;
          try {
            secPromise = Promise.resolve(secretSource.get(secretName));
          } catch (err) {
            secPromise = Promise.reject(err);
          }
          const racedSec = await raceWithSignal(secPromise, linked.controller.signal);
          if (racedSec.aborted || disposed || opts.signal.aborted) {
            return {
              ok: false,
              error_kind: linked.timedOut() && !disposed && !opts.signal.aborted ? "unknown_outcome" : "aborted",
            };
          }
          if (!racedSec.ok) {
            return { ok: false, error_kind: "unknown_outcome" };
          }
          apiKey = racedSec.value;
        }
        if (disposed || opts.signal.aborted) {
          return { ok: false, error_kind: "aborted" };
        }
        runCountPreCheck();
        if (linked.timedOut()) {
          return { ok: false, error_kind: "unknown_outcome", timed_out: true };
        }
        if (!apiKey) {
          return { ok: false, error_kind: (opts.secrets ?? boundSecrets) ? "credential_missing" : "http_auth" };
        }

        const endpoint =
          kind === "anthropic"
            ? `${baseUrl}/v1/messages/count_tokens`
            : `${baseUrl}/responses/input_tokens`;
        const headers: Record<string, string> =
          kind === "anthropic"
            ? {
                "content-type": "application/json",
                "x-api-key": apiKey,
                "anthropic-version": "2023-06-01",
              }
            : {
                "content-type": "application/json",
                authorization: `Bearer ${apiKey}`,
              };

        // Build count body from the EXACT pi-ai wire payload and project off completion-only fields.
        const wireBody = await capturePiWireBody(payload, apiKey, linked.controller.signal);
        if (disposed || opts.signal.aborted) {
          return { ok: false, error_kind: "aborted" };
        }
        runCountPreCheck();
        if (linked.timedOut()) {
          return { ok: false, error_kind: "unknown_outcome", timed_out: true };
        }
        const countBody = projectWireBodyForCount(kind, wireBody);
        const countedPayloadHash = payloadSha256(countBody);

        if (kind === "deepseek") {
          // No HTTP count_tokens endpoint. Conservative pre-flight: one token per UTF-8
          // byte of the same canonical JCS document whose sha256 is counted_payload_hash.
          runCountPreCheck();
          if (linked.timedOut()) {
            return { ok: false, error_kind: "unknown_outcome", timed_out: true };
          }
          const canonical = jcs(countBody);
          const inputTokens = utf8ByteLength(canonical);
          if (!isValidTokenCount(inputTokens)) {
            return { ok: false, error_kind: "unknown_outcome" };
          }
          return {
            ok: true,
            input_tokens: inputTokens,
            counted_payload_hash: countedPayloadHash,
          };
        }

        const transport = resolveTransport(opts);
        const runCountBeforeWrite = countGate?.verifyBeforeWrite
          ? async (wireCtx: PreWritePayloadContext): Promise<void> => {
              if (
                disposed ||
                transport.activeTransport?.isDisposed() === true ||
                linked.controller.signal.aborted ||
                opts.signal.aborted
              ) {
                throw makeProviderAbortError();
              }
              let verPromise: Promise<
                Awaited<ReturnType<NonNullable<typeof countGate.verifyBeforeWrite>>>
              >;
              try {
                verPromise = Promise.resolve(countGate.verifyBeforeWrite!(wireCtx));
              } catch (err) {
                verPromise = Promise.reject(err);
              }
              const racedVer = await raceWithSignal(verPromise, linked.controller.signal);
              if (
                racedVer.aborted ||
                disposed ||
                transport.activeTransport?.isDisposed() === true ||
                linked.controller.signal.aborted ||
                opts.signal.aborted
              ) {
                throw makeProviderAbortError();
              }
              if (!racedVer.ok) {
                throw racedVer.error;
              }
              const ver = racedVer.value;
              if (!ver.ok) {
                if (ver.reason === "credential_missing") {
                  credentialMissingDetected = true;
                  throw new CredentialMissingError();
                }
                if (ver.reason === "secret_guard_failed") {
                  secretGuardFailedDetected = true;
                  throw new SecretGuardError();
                }
                if (ver.reason === "pre_send_deadline") {
                  preSendDeadlineDetected = true;
                  throw new PreSendDeadlineError();
                }
                throw makeProviderAbortError();
              }
            }
          : undefined;
        const runCountFinalCommitCheck = (): void => {
          // R35-02 (A1 #2 + A2 #3): bracketed commit boundary — t0 -> cred0 -> t1 (+mono) -> cred1 ->
          // trusted monotonic elapsed budget check, zero clock reads after cred1, so a slow/revoking
          // final credential confirmation rolls back via onAbortBeforeFlush and writes 0 bytes.
          runBracketedFinalCommit(
            runCountDeadlineCheck,
            countGate?.confirmCredentialAtCommit,
            enforceCountGateAuth,
            () =>
              disposed ||
              transport.activeTransport?.isDisposed() === true ||
              linked.controller.signal.aborted ||
              opts.signal.aborted,
            opts,
            callDeadlineAtMs,
            () => {
              preSendDeadlineDetected = true;
            },
            () => {
              callTimeoutPreSendDetected = true;
            },
          );
        };
        const countHooks: Parameters<typeof wrapGuardedFetch>[1] = {
          kind,
          expectedApiKey: apiKey,
          isDisposed: () => disposed || transport.activeTransport?.isDisposed() === true,
          preCheckBeforeConnect: runCountPreCheck,
          ...(runCountBeforeWrite !== undefined ? { beforeWrite: runCountBeforeWrite } : {}),
          authorizeBeforeWrite: runCountAuthorizeWrite,
          finalCommitCheck: runCountFinalCommitCheck,
          ...(countGate?.onAbortBeforeFlush !== undefined
            ? { onAbortBeforeFlush: countGate.onAbortBeforeFlush }
            : {}),
          ...(typeof opts.latestSendHostDeadlineMs === "number"
            ? { latestSendHostDeadlineMs: opts.latestSendHostDeadlineMs }
            : {}),
          ...(typeof opts.getLatestSendHostDeadlineMs === "function"
            ? { getLatestSendHostDeadlineMs: opts.getLatestSendHostDeadlineMs }
            : {}),
          maxResponseBytes: MAX_COUNT_RESPONSE_BYTES,
          onResponseTooLarge: () => {
            responseTooLargeDetected = true;
          },
          onClockError: () => {
            clockErrorDetected = true;
          },
          onCircuitOpen: () => {
            circuitOpenDetected = true;
          },
          onPreSendDeadlineExpired: () => {
            preSendDeadlineDetected = true;
          },
          onCallTimeoutPreSend: () => {
            callTimeoutPreSendDetected = true;
          },
          onCredentialMissing: () => {
            credentialMissingDetected = true;
          },
          onSecretGuardFailed: () => {
            secretGuardFailedDetected = true;
          },
        };
        if (transport.activeTransport !== undefined) {
          countHooks.ownedTransport = transport.activeTransport;
        }
        const safeFetch = wrapGuardedFetch(transport.baseFetch, countHooks);
        resp = await safeFetch(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify(countBody),
          signal: linked.controller.signal,
        });

        if (!resp.ok) {
          const status = resp.status;
          await cancelResponseBody(resp);
          bodyConsumed = true;
          return {
            ok: false,
            error_kind: classifyHttpStatus(status),
            http_status: status,
          };
        }
        bodyConsumed = true;
        const json = (await resp.json()) as { input_tokens?: unknown };
        if (!isValidTokenCount(json.input_tokens)) {
          return { ok: false, error_kind: "http_5xx", http_status: resp.status };
        }
        return {
          ok: true,
          input_tokens: json.input_tokens,
          counted_payload_hash: countedPayloadHash,
        };
      } catch (err) {
        if (!bodyConsumed) {
          await cancelResponseBody(resp);
          bodyConsumed = true;
        }
        if (credentialMissingDetected || err instanceof CredentialMissingError) {
          return { ok: false, error_kind: "credential_missing" };
        }
        if (secretGuardFailedDetected || err instanceof SecretGuardError) {
          return { ok: false, error_kind: "secret_guard_failed" };
        }
        if (clockErrorDetected || err instanceof ClockReadError) {
          return { ok: false, error_kind: "clock_error" };
        }
        if (circuitOpenDetected || err instanceof CircuitOpenError) {
          return { ok: false, error_kind: "circuit_open" };
        }
        if (preSendDeadlineDetected || err instanceof PreSendDeadlineError) {
          return { ok: false, error_kind: "pre_send_deadline" };
        }
        if (callTimeoutPreSendDetected || err instanceof CallTimeoutPreSendError) {
          return { ok: false, error_kind: "unknown_outcome", timed_out: true };
        }
        if (err instanceof RedirectBlockedError) {
          return { ok: false, error_kind: "http_other_4xx", http_status: err.httpStatus };
        }
        if (responseTooLargeDetected || err instanceof ResponseTooLargeError) {
          if (resp && resp.status >= 400) {
            return {
              ok: false,
              error_kind: classifyHttpStatus(resp.status),
              http_status: resp.status,
            };
          }
          return { ok: false, error_kind: "unknown_outcome" };
        }
        if (opts.signal.aborted || disposed) {
          return { ok: false, error_kind: "aborted" };
        }
        if (linked.timedOut()) {
          return { ok: false, error_kind: "unknown_outcome", timed_out: true };
        }
        return {
          ok: false,
          error_kind: isPreSendConnectionError(err) ? "pre_send_connection" : "unknown_outcome",
        };
      } finally {
        if (!bodyConsumed) {
          await cancelResponseBody(resp);
        }
        linked.cleanup();
      }
    },

    async stream(payload, optsOrSignal): Promise<LLMStreamResult> {
      const opts = normalizeOpts(optsOrSignal, providerMeta.attemptTimeoutMs);
      opts.onMeta?.(providerMeta);
      const sendGate = opts.useDeferredSendGate?.();
      if (disposed || opts.signal.aborted) {
        return { ok: false, error_kind: "aborted" };
      }

      let callDeadlineAtMs: number | undefined;
      if (opts.clock) {
        let startNow: number;
        try {
          startNow = opts.clock.now();
        } catch {
          return { ok: false, error_kind: "clock_error" };
        }
        if (typeof startNow !== "number" || !Number.isFinite(startNow)) {
          return { ok: false, error_kind: "clock_error" };
        }
        callDeadlineAtMs = startNow + Math.max(1, opts.timeoutMs);
      }

      let observedStatus: number | undefined;
      let retryAfterMs: number | undefined;
      let blockedRedirectStatus: number | undefined;
      let payloadMismatchDetected = false;
      let preSendDeadlineDetected = false;
      let callTimeoutPreSendDetected = false;
      let responseTooLargeDetected = false;
      let circuitOpenDetected = false;
      let clockErrorDetected = false;
      let credentialMissingDetected = false;
      let secretGuardFailedDetected = false;
      let lastFetchError: unknown = null;
      // R21-01 (Auditor 1 #2 / Auditor 2 #1): Track authoritative transport write state across
      // all timeout exits so real-timer local pre-write timeouts (`wireFlushed === false &&
      // inLocalPreWriteGate === true`) emit `wire_sent: false` (exempt from shared breaker),
      // TCP/TLS connect timeouts leave `wire_sent` unset (counted by pre-write connect rule),
      // and post-flush hangs emit `wire_sent: true` (counted as `unknown_outcome`).
      let wireFlushed = false;
      let inLocalPreWriteGate = true;
      const buildTimeoutOutcome = (
        observedUsage?: { input_tokens: number; output_tokens: number },
      ): LLMStreamResult => {
        const out: LLMStreamResult = {
          ok: false,
          error_kind: "unknown_outcome",
          timed_out: true,
        };
        if (wireFlushed) {
          out.wire_sent = true;
          if (observedUsage !== undefined) out.usage = observedUsage;
        } else if (inLocalPreWriteGate) {
          out.wire_sent = false;
        }
        return out;
      };

      const enforceGateAuth = (auth: PreWriteAuthorization): void => {
        if (auth.ok) return;
        if (auth.reason === "credential_missing") {
          credentialMissingDetected = true;
          throw new CredentialMissingError();
        }
        if (auth.reason === "secret_guard_failed") {
          secretGuardFailedDetected = true;
          throw new SecretGuardError();
        }
        if (auth.reason === "clock_error") {
          clockErrorDetected = true;
          throw new ClockReadError();
        }
        if (auth.reason === "circuit_open") {
          circuitOpenDetected = true;
          throw new CircuitOpenError();
        }
        if (auth.reason === "pre_send_deadline") {
          preSendDeadlineDetected = true;
          throw new PreSendDeadlineError();
        }
        throw makeProviderAbortError();
      };

      const runStreamPreCheck = (): void => {
        if (sendGate) {
          enforceGateAuth(sendGate.preCheck());
        }
        try {
          checkCallDeadlineFailClosed(opts, callDeadlineAtMs);
        } catch (err) {
          if (err instanceof ClockReadError) clockErrorDetected = true;
          else if (err instanceof PreSendDeadlineError) preSendDeadlineDetected = true;
          else if (err instanceof CallTimeoutPreSendError) callTimeoutPreSendDetected = true;
          throw err;
        }
      };

      try {
        runStreamPreCheck();
      } catch (err) {
        if (credentialMissingDetected || err instanceof CredentialMissingError) {
          return { ok: false, error_kind: "credential_missing" };
        }
        if (secretGuardFailedDetected || err instanceof SecretGuardError) {
          return { ok: false, error_kind: "secret_guard_failed" };
        }
        if (clockErrorDetected || err instanceof ClockReadError) {
          return { ok: false, error_kind: "clock_error" };
        }
        if (circuitOpenDetected || err instanceof CircuitOpenError) {
          return { ok: false, error_kind: "circuit_open" };
        }
        if (preSendDeadlineDetected || err instanceof PreSendDeadlineError) {
          return { ok: false, error_kind: "pre_send_deadline" };
        }
        if (callTimeoutPreSendDetected || err instanceof CallTimeoutPreSendError) {
          return { ok: false, error_kind: "unknown_outcome", timed_out: true, wire_sent: false };
        }
        return { ok: false, error_kind: "aborted" };
      }

      const linked = linkTimeoutSignal(
        opts.signal,
        disposeController.signal,
        opts.timeoutMs,
        activeControllers,
      );
      const trackedResponses: Response[] = [];
      const usageTracker = createWireUsageTracker(kind, (sealed) => {
        if (!opts.signal.aborted && !disposed) {
          opts.onVerifiedTerminalUsageSealed?.(sealed);
        }
      });
      const onCallerAbortFreeze = (): void => {
        usageTracker.freezeOnAbort();
      };
      // R54-01: propagation-resistant freeze so an earlier stopImmediatePropagation
      // listener can never keep sealing usage after a caller abort or dispose.
      let callerFreezeSubscription: ReturnType<typeof addAbortListener> | undefined;
      let disposeFreezeSubscription: ReturnType<typeof addAbortListener> | undefined;
      if (opts.signal.aborted || disposed) {
        usageTracker.freezeOnAbort();
      } else {
        callerFreezeSubscription = addAbortListener(opts.signal, onCallerAbortFreeze);
        disposeFreezeSubscription = addAbortListener(disposeController.signal, onCallerAbortFreeze);
      }

      try {
        let apiKey = opts.apiKey;
        const secretSource = opts.secrets ?? boundSecrets;
        if (!apiKey && secretSource) {
          let secPromise: Promise<string | undefined>;
          try {
            secPromise = Promise.resolve(secretSource.get(secretName));
          } catch (err) {
            secPromise = Promise.reject(err);
          }
          const racedSec = await raceWithSignal(secPromise, linked.controller.signal);
          if (racedSec.aborted || disposed || opts.signal.aborted) {
            if (linked.timedOut() && !disposed && !opts.signal.aborted) {
              return { ok: false, error_kind: "unknown_outcome", timed_out: true, wire_sent: false };
            }
            return { ok: false, error_kind: "aborted" };
          }
          if (!racedSec.ok) {
            return { ok: false, error_kind: "unknown_outcome" };
          }
          apiKey = racedSec.value;
        }
        if (disposed || opts.signal.aborted) {
          return { ok: false, error_kind: "aborted" };
        }
        runStreamPreCheck();
        if (linked.timedOut()) {
          return { ok: false, error_kind: "unknown_outcome", timed_out: true, wire_sent: false };
        }
        if (!apiKey) {
          return { ok: false, error_kind: (opts.secrets ?? boundSecrets) ? "credential_missing" : "http_auth" };
        }

        const ctx = toTranscriptContext(payload, activeModel);
        const transport = resolveTransport(opts);
        const runStreamAuthorizeWrite = (): void => {
          if (
            disposed ||
            transport.activeTransport?.isDisposed() === true ||
            linked.controller.signal.aborted ||
            opts.signal.aborted
          ) {
            throw makeProviderAbortError();
          }
          try {
            checkCallDeadlineFailClosed(opts, callDeadlineAtMs);
          } catch (err) {
            if (err instanceof ClockReadError) clockErrorDetected = true;
            else if (err instanceof PreSendDeadlineError) preSendDeadlineDetected = true;
            else if (err instanceof CallTimeoutPreSendError) callTimeoutPreSendDetected = true;
            throw err;
          }
          if (sendGate) {
            enforceGateAuth(sendGate.authorizeWrite());
          }
        };
        const runStreamBeforeWrite = sendGate?.verifyBeforeWrite
          ? async (wireCtx: PreWritePayloadContext): Promise<void> => {
              if (
                disposed ||
                transport.activeTransport?.isDisposed() === true ||
                linked.controller.signal.aborted ||
                opts.signal.aborted
              ) {
                throw makeProviderAbortError();
              }
              let verPromise: Promise<
                Awaited<ReturnType<NonNullable<typeof sendGate.verifyBeforeWrite>>>
              >;
              try {
                verPromise = Promise.resolve(sendGate.verifyBeforeWrite!(wireCtx));
              } catch (err) {
                verPromise = Promise.reject(err);
              }
              const racedVer = await raceWithSignal(verPromise, linked.controller.signal);
              if (
                racedVer.aborted ||
                disposed ||
                transport.activeTransport?.isDisposed() === true ||
                linked.controller.signal.aborted ||
                opts.signal.aborted
              ) {
                throw makeProviderAbortError();
              }
              if (!racedVer.ok) {
                throw racedVer.error;
              }
              const ver = racedVer.value;
              if (!ver.ok) {
                if (ver.reason === "credential_missing") {
                  credentialMissingDetected = true;
                  throw new CredentialMissingError();
                }
                if (ver.reason === "secret_guard_failed") {
                  secretGuardFailedDetected = true;
                  throw new SecretGuardError();
                }
                if (ver.reason === "pre_send_deadline") {
                  preSendDeadlineDetected = true;
                  throw new PreSendDeadlineError();
                }
                throw makeProviderAbortError();
              }
            }
          : undefined;
        const runStreamFinalCommitCheck = (): void => {
          // R35-02 (A1 #2 + A2 #3): bracketed commit boundary — t0 -> cred0 -> t1 (+mono) -> cred1 ->
          // trusted monotonic elapsed budget check, zero clock reads after cred1. A slow/revoking final
          // credential confirmation rolls back the claimed breaker slot / pre-charge via
          // onAbortBeforeFlush and writes 0 bytes.
          runBracketedFinalCommit(
            () => {
              try {
                return checkCallDeadlineFailClosed(opts, callDeadlineAtMs);
              } catch (err) {
                if (err instanceof ClockReadError) clockErrorDetected = true;
                else if (err instanceof PreSendDeadlineError) preSendDeadlineDetected = true;
                else if (err instanceof CallTimeoutPreSendError) callTimeoutPreSendDetected = true;
                throw err;
              }
            },
            sendGate?.confirmCredentialAtCommit,
            enforceGateAuth,
            () =>
              disposed ||
              transport.activeTransport?.isDisposed() === true ||
              linked.controller.signal.aborted ||
              opts.signal.aborted,
            opts,
            callDeadlineAtMs,
            () => {
              preSendDeadlineDetected = true;
            },
            () => {
              callTimeoutPreSendDetected = true;
            },
          );
        };
        const toolCallTracker = createWireToolCallTracker(
          kind === "anthropic" ? "anthropic" : kind === "deepseek" ? "deepseek" : "openai",
          {
          onOversizeAbort: () => {
            responseTooLargeDetected = true;
            linked.controller.abort("response_too_large");
          },
        });
        const guardedHooks: Parameters<typeof wrapGuardedFetch>[1] = {
          kind,
          expectedApiKey: apiKey,
          expectedMaxTokens: payload.max_tokens,
          isDisposed: () => disposed || transport.activeTransport?.isDisposed() === true,
          preCheckBeforeConnect: runStreamPreCheck,
          ...(runStreamBeforeWrite !== undefined ? { beforeWrite: runStreamBeforeWrite } : {}),
          authorizeBeforeWrite: runStreamAuthorizeWrite,
          finalCommitCheck: runStreamFinalCommitCheck,
          ...(sendGate?.onAbortBeforeFlush !== undefined
            ? { onAbortBeforeFlush: sendGate.onAbortBeforeFlush }
            : {}),
          ...(typeof opts.latestSendHostDeadlineMs === "number"
            ? { latestSendHostDeadlineMs: opts.latestSendHostDeadlineMs }
            : {}),
          ...(typeof opts.getLatestSendHostDeadlineMs === "function"
            ? { getLatestSendHostDeadlineMs: opts.getLatestSendHostDeadlineMs }
            : {}),
          onTransportPhase: (state) => {
            wireFlushed = state.flushed;
            inLocalPreWriteGate = state.inLocalPreWriteGate;
          },
          maxResponseBytes: MAX_STREAM_RESPONSE_BYTES,
          onResponseTooLarge: () => {
            responseTooLargeDetected = true;
          },
          onResponseReturned: (r) => {
            trackedResponses.push(r);
          },
          sseWireValidation: {
            onWireTapAttached: () => {
              usageTracker.enableWireTapMode();
            },
            onRawToolWireViolation: () => {
              toolCallTracker.noteRawWireViolation();
            },
            onRawUsageWireViolation: () => {
              usageTracker.noteRawWireViolation();
            },
            onValidWireEvent: (parsedEvent) => {
              usageTracker.observeWireEvent(parsedEvent);
            },
            onStreamLimitAbort: () => {
              responseTooLargeDetected = true;
              linked.controller.abort("stream_event_limit");
            },
            isAborted: () =>
              disposed ||
              transport.activeTransport?.isDisposed() === true ||
              linked.controller.signal.aborted ||
              opts.signal.aborted,
          },
          onClockError: () => {
            clockErrorDetected = true;
          },
          onCircuitOpen: () => {
            circuitOpenDetected = true;
          },
          onPreSendDeadlineExpired: () => {
            preSendDeadlineDetected = true;
          },
          onCallTimeoutPreSend: () => {
            callTimeoutPreSendDetected = true;
          },
          onCredentialMissing: () => {
            credentialMissingDetected = true;
          },
          onSecretGuardFailed: () => {
            secretGuardFailedDetected = true;
          },
          onPayloadMismatch: () => {
            payloadMismatchDetected = true;
          },
          onRedirect: (status) => {
            blockedRedirectStatus = status;
          },
          onFetchError: (err) => {
            lastFetchError = err;
          },
        };
        if (transport.activeTransport !== undefined) {
          guardedHooks.ownedTransport = transport.activeTransport;
        }
        if (opts.expectedCountPayloadHash !== undefined) {
          guardedHooks.expectedCountPayloadHash = opts.expectedCountPayloadHash;
        }
        const safeFetch = wrapGuardedFetch(transport.baseFetch, guardedHooks);

        const eventStream = streamWithProvider(ctx, {
          apiKey,
          env: {},
          fetch: safeFetch,
          temperature: 0,
          maxTokens: payload.max_tokens,
          maxRetries: 0,
          cacheRetention: "none",
          toolChoice: payload.tool_choice,
          signal: linked.controller.signal,
          onPayload: (wireParams) => {
            if (!wireParams || typeof wireParams !== "object" || Array.isArray(wireParams)) {
              return wireParams;
            }
            const patched: Record<string, unknown> = { ...(wireParams as Record<string, unknown>) };
            if (kind === "openai") {
              patched["max_output_tokens"] = payload.max_tokens;
            } else {
              patched["max_tokens"] = payload.max_tokens;
            }
            patched["temperature"] = 0;
            return patched;
          },
          onProviderStreamEvent: (rawEvent) => {
            usageTracker.observe(rawEvent);
            toolCallTracker.observe(rawEvent);
          },
          onResponse: (r) => {
            observedStatus = r.status;
            const retryAfter = r.headers["retry-after"];
            if (retryAfter) {
              const secs = Number.parseFloat(retryAfter);
              if (Number.isFinite(secs) && secs >= 0) retryAfterMs = secs * 1000;
            }
          },
        });

        const finalMsg = await eventStream.result();

        if (credentialMissingDetected) {
          return { ok: false, error_kind: "credential_missing" };
        }
        if (secretGuardFailedDetected) {
          return { ok: false, error_kind: "secret_guard_failed" };
        }
        if (clockErrorDetected) {
          return { ok: false, error_kind: "clock_error" };
        }
        if (circuitOpenDetected) {
          return { ok: false, error_kind: "circuit_open" };
        }
        if (preSendDeadlineDetected) {
          return { ok: false, error_kind: "pre_send_deadline" };
        }
        if (callTimeoutPreSendDetected) {
          return { ok: false, error_kind: "unknown_outcome", timed_out: true, wire_sent: false };
        }
        if (payloadMismatchDetected) {
          return { ok: false, error_kind: "payload_mismatch" };
        }
        if (blockedRedirectStatus !== undefined) {
          return { ok: false, error_kind: "http_other_4xx", http_status: blockedRedirectStatus };
        }
        if (responseTooLargeDetected || toolCallTracker.hasOversizeAbort()) {
          if (observedStatus !== undefined && observedStatus >= 400) {
            const out: LLMStreamResult = {
              ok: false,
              error_kind: classifyHttpStatus(observedStatus),
              http_status: observedStatus,
            };
            if (retryAfterMs !== undefined) out.retry_after_ms = retryAfterMs;
            return out;
          }
          const observedUsage = usageTracker.getValidUsage();
          const out: LLMStreamResult = { ok: false, error_kind: "unknown_outcome" };
          if (observedStatus !== undefined) out.http_status = observedStatus;
          if (observedUsage !== undefined) out.usage = observedUsage;
          return out;
        }

        if (finalMsg.stopReason === "aborted") {
          const observedUsage = usageTracker.getValidUsage();
          if (linked.timedOut() && !opts.signal.aborted && !disposed) {
            return buildTimeoutOutcome(observedUsage);
          }
          const out: LLMStreamResult = { ok: false, error_kind: "aborted" };
          if (observedUsage !== undefined) out.usage = observedUsage;
          return out;
        }

        if (finalMsg.stopReason === "error") {
          const observedUsage = usageTracker.getValidUsage();
          if (linked.timedOut() && !opts.signal.aborted && !disposed) {
            return buildTimeoutOutcome(observedUsage);
          }
          if (observedStatus !== undefined) {
            // An accepted 2xx response whose stream ended abnormally or failed mid-stream has unknown outcome;
            // still propagate validated provider terminal usage (e.g. OpenAI response.failed) so settlement
            // bills actual tokens while keeping automatic retries blocked (R13-04 / A2 #3).
            if (observedStatus >= 200 && observedStatus < 300) {
              // R15-02 (Auditor 1 #1): If pi-ai aborted stream finalization because terminal
              // `response.output` was a non-iterable non-array object while tool calls were already
              // observed alongside valid usage, surface the rejected tool batch (`raw_args_unavailable`)
              // rather than misclassifying it as a transport `unknown_outcome`.
              if (
                toolCallTracker.hasMalformedTerminalOutputWithCalls() &&
                observedUsage !== undefined
              ) {
                const piToolCalls = finalMsg.content.filter(
                  (b): b is ToolCall => b.type === "toolCall",
                );
                return {
                  ok: true,
                  tool_calls: toolCallTracker.resolveFor(piToolCalls),
                  text: "",
                  stop_reason: "tool_use",
                  usage: observedUsage,
                  http_status: observedStatus,
                };
              }
              const out: LLMStreamResult = {
                ok: false,
                error_kind: "unknown_outcome",
                http_status: observedStatus,
              };
              if (observedUsage !== undefined) out.usage = observedUsage;
              return out;
            }
            const out: LLMStreamResult = {
              ok: false,
              error_kind: classifyHttpStatus(observedStatus),
              http_status: observedStatus,
            };
            if (retryAfterMs !== undefined) out.retry_after_ms = retryAfterMs;
            if (observedUsage !== undefined) out.usage = observedUsage;
            return out;
          }
          const preSend = lastFetchError !== null && isPreSendConnectionError(lastFetchError);
          const out: LLMStreamResult = {
            ok: false,
            error_kind: preSend ? "pre_send_connection" : "unknown_outcome",
          };
          if (!preSend && observedUsage !== undefined) out.usage = observedUsage;
          return out;
        }

        return parseAssistantOutput(
          finalMsg,
          observedStatus,
          usageTracker,
          toolCallTracker,
          configuredRates,
        );
      } catch (err) {
        if (credentialMissingDetected || err instanceof CredentialMissingError) {
          return { ok: false, error_kind: "credential_missing" };
        }
        if (secretGuardFailedDetected || err instanceof SecretGuardError) {
          return { ok: false, error_kind: "secret_guard_failed" };
        }
        if (clockErrorDetected || err instanceof ClockReadError) {
          return { ok: false, error_kind: "clock_error" };
        }
        if (circuitOpenDetected || err instanceof CircuitOpenError) {
          return { ok: false, error_kind: "circuit_open" };
        }
        if (preSendDeadlineDetected || err instanceof PreSendDeadlineError) {
          return { ok: false, error_kind: "pre_send_deadline" };
        }
        if (callTimeoutPreSendDetected || err instanceof CallTimeoutPreSendError) {
          return { ok: false, error_kind: "unknown_outcome", timed_out: true, wire_sent: false };
        }
        if (payloadMismatchDetected || err instanceof PayloadMismatchError) {
          return { ok: false, error_kind: "payload_mismatch" };
        }
        if (blockedRedirectStatus !== undefined) {
          return { ok: false, error_kind: "http_other_4xx", http_status: blockedRedirectStatus };
        }
        if (err instanceof RedirectBlockedError) {
          return { ok: false, error_kind: "http_other_4xx", http_status: err.httpStatus };
        }
        if (responseTooLargeDetected || err instanceof ResponseTooLargeError) {
          if (observedStatus !== undefined && observedStatus >= 400) {
            const out: LLMStreamResult = {
              ok: false,
              error_kind: classifyHttpStatus(observedStatus),
              http_status: observedStatus,
            };
            if (retryAfterMs !== undefined) out.retry_after_ms = retryAfterMs;
            return out;
          }
          const observedUsage = usageTracker.getValidUsage();
          const out: LLMStreamResult = { ok: false, error_kind: "unknown_outcome" };
          if (observedStatus !== undefined) out.http_status = observedStatus;
          if (observedUsage !== undefined) out.usage = observedUsage;
          return out;
        }
        if (opts.signal.aborted || disposed) {
          const observedUsage = wireFlushed ? usageTracker.getValidUsage() : undefined;
          const out: LLMStreamResult = { ok: false, error_kind: "aborted" };
          if (observedUsage !== undefined) out.usage = observedUsage;
          return out;
        }
        if (linked.timedOut()) {
          return buildTimeoutOutcome(usageTracker.getValidUsage());
        }
        const preSend = isPreSendConnectionError(lastFetchError ?? err);
        const observedUsage = !preSend && wireFlushed ? usageTracker.getValidUsage() : undefined;
        const out: LLMStreamResult = {
          ok: false,
          error_kind: preSend ? "pre_send_connection" : "unknown_outcome",
        };
        if (observedStatus !== undefined) out.http_status = observedStatus;
        if (observedUsage !== undefined) out.usage = observedUsage;
        return out;
      } finally {
        // R20-02 (Auditor 2 #1): Abort per-call controller BEFORE detaching listeners so any
        // open/paused HTTP response socket is destroyed immediately on early SSE exit (e.g.
        // Anthropic `event: error` where pi-ai only releases the reader lock), then cancel any
        // unlocked Response bodies before cleaning up timers/listeners.
        if (!linked.controller.signal.aborted) {
          linked.controller.abort("stream_settled");
        }
        if (trackedResponses.length > 0) {
          await Promise.all(trackedResponses.map((r) => cancelResponseBody(r)));
        }
        callerFreezeSubscription?.[Symbol.dispose]();
        disposeFreezeSubscription?.[Symbol.dispose]();
        linked.cleanup();
      }
    },
  };

  return {
    provider,
    async start(): Promise<void> {
      // No outbound I/O at start; config was validated by factory.
    },
    async dispose(): Promise<void> {
      disposed = true;
      disposeController.abort("shutdown");
      for (const c of activeControllers) {
        c.abort("shutdown");
      }
      activeControllers.clear();
      const runtimeTransports = [...attachedRuntimeTransports];
      attachedRuntimeTransports.clear();
      await Promise.all([
        ownedTransport.dispose(),
        ...runtimeTransports.map((t) => t.dispose()),
      ]);
    },
  };
}

export function createAnthropicProvider(config: RealProviderConfig): DisposableLLMProvider {
  return makeRealProvider("anthropic", config);
}

export function createOpenAIProvider(config: RealProviderConfig): DisposableLLMProvider {
  return makeRealProvider("openai", config);
}

export function createDeepSeekProvider(config: RealProviderConfig): DisposableLLMProvider {
  return makeRealProvider("deepseek", config);
}
