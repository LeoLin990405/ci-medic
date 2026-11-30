// Pi 1.6.1 ACL adapter & turn execution loop (D4).
// All @earendil-works/* imports stay strictly inside src/reasoning/adapters/pi/.
//
// HELD ITEMS (not implemented per r4b audit reports):
// - Q-C5-D-HOLD-02 (R4b2-C-01): no unkeyed raw-args SHA-256 fingerprint suffix in previews.
// - Q-C5-D-HOLD-03 (Auditor 1 C-2 PARTIAL): assistant free text is omitted from outbound replay
//   until cross-goal scrubbing policy is finalized.

import { addAbortListener } from "node:events";
import {
  runAgentLoop,
  type AgentEvent,
  type AgentMessage,
  type AgentTool,
  type StreamFn,
} from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type JsonObject,
  type Model,
  type Tool,
  type ToolCall,
  type ToolResultMessage,
  type Usage,
} from "@earendil-works/pi-ai";
import { BreakerRegistry } from "../../application/breaker.js";
import { createStepExecutor } from "../../application/request-wrapper.js";
import {
  MAX_TURN_REPLAY_RETAINED_BYTES,
  executeReadOnlyToolDetailed,
  measureReplayPayloadBytes,
  renderToolResultForReplayAsync,
  type StructuredToolReplay,
} from "../../application/tools.js";
import {
  MAX_REPLAY_TOOL_RESULT_BYTES,
  SanitizationClockError,
  capReplayToolResultText,
  formatInvalidArgsPreviewAsync,
  formatToolCalledPreviewAsync,
  hasOversizedDecisionArray,
  precomputeSecretIndex,
  projectArgsForReplayAsync,
  redactPrefixStatefulAsync,
  redactThenTruncateStatefulAsync,
  validateDecisionCallAsync,
  valueContainsSensitiveMaterial,
  type AsyncSanitizeOptions,
} from "../../domain/sanitization.js";
import {
  assessFinalDeliverySecretCoherence,
  secretVersionsMatch,
} from "../../domain/final-delivery-secret-coherence.js";
import { ALL_TOOL_SCHEMAS, DECISION_TOOL_SCHEMAS } from "../../domain/tool-schemas.js";
import {
  MAX_TOOL_RETURNED_PREVIEW_BYTES,
  makeAbortedResult,
  makeDecisionResult,
  makeFailedResult,
  makeToolCalledEvent,
  makeToolReturnedEvent,
  parseAbortReason,
} from "../../domain/turn-result.js";
import { sliceUtf8Prefix, utf8ByteLength } from "../../domain/utf8.js";
import {
  DECISION_TOOL_NAMES,
  READ_ONLY_TOOL_NAMES,
  type AbortReason,
  type AgentRuntime,
  type Decision,
  type DecisionToolName,
  type LLMMessage,
  type LLMProvider,
  type LLMRequestPayload,
  type LLMToolSpec,
  type ReadOnlyToolName,
  type RunTurnInput,
  type RunTurnOptions,
  type TokenUsage,
  type TurnEvent,
  type TurnFailureDetail,
  type TurnFailureKind,
  type TurnRequest,
  type TurnResult,
} from "../../ports/index.js";
import {
  ReasoningAbortError,
  type GoalView,
  type LLMCallOptions,
  type Logger,
  type MonotonicClock,
  type SecretProvider,
  type StepExecutorRequest,
  type Telemetry,
} from "../../ports/ports.js";
import { createPromptStore } from "../prompt-store/index.js";
import type { PromptStore } from "../../ports/ports.js";
import { claimActiveTurnId, releaseActiveTurnId } from "./active-turns.js";
import {
  consumeFault,
  getHoldGoalViewMs,
  getTestSleep,
  hasFault,
  registerFaultTarget,
} from "./faults.js";
import { createOwnedHttpTransport, RUNTIME_HTTP_TRANSPORT } from "./http-transport.js";

const READ_ONLY_SET: ReadonlySet<string> = new Set(READ_ONLY_TOOL_NAMES);
const DECISION_SET: ReadonlySet<string> = new Set(DECISION_TOOL_NAMES);
const ALL_KNOWN_TOOL_SET: ReadonlySet<string> = new Set([
  ...READ_ONLY_TOOL_NAMES,
  ...DECISION_TOOL_NAMES,
]);

const DEFAULT_MAX_STEPS = 8;
const DEFAULT_MAX_ATTEMPTS = 16;
const DEFAULT_EVENT_TIMEOUT_MS = 2000;
const GOAL_VIEW_TIMEOUT_MS = 5000;
const MAX_SECRET_CONVERGENCE_PASSES = 4;

const ZERO_PI_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

export const DEFAULT_PROCESS_BREAKERS = new BreakerRegistry();

export interface PiRuntimeConfig {
  provider: LLMProvider;
  goalView: GoalView;
  /** Bound tenant for read-only tool ownership checks (C5-GV-01). Defaults to "default". */
  tenant_id?: string;
  breakers?: BreakerRegistry;
  secrets: SecretProvider;
  logger: Logger;
  telemetry?: Telemetry;
  clock?: MonotonicClock;
  max_steps?: number;
  max_attempts?: number;
  event_timeout_ms?: number;
  tool_descriptions?: Readonly<Record<string, string>>;
  promptStore?: PromptStore;
  prompts_dir?: string;
}

export interface DisposableAgentRuntime extends AgentRuntime {
  dispose(): Promise<void>;
}

interface RecordedCall {
  index: number;
  providerCallId: string;
  hostCallId: string;
  rawName: string;
  safeEventName: string;
  advertised: boolean;
  rawArgs: unknown;
  verdict:
    | { kind: "read_only" }
    | { kind: "decision_valid"; decision: Decision; secretsEpoch: number }
    | { kind: "decision_invalid"; resultText: string }
    | { kind: "refused"; resultText: string };
  decisionExecuted: boolean;
  piRejected: boolean;
  c5Ok: boolean;
  c5ResultText: string;
  c5CachedResultText?: string;
  c5ReplayPayload?: StructuredToolReplay | undefined;
  c5ResultSecretsEpoch?: number;
  emittedCalled: boolean;
  emittedReturned: boolean;
}

interface StepHistoryRecord {
  step: number;
  calls: RecordedCall[];
}

function defaultClock(): MonotonicClock {
  return { now: () => performance.now() };
}

function truncatePreview(text: string, maxBytes: number): string {
  if (utf8ByteLength(text) <= maxBytes) return text;
  const ellipsis = "…";
  const prefix = sliceUtf8Prefix(text, Math.max(0, maxBytes - utf8ByteLength(ellipsis)));
  return `${prefix}${ellipsis}`;
}

function safeToolNameForEvent(rawName: string): string {
  if (ALL_KNOWN_TOOL_SET.has(rawName)) return rawName;
  return "unknown_tool";
}

function toJsonObject(value: unknown): JsonObject {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as JsonObject;
  }
  return {};
}

function createPlaceholderModel(provider: LLMProvider): Model<string> {
  const p = provider as Partial<LLMProvider>;
  const modelName = p.model ?? "c5-model";
  return {
    id: modelName,
    name: modelName,
    api: "c5-bridge",
    provider: p.providerId ?? "wrapped",
    baseUrl: "http://localhost:0",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: p.maxOutputTokens ?? 2048,
  };
}

function clampCap(raw: number | undefined, hardMax: number): number {
  if (raw === undefined || !Number.isFinite(raw)) return hardMax;
  const n = Math.floor(raw);
  if (n < 1) return 1;
  return Math.min(n, hardMax);
}

type RacedPromise<T> =
  | { aborted: true }
  | { aborted: false; ok: true; value: T }
  | { aborted: false; ok: false; error: unknown };

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<RacedPromise<T>> {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.resolve({ aborted: true });
  }
  return new Promise<RacedPromise<T>>((resolve) => {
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

async function buildReplayMessagesAsync(
  userContent: string,
  history: readonly StepHistoryRecord[],
  known: readonly string[],
  opts: AsyncSanitizeOptions,
): Promise<LLMMessage[]> {
  // R14-01 (A1 #1 / A2 #1): Preserve req.context.user verbatim (C5-LLM-03 / D-11);
  // request-wrapper validates outbound payloads against active/rotated secrets before sending
  // and fails closed instead of silently mutating BuiltContext.
  // R26-01 (A1 #1 / A2 Imp #1): Yield cooperatively across string chunks with signal + monotonic
  // deadline cancellation checks so long arguments never starve kill or turn_timeout.
  const messages: LLMMessage[] = [{ role: "user", content: userContent }];
  if (history.length === 0) {
    return messages;
  }
  const secretIndex = precomputeSecretIndex(known);
  for (const record of history) {
    if (opts.signal.aborted) {
      throw new ReasoningAbortError();
    }
    if (record.calls.length === 0) {
      // Text-only reply: omit assistant free text (HOLD Q-C5-D-HOLD-03 / C-2 PARTIAL)
      // and append host reminder requiring exactly one decision tool.
      messages.push({ role: "assistant", content: [{ type: "text", text: "" }] });
      messages.push({
        role: "user",
        content: "You must call exactly one decision tool from the allowed tools.",
      });
      continue;
    }

    const projectedCalls: Array<{
      type: "tool_call";
      id: string;
      name: string;
      arguments: Record<string, unknown>;
    }> = [];
    for (const c of record.calls) {
      const projectedArgs = await projectArgsForReplayAsync(
        c.advertised ? c.rawName : "__unknown__",
        c.rawArgs,
        known,
        opts,
        secretIndex,
      );
      projectedCalls.push({
        type: "tool_call",
        id: c.hostCallId,
        name: c.advertised ? c.rawName : "unknown_tool",
        arguments: projectedArgs,
      });
    }
    messages.push({
      role: "assistant",
      content: projectedCalls,
    });

    for (const c of record.calls) {
      // R26-02 (A1 #2) + R27-01 (A1 C1, C2 / A2 C1): Re-redact structured read-only tool results
      // on their preserved raw unescaped body before HTML/JSON escaping and reserve outer
      // `<untrusted ...>...</untrusted>` tag bytes before 16,384-byte truncation so rotated
      // secrets (including `<`, `>`, `&`, `"`) are completely stripped while preserving balanced
      // untrusted boundaries in both countInputTokens and stream/complete payloads.
      let safeResultText: string;
      if (c.c5ReplayPayload !== undefined) {
        safeResultText = await renderToolResultForReplayAsync(
          c.c5ReplayPayload,
          known,
          opts,
          secretIndex,
        );
      } else {
        safeResultText = capReplayToolResultText(
          await redactThenTruncateStatefulAsync(
            c.c5ResultText,
            known,
            MAX_REPLAY_TOOL_RESULT_BYTES,
            opts,
            secretIndex,
          ),
          MAX_REPLAY_TOOL_RESULT_BYTES,
        );
      }
      messages.push({
        role: "tool_result",
        tool_call_id: c.hostCallId,
        tool_name: c.advertised ? c.rawName : "unknown_tool",
        content: safeResultText,
        is_error: !c.c5Ok,
      });
    }
  }
  return messages;
}

function llmMessagesToPiMessages(
  system: string,
  tools: readonly LLMToolSpec[],
  messages: readonly LLMMessage[],
  model: Model<string>,
): AgentMessage[] {
  const piTools: Tool[] = tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.parameters,
  }));
  const out: AgentMessage[] = [
    {
      role: "system",
      content: system,
      toolsAdded: piTools,
      timestamp: 0,
    },
  ];
  for (const msg of messages) {
    if (msg.role === "user") {
      out.push({ role: "user", content: msg.content, timestamp: 0 });
    } else if (msg.role === "assistant") {
      const content = msg.content.map((b) =>
        b.type === "text"
          ? { type: "text" as const, text: b.text }
          : {
              type: "toolCall" as const,
              id: b.id,
              name: b.name,
              arguments: toJsonObject(b.arguments),
            },
      );
      const assistant: AssistantMessage = {
        role: "assistant",
        content,
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: ZERO_PI_USAGE,
        stopReason: content.some((b) => b.type === "toolCall") ? "toolUse" : "stop",
        timestamp: 0,
      };
      out.push(assistant);
    } else {
      const tr: ToolResultMessage = {
        role: "toolResult",
        toolCallId: msg.tool_call_id,
        toolName: msg.tool_name,
        content: [{ type: "text", text: msg.content }],
        isError: msg.is_error,
        timestamp: 0,
      };
      out.push(tr);
    }
  }
  return out;
}

/** R50-02: mutable host-domain deadline cell shared by Scripted, Pi, and the wrapper. */
export interface SharedEffectiveDeadlineCell {
  ms: number | null;
}

export interface PiRuntimeInternalOptions {
  turnIdOwnedByCaller?: boolean;
  /** R12-03 (A2 #3): Shared absolute monotonic deadline from an outer wrapper (e.g. scripted runtime). */
  fixedDeadlineAt?: number | undefined;
  /** R12-03 (A2 #3): Optional monotonic floor from outer wrapper clock samples. */
  minClockNow?: (() => number | null) | undefined;
  /** R46-01: Absolute host-monotonic deadline (`performance.now()` domain) from an outer wrapper. */
  hostTurnDeadlineMs?: number | undefined;
  /**
   * R49-01: Outer effective deadline already tightened in the host domain. The inner turn
   * seeds both its host deadline and its effective deadline from this value and never
   * relaxes either back to a later original budget.
   */
  effectiveTurnDeadlineMs?: number | undefined;
  /**
   * R50-02: bidirectional shared cell. Outer preRunTerminal samples tighten it for the
   * inner first gate; inner / wrapper tightenings are visible to outer cleanup/delivery.
   */
  sharedEffectiveDeadlineCell?: SharedEffectiveDeadlineCell | undefined;
}

export function createPiAgentRuntimeInternal(
  config: PiRuntimeConfig,
  internal?: PiRuntimeInternalOptions,
): DisposableAgentRuntime {
  const baseProvider = config.provider;
  const maxSteps = clampCap(config.max_steps, DEFAULT_MAX_STEPS);
  const maxAttempts = clampCap(config.max_attempts, DEFAULT_MAX_ATTEMPTS);
  // R7-04 (A1-C3/A2-C4): Enforce hard 2000ms ceiling on single-event sink timeout.
  const eventTimeoutMs = clampCap(config.event_timeout_ms, DEFAULT_EVENT_TIMEOUT_MS);
  const clock = config.clock ?? defaultClock();
  const breakers = config.breakers ?? DEFAULT_PROCESS_BREAKERS;
  const toolDescriptions = config.tool_descriptions ?? {};
  const turnIdOwnedByCaller = internal?.turnIdOwnedByCaller === true;
  const fixedDeadlineAt = internal?.fixedDeadlineAt;
  const minClockNow = internal?.minClockNow;
  const finiteHostMs = (value: number | undefined): number | null =>
    typeof value === "number" && Number.isFinite(value) ? value : null;
  const outerHostMs = finiteHostMs(internal?.hostTurnDeadlineMs);
  const outerEffectiveMs = finiteHostMs(internal?.effectiveTurnDeadlineMs);
  // R49-01: an outer wrapper's already-tightened deadline wins over a later raw host budget.
  const seededOuterDeadlineMs =
    outerHostMs !== null && outerEffectiveMs !== null
      ? Math.min(outerHostMs, outerEffectiveMs)
      : (outerEffectiveMs ?? outerHostMs);
  const sharedEffectiveDeadlineCell = internal?.sharedEffectiveDeadlineCell;

  // R6-06 (A1-#4/A2-C5): Each Pi runtime owns a lazy HTTP/TLS keep-alive transport scoped to its
  // calls so `runtime.dispose()` alone closes all active + idle sockets opened by this runtime
  // without disrupting sibling runtimes sharing the same LLMProvider.
  const runtimeTransport = createOwnedHttpTransport();
  const attachRuntimeTransport = (
    optsOrSignal: LLMCallOptions | AbortSignal,
  ): LLMCallOptions | AbortSignal => {
    if (optsOrSignal instanceof AbortSignal) {
      return optsOrSignal;
    }
    const tagged = { ...optsOrSignal } as LLMCallOptions & Record<symbol, unknown>;
    tagged[RUNTIME_HTTP_TRANSPORT] = runtimeTransport;
    return tagged;
  };
  const scopedProvider: LLMProvider = new Proxy(baseProvider, {
    get(target, prop, receiver) {
      if (prop === "countInputTokens") {
        return (
          payload: Omit<LLMRequestPayload, "max_tokens">,
          optsOrSignal: LLMCallOptions | AbortSignal,
        ) => target.countInputTokens(payload, attachRuntimeTransport(optsOrSignal));
      }
      if (prop === "stream") {
        return (
          payload: LLMRequestPayload,
          optsOrSignal: LLMCallOptions | AbortSignal,
        ) => target.stream(payload, attachRuntimeTransport(optsOrSignal));
      }
      return Reflect.get(target, prop, receiver);
    },
  });

  let disposed = false;
  const inFlightAborters = new Set<{
    signal: AbortSignal;
    abortTurn: (reason: AbortReason) => void;
  }>();

  const runtime: DisposableAgentRuntime = {
    async dispose(): Promise<void> {
      disposed = true;
      const pending = [...inFlightAborters];
      inFlightAborters.clear();
      for (const entry of pending) {
        // R52-03: a caller abort that already fired wins over shutdown when dispose
        // runs from an earlier abort listener.
        if (entry.signal.aborted) {
          entry.abortTurn(parseAbortReason(entry.signal.reason));
        }
        entry.abortTurn("shutdown");
      }
      await runtimeTransport.dispose();
    },

    async runTurn(
      reqOrInput: RunTurnInput | TurnRequest,
      maybeOpts?: RunTurnOptions,
    ): Promise<TurnResult> {
      const req: RunTurnInput = {
        ...reqOrInput,
        signal:
          maybeOpts?.signal ??
          (reqOrInput as Partial<RunTurnInput>).signal ??
          new AbortController().signal,
        onEvent:
          maybeOpts?.onEvent ??
          (reqOrInput as Partial<RunTurnInput>).onEvent ??
          (async () => {}),
      };
      const usage: TokenUsage = { input_tokens: 0, output_tokens: 0 };

      // R51-03 (A2 #3): caller abort reason (kill / turn_timeout / shutdown) outranks
      // disposed / unstarted gates (C5-TURN-04a [pre-aborted], C1-CON-16).
      if (req.signal.aborted) {
        return makeAbortedResult({ abort_reason: parseAbortReason(req.signal.reason), usage });
      }
      if (disposed) {
        return makeAbortedResult({ abort_reason: "shutdown", usage });
      }
      if (!turnIdOwnedByCaller && !claimActiveTurnId(req.turn_id)) {
        try {
          config.logger.error({ detail: { turn_id: req.turn_id } }, "duplicate_turn_id");
        } catch {
          // Never reject from logger failure.
        }
        return makeAbortedResult({ abort_reason: "shutdown", usage });
      }

      // R4-06 (A1-#6): Immediately enter try/catch/finally after claiming turn_id so ANY init
      // error (including clock.now()) is contained as a valid TurnResult and releases turn_id.
      const turnController = new AbortController();
      let abortReason: AbortReason | null = null;
      const abortTurn = (reason: AbortReason): void => {
        if (abortReason === null) {
          abortReason = reason;
          turnController.abort(reason);
        }
      };
      const onCallerAbort = (): void => {
        abortTurn(parseAbortReason(req.signal.reason));
      };
      let deadlineAt: number | null = null;
      let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
      let callerAbortSubscription: ReturnType<typeof addAbortListener> | null = null;
      let aborterRegistered = false;
      let inFlightEntry: { signal: AbortSignal; abortTurn: (reason: AbortReason) => void } | null =
        null;

      let clockFailed = false;
      let internalFailed = false;
      // R35-01: trusted-monotonic turn anchor so a real-time CPU/sync stall before final delivery cannot
      // bypass deadlineAt even when the injected clock is stable or advances only on sampled reads.
      let turnClockStartMs: number | null = null;
      let turnMonoStartMs: number | null = null;
      // R47-01: absolute host deadline in the performance.now() domain. An outer wrapper supplies
      // its own; a standalone turn stamps one before the first injected sample and does not
      // re-anchor it after that sample returns.
      // R50-02: seed from the shared cell when the outer preRunTerminal tightened after the
      // handoff copy was taken; otherwise use the numeric seed from construction time.
      const sharedSeed =
        sharedEffectiveDeadlineCell !== undefined &&
        typeof sharedEffectiveDeadlineCell.ms === "number" &&
        Number.isFinite(sharedEffectiveDeadlineCell.ms)
          ? sharedEffectiveDeadlineCell.ms
          : null;
      let turnHostDeadlineMs: number | null =
        sharedSeed !== null && seededOuterDeadlineMs !== null
          ? Math.min(sharedSeed, seededOuterDeadlineMs)
          : (sharedSeed ?? seededOuterDeadlineMs);
      // R48-01: monotonic effective deadline. Later samples may only tighten it.
      // It starts at the absolute host deadline and then tracks
      // min(hostTurnDeadlineMs, projectedInjectedDeadlineMs).
      let effectiveTurnDeadlineMs: number | null = turnHostDeadlineMs;
      if (sharedEffectiveDeadlineCell !== undefined && turnHostDeadlineMs !== null) {
        if (
          sharedEffectiveDeadlineCell.ms === null ||
          turnHostDeadlineMs < sharedEffectiveDeadlineCell.ms
        ) {
          sharedEffectiveDeadlineCell.ms = turnHostDeadlineMs;
        }
      }
      let rearmEffectiveTimer = (): void => {};
      const publishEffectiveDeadline = (absoluteHostMs: number): void => {
        if (!Number.isFinite(absoluteHostMs)) return;
        if (effectiveTurnDeadlineMs !== null && absoluteHostMs >= effectiveTurnDeadlineMs) {
          return;
        }
        effectiveTurnDeadlineMs = absoluteHostMs;
        if (turnHostDeadlineMs === null || absoluteHostMs < turnHostDeadlineMs) {
          turnHostDeadlineMs = absoluteHostMs;
        }
        if (sharedEffectiveDeadlineCell !== undefined) {
          if (
            sharedEffectiveDeadlineCell.ms === null ||
            absoluteHostMs < sharedEffectiveDeadlineCell.ms
          ) {
            sharedEffectiveDeadlineCell.ms = absoluteHostMs;
          }
        }
        rearmEffectiveTimer();
      };
      const syncFromSharedCell = (): void => {
        if (sharedEffectiveDeadlineCell === undefined) return;
        const shared = sharedEffectiveDeadlineCell.ms;
        if (typeof shared !== "number" || !Number.isFinite(shared)) return;
        if (effectiveTurnDeadlineMs === null || shared < effectiveTurnDeadlineMs) {
          effectiveTurnDeadlineMs = shared;
          if (turnHostDeadlineMs === null || shared < turnHostDeadlineMs) {
            turnHostDeadlineMs = shared;
          }
          rearmEffectiveTimer();
        }
      };
      const settleCallerOrEffective = (): boolean => {
        syncFromSharedCell();
        if (abortReason !== null) return true;
        if (disposed) {
          abortTurn("shutdown");
          return true;
        }
        if (req.signal.aborted) {
          abortTurn(parseAbortReason(req.signal.reason));
          return true;
        }
        if (effectiveTurnDeadlineMs !== null && performance.now() >= effectiveTurnDeadlineMs) {
          abortTurn("turn_timeout");
          return true;
        }
        return false;
      };
      const tightenEffectiveFromSample = (sample: number): void => {
        if (deadlineAt === null || typeof sample !== "number" || !Number.isFinite(sample)) return;
        const projected = performance.now() + Math.max(0, deadlineAt - sample);
        if (!Number.isFinite(projected)) return;
        publishEffectiveDeadline(projected);
      };
      const checkDeadlineExpired = (): boolean => {
        // Caller abort and the already-latched effective deadline outrank a fresh sample.
        if (settleCallerOrEffective()) return true;
        if (deadlineAt === null) return false;
        try {
          const now = clock.now();
          // A sample that blocks past the effective deadline and then returns a stale
          // pre-deadline number, NaN, or throws is still turn_timeout.
          if (settleCallerOrEffective()) return true;
          if (typeof now !== "number" || !Number.isFinite(now)) {
            if (settleCallerOrEffective()) return true;
            clockFailed = true;
            markAdapterInternalError();
            return false;
          }
          tightenEffectiveFromSample(now);
          if (settleCallerOrEffective()) return true;
          if (now >= deadlineAt) {
            abortTurn("turn_timeout");
            return true;
          }
        } catch {
          if (settleCallerOrEffective()) return true;
          clockFailed = true;
          markAdapterInternalError();
        }
        return false;
      };

      let turnSpan: ReturnType<Telemetry["startSpan"]> | undefined;
      // R8-03 (A1-3/A2-Imp2) + R28-02 (A1 C2 / A2 C1): Maintain live per-turn active secret set
      // combining initial/refreshed `secrets.allValues()` with every credential resolved via
      // `secrets.get()`, tracked by a monotonic snapshot epoch (never array length) so same-count
      // replacement rotations always trigger fresh preview/replay re-rendering.
      const activeSecrets = new Set<string>();
      let activeSecretsEpoch = 0;
      const recordActiveSecrets = (values: readonly string[]): boolean => {
        let added = false;
        for (const v of values) {
          if (typeof v === "string" && v.length > 0 && !activeSecrets.has(v)) {
            activeSecrets.add(v);
            added = true;
          }
        }
        if (added) {
          activeSecretsEpoch += 1;
        }
        return added;
      };
      const getActiveKnown = (): string[] => [...activeSecrets];
      const refreshActiveSecretsStrict = async (): Promise<"ok" | "aborted" | "error"> => {
        if (turnController.signal.aborted || req.signal.aborted || disposed) return "aborted";
        let p: Promise<string[]>;
        try {
          p = Promise.resolve(config.secrets.allValues());
        } catch (err) {
          p = Promise.reject(err);
        }
        const raced = await raceAbort(p, turnController.signal);
        if (raced.aborted || turnController.signal.aborted || req.signal.aborted || disposed) {
          return "aborted";
        }
        if (!raced.ok || !Array.isArray(raced.value)) {
          return "error";
        }
        for (const entry of raced.value) {
          if (typeof entry !== "string") {
            return "error";
          }
        }
        recordActiveSecrets(raced.value);
        return "ok";
      };
      type SyncAllValuesRead =
        | { kind: "array"; values: readonly string[] }
        | { kind: "deferred"; promise: Promise<unknown> }
        | { kind: "error" };

      const attachDeferredRejectionSink = (promise: Promise<unknown>): void => {
        // R38-02 (A1 #2 + A2 #2): register a handled rejection sink on ANY allValues() Promise BEFORE
        // abort/dispose arbitration or early returns so a sync kill returning a later-rejecting Promise
        // cannot surface as an unhandledRejection in the host.
        promise.catch(() => {});
      };

      const isConcreteSecretVersion = (v: unknown): v is string | number =>
        (typeof v === "string" && v.length > 0) || (typeof v === "number" && Number.isFinite(v));

      const readProviderVersionSync = ():
        | { ok: true; hasVersion: true; value: string | number }
        | { ok: true; hasVersion: false; value: undefined }
        | { ok: false } => {
        try {
          const providerObj = config.secrets as unknown as {
            version?: unknown;
            epoch?: unknown;
            getVersion?: () => unknown;
          };
          if (typeof providerObj.getVersion === "function") {
            const v = providerObj.getVersion();
            if (
              v !== null &&
              typeof v === "object" &&
              typeof (v as { then?: unknown }).then === "function"
            ) {
              attachDeferredRejectionSink(Promise.resolve(v as Promise<unknown>));
              return { ok: false };
            }
            // undefined/null is absent. A later concrete read is a promotion, not an unreadable version.
            if (v === undefined || v === null) {
              return { ok: true, hasVersion: false, value: undefined };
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

      const providerVersionMatches = (
        sanitized: string | number | null | undefined,
      ): boolean => {
        const rotatableNoSnap =
          config.secrets.rotatable === true &&
          typeof (config.secrets as { snapshotSync?: unknown }).snapshotSync !== "function";
        // Fixed providers with no bound version keep the historical short-circuit.
        // Rotatable providers must still observe a version that appears after sanitization.
        if ((sanitized === null || sanitized === undefined) && !rotatableNoSnap) return true;
        const live = readProviderVersionSync();
        if (!live.ok) return false;
        if (!rotatableNoSnap) {
          if (!live.hasVersion) return true;
          return secretVersionsMatch(sanitized, live.value);
        }
        return secretVersionsMatch(sanitized, live.hasVersion ? live.value : undefined);
      };

      const normalizeAllValuesLive = (live: unknown): SyncAllValuesRead => {
        if (
          live !== null &&
          typeof live === "object" &&
          typeof (live as { then?: unknown }).then === "function"
        ) {
          // R33-03 (A1 #2 + A2 #2): keep the EXACT Promise returned by allValues() so the caller can
          // await it under raceAbort. Never swallow its rejection and issue a second read.
          const exact = Promise.resolve(live as Promise<unknown>);
          attachDeferredRejectionSink(exact);
          return { kind: "deferred", promise: exact };
        }
        if (!Array.isArray(live)) return { kind: "error" };
        for (const entry of live) {
          if (typeof entry !== "string") return { kind: "error" };
        }
        return { kind: "array", values: live };
      };

      // R33-03: Await the exact in-flight allValues() Promise; fail closed on rejection / non-strings.
      const awaitDeferredSnapshot = async (
        promise: Promise<unknown>,
      ): Promise<"ok" | "aborted" | "error"> => {
        const raced = await raceAbort(promise, turnController.signal);
        if (raced.aborted || turnController.signal.aborted || req.signal.aborted || disposed) {
          return "aborted";
        }
        if (!raced.ok || !Array.isArray(raced.value)) return "error";
        for (const entry of raced.value) {
          if (typeof entry !== "string") return "error";
        }
        recordActiveSecrets(raced.value);
        return "ok";
      };

      const readSyncAllValuesSnapshot = (): SyncAllValuesRead => {
        try {
          return normalizeAllValuesLive(config.secrets.allValues());
        } catch {
          return { kind: "error" };
        }
      };

      const recordUnknownSecretsFromSnapshot = (values: readonly string[]): boolean => {
        let added = false;
        for (const entry of values) {
          if (entry.length === 0) continue;
          if (!activeSecrets.has(entry)) {
            if (recordActiveSecrets([entry])) {
              added = true;
            }
          }
        }
        return added;
      };

      const isPreDeliveryGateOpen = (gateNow: number): boolean => {
        if (
          clockFailed ||
          internalFailed ||
          abortReason !== null ||
          turnController.signal.aborted ||
          req.signal.aborted ||
          disposed
        ) {
          return false;
        }
        if (deadlineAt !== null && gateNow >= deadlineAt) {
          abortTurn("turn_timeout");
          return false;
        }
        return true;
      };

      const isPreDeliveryAbortGateOpen = (): boolean => {
        if (
          clockFailed ||
          internalFailed ||
          abortReason !== null ||
          turnController.signal.aborted ||
          req.signal.aborted ||
          disposed
        ) {
          return false;
        }
        return true;
      };
      const sampleMonotonicClockForEmit = (): number | null => {
        if (settleCallerOrEffective()) return null;
        try {
          const now = clock.now();
          if (settleCallerOrEffective()) return null;
          if (typeof now !== "number" || !Number.isFinite(now)) {
            if (settleCallerOrEffective()) return null;
            clockFailed = true;
            markAdapterInternalError();
            return null;
          }
          tightenEffectiveFromSample(now);
          if (settleCallerOrEffective()) return null;
          return now;
        } catch {
          if (settleCallerOrEffective()) return null;
          clockFailed = true;
          markAdapterInternalError();
          return null;
        }
      };
      // R33-02 (A1 #1 + A2 #1): Confirm the live secret snapshot STRICTLY AFTER the delivery clock
      // sample, with zero `clock.now()` calls between this confirmation and `onEvent` / `TurnResult`.
      // A credential rotated during the delivery sample bumps the epoch -> "changed" so the bounded
      // loop re-sanitizes against the new set instead of delivering content verified against the old one.
      const confirmSecretsAfterDeliverySample = async (): Promise<
        "unchanged-sync" | "unchanged-async" | "changed" | "aborted" | "error"
      > => {
        const prevEpoch = activeSecretsEpoch;
        const snap = readSyncAllValuesSnapshot();
        if (snap.kind === "error") return "error";
        if (snap.kind === "deferred") {
          const res = await awaitDeferredSnapshot(snap.promise);
          if (res === "aborted") return "aborted";
          if (res === "error") return "error";
          return activeSecretsEpoch === prevEpoch ? "unchanged-async" : "changed";
        }
        if (recordUnknownSecretsFromSnapshot(snap.values)) return "changed";
        return "unchanged-sync";
      };
      const history: StepHistoryRecord[] = [];
      // R29-03 (A1 C3 + A2 C3 + A2 Imp #1): Each tool call's `c5ReplayPayload` is strictly bounded
      // at <= 128 KiB JSON-serialized bytes at creation time in `tools.ts` (strict per-turn heap cap below).
      let turnReplayRetainedBytes = 0;
      // Once `tool_returned` has been emitted, drop duplicate wrapped `c5ResultText` while keeping
      // every call's full `<= 16 KiB` replay payload 100% intact across all turn steps (zero lossy
      // retro-compaction of earlier tool results, `get_goal.evidence`, or `task_result.artifacts`).
      const releaseDuplicateResultText = (rec: RecordedCall): void => {
        if (rec.c5ReplayPayload !== undefined) {
          rec.c5ResultText = "";
        }
      };
      let logicalStep = 0;
      let attemptsCount = 0;
      let capAttemptsCount = 0;
      const activeStepRef: { promise: Promise<unknown> | null } = { promise: null };
      let usageFrozen = false;
      let capturedDecision: Decision | null = null;
      let capturedDecisionMeta: {
        toolName: DecisionToolName;
        rawArgs: unknown;
        secretsEpoch: number;
        providerVersion?: string | number | null;
      } | null = null;
      let sawRefusedDecision = false;
      let lastInvalidArgsPreview: string | null = null;
      let lastInvalidArgsMeta: {
        toolName: string;
        rawArgs: unknown;
        secretsEpoch: number;
        providerVersion?: string | number | null;
      } | null = null;
      let terminalFailure: {
        failure: TurnFailureKind;
        detail: TurnFailureDetail;
        invalid_args_preview: string | null;
      } | null = null;

      let activeToolSet = new Set<string>();
      let preparedPayload: Omit<LLMRequestPayload, "max_tokens"> | null = null;
      let currentStepRawCalls: Array<{ id: string; name: string; raw_arguments: unknown }> = [];
      let currentStepRecords: RecordedCall[] = [];
      let currentBatchFatal: "raw_args_unavailable" | "multiple_decisions" | null = null;

      const makeSanitizeOpts = (): AsyncSanitizeOptions => ({
        signal: turnController.signal,
        clock,
        ...(deadlineAt !== null ? { deadlineAt } : {}),
      });

      const handleSanitizeError = (err: unknown): void => {
        if (err instanceof SanitizationClockError) {
          clockFailed = true;
          markAdapterInternalError();
          return;
        }
        if (checkDeadlineExpired()) return;
        if (clockFailed) {
          markAdapterInternalError();
          return;
        }
        if (abortReason !== null) return;
        if (turnController.signal.aborted || req.signal.aborted) {
          abortTurn(
            parseAbortReason(
              turnController.signal.aborted ? turnController.signal.reason : req.signal.reason,
            ),
          );
          return;
        }
        if (disposed) {
          abortTurn("shutdown");
          return;
        }
        if (err instanceof ReasoningAbortError) {
          abortTurn("turn_timeout");
          return;
        }
        // R27-02 (A1 Imp #2) + R34-03: map non-cancellation internal sanitization failures to
        // `adapter_internal_error` (outranking any prior invalid_decision) instead of misclassifying
        // them as `turn_timeout` when AbortSignal is not aborted and deadline has not expired.
        markAdapterInternalError();
      };

      const isTurnStopped = (): boolean =>
        clockFailed ||
        internalFailed ||
        abortReason !== null ||
        turnController.signal.aborted ||
        req.signal.aborted ||
        disposed;

      const markAdapterInternalError = (): void => {
        internalFailed = true;
        // R33-04 (A1 #4): a delivery/secret adapter fault outranks a pre-recorded model-parameter
        // rejection (multiple_decisions / invalid_arguments / raw_args_unavailable) so the R31
        // adapter_error -> stopped(internal_error) chain is never masked. Abort (abortReason) is
        // arbitrated separately and still takes highest priority at delivery.
        if (terminalFailure === null || terminalFailure.failure === "invalid_decision") {
          terminalFailure = {
            failure: "llm_unavailable",
            detail: "adapter_internal_error",
            invalid_args_preview: null,
          };
        }
      };

      // R35-01 (A1 #1 + A2 #1 + A1 #2 + A2 #2): ONE bracketed convergence pattern closes BOTH the
      // post-clock secret-rotation direction AND the slow-sync/async deadline-crossing direction:
      //   t0 (gate) -> snap0 -> t1 (gate) + capture monoAtT1 -> snap1 -> trusted monotonic elapsed check
      // with ZERO clock.now() calls after snap1, so no clock call can rotate a secret unverified and a
      // slow final snapshot read (sync busy-wait or async await) that crosses deadlineAt while the timer
      // is still blocked is stopped via `t1 + (performance.now() - monoAtT1) >= deadlineAt`. A fully
      // synchronous bracket proves the fixed point immediately; an async bracket requires two consecutive
      // unchanged full brackets plus remaining headroom (never short-circuit on the first pass). A
      // turn-level trusted-monotonic guard additionally stops real-time CPU/sync stalls before delivery.
      // The returned `atMs` is the post-snap0 sample the sink 2s budget must be measured from.
      type DeliveryFixedPoint =
        | { status: "deliver"; atMs: number; monoAtMs: number }
        | { status: "changed" }
        | { status: "stopped" };

      const deliveryDeadlineCrossed = (clockMs: number, monoAtClockMs: number): boolean => {
        if (deadlineAt === null) return false;
        const monoElapsed = Math.max(0, performance.now() - monoAtClockMs);
        if (clockMs + monoElapsed >= deadlineAt) {
          abortTurn("turn_timeout");
          return true;
        }
        if (turnMonoElapsedCrossed()) {
          abortTurn("turn_timeout");
          return true;
        }
        return false;
      };
      const outerHostDeadlineCrossed = (): boolean =>
        turnHostDeadlineMs !== null && performance.now() >= turnHostDeadlineMs;
      const turnMonoElapsedCrossed = (): boolean => {
        if (effectiveTurnDeadlineMs !== null && performance.now() >= effectiveTurnDeadlineMs) return true;
        if (outerHostDeadlineCrossed()) return true;
        if (deadlineAt === null || turnClockStartMs === null || turnMonoStartMs === null) return false;
        return turnClockStartMs + Math.max(0, performance.now() - turnMonoStartMs) >= deadlineAt;
      };
      const confirmDeliveryFixedPoint = async (): Promise<DeliveryFixedPoint> => {
        let consecutiveUnchanged = 0;
        for (let pass = 0; pass < MAX_SECRET_CONVERGENCE_PASSES; pass += 1) {
          const t0 = sampleMonotonicClockForEmit();
          if (t0 === null || !isPreDeliveryGateOpen(t0)) return { status: "stopped" };
          const snap0 = await confirmSecretsAfterDeliverySample();
          if (snap0 === "aborted" || isTurnStopped()) return { status: "stopped" };
          if (snap0 === "error") {
            markAdapterInternalError();
            return { status: "stopped" };
          }
          if (snap0 === "changed") return { status: "changed" };
          // t1 catches ANY slow snap0 (sync or async) that crossed deadlineAt; capture the trusted
          // monotonic anchor immediately so the snap1 read below is bounded by real elapsed time.
          const t1 = sampleMonotonicClockForEmit();
          const monoAtT1 = performance.now();
          if (t1 === null || !isPreDeliveryGateOpen(t1)) return { status: "stopped" };
          // snap1 is the FINAL secret verification: zero clock.now() calls execute after it, so a secret
          // rotated inside t1 is re-sanitized ("changed") rather than delivered against the stale set.
          const snap1 = await confirmSecretsAfterDeliverySample();
          if (snap1 === "aborted" || isTurnStopped()) return { status: "stopped" };
          if (snap1 === "error") {
            markAdapterInternalError();
            return { status: "stopped" };
          }
          if (snap1 === "changed") return { status: "changed" };
          const monoElapsed = Math.max(0, performance.now() - monoAtT1);
          if (deadlineAt !== null && t1 + monoElapsed >= deadlineAt) {
            abortTurn("turn_timeout");
            return { status: "stopped" };
          }
          if (!isPreDeliveryAbortGateOpen()) return { status: "stopped" };
          if (turnMonoElapsedCrossed()) {
            abortTurn("turn_timeout");
            return { status: "stopped" };
          }
          if (snap0 === "unchanged-sync" && snap1 === "unchanged-sync") {
            return { status: "deliver", atMs: t1, monoAtMs: monoAtT1 };
          }
          consecutiveUnchanged += 1;
          const headroomOk = deadlineAt === null || t1 === t0 || t1 + (t1 - t0) < deadlineAt;
          if (consecutiveUnchanged >= 2 && headroomOk) {
            return { status: "deliver", atMs: t1, monoAtMs: monoAtT1 };
          }
        }
        // Clock and async secrets never stabilized within the bounded passes: fail closed (0 deliveries).
        markAdapterInternalError();
        return { status: "stopped" };
      };

      // R42-01 (A1 #1 + A2 #1): the synchronous delivery frame binds sanitization to snapshotSync()
      // (and to a concrete version, when the caller already proved it matches). A rotation that
      // allValues() already resolved past — visible only on the sync snapshot — re-sanitizes.
      // An unreadable snapshot/version refuses. No extra allValues() read.
      const applySnapshotSyncDeliveryGuard = (
        boundVersion: string | number | null | undefined,
      ): "deliver" | "changed" | "stopped" => {
        const coherence = assessFinalDeliverySecretCoherence(
          config.secrets,
          boundVersion,
          getActiveKnown(),
        );
        if (coherence.kind === "refuse") {
          markAdapterInternalError();
          return "stopped";
        }
        if (coherence.kind === "resanitize") {
          recordUnknownSecretsFromSnapshot(coherence.values);
          return "changed";
        }
        return "deliver";
      };

      // R38-01 (A1 #1 + A2 #1): PURELY SYNCHRONOUS (zero await, zero clock.now()) final secret commit
      // check executed in the SAME frame as the actual onEvent / TurnResult delivery. An `async` wrapper
      // around this sync path would re-introduce a microtask window between confirmation and delivery;
      // deferred sources use `finalDeferredSecretCommitCheck` and then re-enter this sync boundary.
      // R39-03 (A1 #3 + A2 #3): the sync commit check consumes the EXACT snapshot the caller already
      // obtained (never a second read). A deferred snapshot handed to the sync boundary is NEVER
      // trusted against the stale local epoch — it fails closed to re-sanitization ("changed"); the
      // caller must route deferred sources through finalDeferredSecretCommitCheck and await them.
      const finalSyncSecretCommitCheck = (
        snap: SyncAllValuesRead,
        sanitizedAgainstEpoch: number,
        sanitizedProviderVersion?: string | number | null,
      ): "deliver" | "changed" | "stopped" => {
        if (isTurnStopped() || !isPreDeliveryAbortGateOpen()) return "stopped";
        if (turnMonoElapsedCrossed()) {
          abortTurn("turn_timeout");
          return "stopped";
        }
        // R37-01 (A1 #1 + A2 #1): re-arbitrate kill/dispose AFTER the read, before any deliver verdict.
        if (isTurnStopped() || !isPreDeliveryAbortGateOpen()) return "stopped";
        if (snap.kind === "error") {
          markAdapterInternalError();
          return "stopped";
        }
        if (snap.kind === "deferred") {
          return "changed";
        }
        recordUnknownSecretsFromSnapshot(snap.values);
        if (isTurnStopped() || !isPreDeliveryAbortGateOpen()) return "stopped";
        if (turnMonoElapsedCrossed()) {
          abortTurn("turn_timeout");
          return "stopped";
        }
        if (!providerVersionMatches(sanitizedProviderVersion)) {
          return "changed";
        }
        if (activeSecretsEpoch !== sanitizedAgainstEpoch) return "changed";
        return applySnapshotSyncDeliveryGuard(sanitizedProviderVersion);
      };

      const finalDeferredSecretCommitCheck = async (
        sanitizedAgainstEpoch: number,
        promise: Promise<unknown>,
        sanitizedProviderVersion?: string | number | null,
      ): Promise<"deliver" | "changed" | "stopped"> => {
        attachDeferredRejectionSink(promise);
        if (isTurnStopped() || !isPreDeliveryAbortGateOpen()) return "stopped";
        if (turnMonoElapsedCrossed()) {
          abortTurn("turn_timeout");
          return "stopped";
        }
        const res = await awaitDeferredSnapshot(promise);
        if (res === "aborted" || isTurnStopped() || !isPreDeliveryAbortGateOpen()) return "stopped";
        if (res === "error") {
          markAdapterInternalError();
          return "stopped";
        }
        if (turnMonoElapsedCrossed()) {
          abortTurn("turn_timeout");
          return "stopped";
        }
        // R39-03: bind delivery to the EXACT awaited snapshot (its secrets are now recorded). A new
        // secret present only in this Promise bumped the epoch -> re-sanitize; verify the authoritative
        // provider version right at delivery. Never deliver against the stale pre-await epoch.
        if (activeSecretsEpoch !== sanitizedAgainstEpoch) return "changed";
        if (!providerVersionMatches(sanitizedProviderVersion)) return "changed";
        if (isTurnStopped() || !isPreDeliveryAbortGateOpen()) return "stopped";
        return "deliver";
      };

      // R40-03 (A1 #3 + A2 #3): the deferred commit helper confirms the credential version INSIDE its
      // async body; the caller resumes one microtask later, so a version changed in that gap must be
      // re-checked SYNCHRONOUSLY in the exact delivery frame (the same turn that invokes onEvent or
      // returns the Decision / failure preview). Epoch binding and abort status are re-arbitrated here
      // too; a sync-capable source is additionally re-read so an unversioned rotation published in the
      // gap is observed, while a deferred re-read stays bound to the exact awaited snapshot (R39-03)
      // plus version/epoch equality. R43-01: a re-read that comes back as a synchronous array takes
      // the same snapshotSync()/version guard as the resolved-Promise path. "changed" re-sanitizes
      // via the caller's bounded loop.
      const reverifyDeferredCommitSync = (
        sanitizedAgainstEpoch: number,
        sanitizedProviderVersion?: string | number | null,
      ): "deliver" | "changed" | "stopped" | { deferred: Promise<unknown> } => {
        if (isTurnStopped() || !isPreDeliveryAbortGateOpen()) return "stopped";
        if (turnMonoElapsedCrossed()) {
          abortTurn("turn_timeout");
          return "stopped";
        }
        if (activeSecretsEpoch !== sanitizedAgainstEpoch) return "changed";
        if (!providerVersionMatches(sanitizedProviderVersion)) return "changed";
        const snap = readSyncAllValuesSnapshot();
        if (snap.kind === "error") {
          markAdapterInternalError();
          return "stopped";
        }
        if (snap.kind === "array") {
          recordUnknownSecretsFromSnapshot(snap.values);
          if (isTurnStopped() || !isPreDeliveryAbortGateOpen()) return "stopped";
          if (turnMonoElapsedCrossed()) {
            abortTurn("turn_timeout");
            return "stopped";
          }
          if (activeSecretsEpoch !== sanitizedAgainstEpoch) return "changed";
          if (!providerVersionMatches(sanitizedProviderVersion)) return "changed";
          // R43-01: a sync-array re-read is the same delivery frame as a resolved Promise re-read.
          // Both must bind snapshotSync()/version before onEvent, Decision, or the failure preview.
          return applySnapshotSyncDeliveryGuard(sanitizedProviderVersion);
        }
        // R41-01 (A2 #1): a deferred delivery re-read is NOT confirmable in this sync frame. Hand the
        // EXACT Promise back so the caller resolves it cleanly (a rotation bumps the epoch -> re-sanitize;
        // a rejection / non-string fails closed) and then re-confirms synchronously at the delivery frame.
        // Never deliver against an unconfirmed re-read snapshot.
        return { deferred: snap.promise };
      };

      // R41-01 (A2 #1): resolve the deferred delivery re-read Promise cleanly and bind its snapshot.
      // Mirrors finalDeferredSecretCommitCheck: await the EXACT Promise (never drop & re-read), record its
      // secrets, and re-arbitrate abort / deadline / epoch / version after the await resumes.
      const resolveDeferredReverifyCommit = async (
        promise: Promise<unknown>,
        sanitizedAgainstEpoch: number,
        sanitizedProviderVersion?: string | number | null,
      ): Promise<"deliver" | "changed" | "stopped"> => {
        attachDeferredRejectionSink(promise);
        if (isTurnStopped() || !isPreDeliveryAbortGateOpen()) return "stopped";
        if (turnMonoElapsedCrossed()) {
          abortTurn("turn_timeout");
          return "stopped";
        }
        const res = await awaitDeferredSnapshot(promise);
        if (res === "aborted" || isTurnStopped() || !isPreDeliveryAbortGateOpen()) return "stopped";
        if (res === "error") {
          markAdapterInternalError();
          return "stopped";
        }
        if (turnMonoElapsedCrossed()) {
          abortTurn("turn_timeout");
          return "stopped";
        }
        if (activeSecretsEpoch !== sanitizedAgainstEpoch) return "changed";
        if (!providerVersionMatches(sanitizedProviderVersion)) return "changed";
        return "deliver";
      };

      // R41-01 (A2 #1): final synchronous confirmation in the EXACT delivery frame after the deferred
      // re-read await resumes. ZERO allValues() re-read here (the sync-capable source was already re-read
      // by reverifyDeferredCommitSync; an async-only source is bound to the awaited snapshot + epoch +
      // version), so the read count is unchanged. Catches a rotation published in the microtask gap
      // between the await resume and delivery via the epoch / version equality re-check.
      // R42-01: that awaited array is not a synchronous proof when snapshotSync() exists and no version
      // was bound. Read the sync snapshot in THIS frame (still zero allValues() reads).
      const finalSyncDeliveryRecheck = (
        sanitizedAgainstEpoch: number,
        sanitizedProviderVersion?: string | number | null,
      ): "deliver" | "changed" | "stopped" => {
        if (isTurnStopped() || !isPreDeliveryAbortGateOpen()) return "stopped";
        if (turnMonoElapsedCrossed()) {
          abortTurn("turn_timeout");
          return "stopped";
        }
        if (activeSecretsEpoch !== sanitizedAgainstEpoch) return "changed";
        if (!providerVersionMatches(sanitizedProviderVersion)) return "changed";
        return applySnapshotSyncDeliveryGuard(sanitizedProviderVersion);
      };

      // R29-01 (A1 C1 + A2 C1): Bounded SecretProvider snapshot convergence helper.
      // Refreshes SecretProvider (unless caller already refreshed immediately prior), runs async
      // sanitization/validation, and re-reads SecretProvider immediately before delivering output
      // to onEvent or C4. Retries up to MAX_SECRET_CONVERGENCE_PASSES on snapshot change and fails
      // closed if refresh fails or does not converge.
      const runWithSecretConvergence = async <T>(
        render: (known: readonly string[], epoch: number) => Promise<T>,
        opts?: { skipInitialRefresh?: boolean },
      ): Promise<
        | { status: "ok"; value: T; epoch: number; known: readonly string[]; providerVersion: string | number | null }
        | { status: "stopped" }
        | { status: "error" }
      > => {
        const captureProviderVersion = (): string | number | null => {
          const v = readProviderVersionSync();
          if (v.ok && v.hasVersion) return v.value;
          return null;
        };
        if (opts?.skipInitialRefresh !== true) {
          const initRefresh = await refreshActiveSecretsStrict();
          if (initRefresh === "aborted" || checkDeadlineExpired() || isTurnStopped()) {
            return { status: "stopped" };
          }
          if (initRefresh === "error") {
            return { status: "error" };
          }
        }
        for (let pass = 0; pass < MAX_SECRET_CONVERGENCE_PASSES; pass += 1) {
          const beforeEpoch = activeSecretsEpoch;
          const snapshotKnown = getActiveKnown();
          let value: T;
          try {
            value = await render(snapshotKnown, beforeEpoch);
          } catch (err) {
            handleSanitizeError(err);
            return { status: "stopped" };
          }
          if (checkDeadlineExpired() || isTurnStopped()) {
            return { status: "stopped" };
          }
          const postRefresh = await refreshActiveSecretsStrict();
          if (postRefresh === "aborted" || checkDeadlineExpired() || isTurnStopped()) {
            return { status: "stopped" };
          }
          if (postRefresh === "error") {
            return { status: "error" };
          }
          if (activeSecretsEpoch === beforeEpoch) {
            const postSync = readSyncAllValuesSnapshot();
            if (postSync.kind === "error") {
              return { status: "error" };
            }
            if (postSync.kind === "deferred") {
              // R33-03: await the exact deferred Promise instead of dropping it and re-calling.
              const res = await awaitDeferredSnapshot(postSync.promise);
              if (res === "aborted" || checkDeadlineExpired() || isTurnStopped()) {
                return { status: "stopped" };
              }
              if (res === "error") {
                return { status: "error" };
              }
              if (activeSecretsEpoch !== beforeEpoch) {
                continue;
              }
              return {
                status: "ok",
                value,
                epoch: beforeEpoch,
                known: snapshotKnown,
                providerVersion: captureProviderVersion(),
              };
            }
            if (recordUnknownSecretsFromSnapshot(postSync.values)) {
              continue;
            }
            return {
              status: "ok",
              value,
              epoch: beforeEpoch,
              known: snapshotKnown,
              providerVersion: captureProviderVersion(),
            };
          }
        }
        return { status: "error" };
      };

      const verifyCapturedDecisionForDelivery = async (): Promise<void> => {
        if (capturedDecision === null || capturedDecisionMeta === null) return;
        const meta = capturedDecisionMeta;
        const verified = await runWithSecretConvergence(async (known, epoch) => {
          if (meta.secretsEpoch === epoch && capturedDecision !== null) {
            if (!valueContainsSensitiveMaterial(capturedDecision, known)) {
              return { ok: true as const, decision: capturedDecision };
            }
          }
          const reValidated = await validateDecisionCallAsync(
            meta.toolName,
            meta.rawArgs,
            known,
            makeSanitizeOpts(),
          );
          if (!reValidated.ok) {
            return { ok: false as const, reason: "invalid" as const };
          }
          if (valueContainsSensitiveMaterial(reValidated.decision, known)) {
            return { ok: false as const, reason: "tainted" as const };
          }
          return { ok: true as const, decision: reValidated.decision };
        });

        if (verified.status === "stopped") {
          capturedDecision = null;
          capturedDecisionMeta = null;
          return;
        }
        if (verified.status === "error") {
          capturedDecision = null;
          capturedDecisionMeta = null;
          markAdapterInternalError();
          return;
        }
        if (!verified.value.ok) {
          capturedDecision = null;
          capturedDecisionMeta = null;
          if (verified.value.reason === "invalid") {
            sawRefusedDecision = true;
            lastInvalidArgsMeta = {
              toolName: meta.toolName,
              rawArgs: meta.rawArgs,
              secretsEpoch: -1,
            };
            const previewRes = await runWithSecretConvergence((known) =>
              formatInvalidArgsPreviewAsync(meta.toolName, meta.rawArgs, known, makeSanitizeOpts()),
            );
            if (previewRes.status === "ok") {
              lastInvalidArgsPreview = previewRes.value;
              lastInvalidArgsMeta.secretsEpoch = previewRes.epoch;
            } else if (previewRes.status === "error") {
              lastInvalidArgsPreview = null;
              markAdapterInternalError();
            }
          } else {
            markAdapterInternalError();
          }
          return;
        }
        capturedDecision = verified.value.decision;
        capturedDecisionMeta = {
          ...meta,
          secretsEpoch: verified.epoch,
          providerVersion: verified.providerVersion,
        };
      };

      const verifyInvalidArgsPreviewForDelivery = async (): Promise<void> => {
        if (!sawRefusedDecision || lastInvalidArgsMeta === null) return;
        const meta = lastInvalidArgsMeta;
        const verified = await runWithSecretConvergence(async (known, epoch) => {
          if (
            meta.secretsEpoch === epoch &&
            lastInvalidArgsPreview !== null &&
            !valueContainsSensitiveMaterial(lastInvalidArgsPreview, known)
          ) {
            return lastInvalidArgsPreview;
          }
          return formatInvalidArgsPreviewAsync(
            meta.toolName,
            meta.rawArgs,
            known,
            makeSanitizeOpts(),
          );
        });
        if (verified.status === "ok") {
          lastInvalidArgsPreview = verified.value;
          lastInvalidArgsMeta = {
            ...meta,
            secretsEpoch: verified.epoch,
            providerVersion: verified.providerVersion,
          };
        } else if (verified.status === "error") {
          lastInvalidArgsPreview = null;
          markAdapterInternalError();
        }
      };

      // R40-05 (A1 #5 + A1/A2 Important): a recoverable "changed" final-commit verdict is propagated
      // to the caller's bounded sanitization loop (re-sanitize and deliver within budget) instead of
      // collapsing into a false delivery that the caller records as adapter_internal_error. Only
      // abort, deadline, or an unconfirmable snapshot fail closed.
      const emitEvent = async (
        event: TurnEvent,
        deliveryGate?: { clockMs: number; monoAtClockMs: number },
        secretCommit?: { epoch: number; providerVersion: string | number | null },
      ): Promise<boolean | "changed"> => {
        if (clockFailed || internalFailed || abortReason !== null || turnController.signal.aborted) {
          return false;
        }
        const sampleMonotonicClock = (): number | null => sampleMonotonicClockForEmit();

        if (deliveryGate !== undefined && deliveryDeadlineCrossed(deliveryGate.clockMs, deliveryGate.monoAtClockMs)) {
          return false;
        }
        // R31-02: Zero `clock.now()` between stable secret convergence and `onEvent`; re-check abort only.
        if (
          clockFailed ||
          abortReason !== null ||
          turnController.signal.aborted ||
          req.signal.aborted ||
          disposed
        ) {
          return false;
        }
        const sinkController = new AbortController();
        const onTurnAbort = (): void => {
          sinkController.abort(abortReason ?? "shutdown");
        };
        // R54-01: propagation-resistant forwarding into the event-sink controller.
        const turnAbortSubscription = addAbortListener(turnController.signal, onTurnAbort);
        if (abortReason !== null || turnController.signal.aborted || req.signal.aborted || disposed) {
          onTurnAbort();
          turnAbortSubscription[Symbol.dispose]();
          return false;
        }
        let timedOut = false;
        let sinkStartMs = 0;
        let monoAtSinkStartSample = 0;
        let monoAtOnEventCall: number | null = null;
        // R42-02: host time captured in the onEvent settlement microtask, before any injected clock read.
        let hostAtSinkSettle: number | null = null;
        // R44-03: set only when req.onEvent itself rejected, before the outer catch reads the clock.
        let onEventRejected = false;
        // A post-settlement now() slower than both the callback and a pure read owns its jump.
        // Sub-millisecond reads still report an advance committed inside onEvent.
        const PURE_CLOCK_READ_MS = 1;
        let sinkTimer: ReturnType<typeof setTimeout> | undefined;

        const latchSink = (
          reason: "turn_timeout" | "event_sink_timeout" | "event_sink_failed",
        ): void => {
          if (!sinkController.signal.aborted) sinkController.abort(reason);
          abortTurn(reason);
        };

        // Shared settlement for resolve, sync throw, and async reject.
        // Caller abort, then the host turn deadline, are checked before clock.now() and again
        // immediately after it returns or throws. A sample that blocks past the host deadline
        // and then throws, returns NaN, or returns a stale pre-deadline number is turn_timeout.
        // A fast rejection that is still inside the turn deadline latches event_sink_failed
        // without letting a throwing or NaN clock become adapter_internal_error.
        const adjudicateOnEventSettlement = (): "stop" | "deliver" => {
          const hostSinceCall =
            monoAtOnEventCall !== null && hostAtSinkSettle !== null
              ? Math.max(0, hostAtSinkSettle - monoAtOnEventCall)
              : 0;
          const callerSettled = (): boolean =>
            abortReason !== null ||
            turnController.signal.aborted ||
            req.signal.aborted ||
            disposed;
          if (callerSettled()) return "stop";
          if (turnMonoElapsedCrossed()) {
            latchSink("turn_timeout");
            return "stop";
          }
          const monoBeforeEndSample = performance.now();
          let endNow: number | null = null;
          try {
            const now = clock.now();
            if (typeof now === "number" && Number.isFinite(now)) endNow = now;
          } catch {
            endNow = null;
          }
          const clockReadWallMs = Math.max(0, performance.now() - monoBeforeEndSample);
          // R46-03: the timer cannot run while clock.now() is blocked. Re-adjudicate before
          // any sink-failure or deliver latch.
          if (callerSettled()) return "stop";
          if (turnMonoElapsedCrossed()) {
            latchSink("turn_timeout");
            return "stop";
          }
          if (endNow !== null && deadlineAt !== null && endNow >= deadlineAt) {
            latchSink("turn_timeout");
            return "stop";
          }
          // R47-03: the 2s sink budget stays on hostAtSinkSettle (callback settlement only).
          // The turn deadline also charges host time spent inside THIS post-settlement read,
          // on both the return and the throw. A stale or thrown sample must not hide a
          // last-injected-sample projection that has already crossed deadlineAt while the
          // absolute host deadline still has time left.
          const projectedTurnNow =
            sinkStartMs + Math.max(0, performance.now() - monoAtSinkStartSample);
          if (deadlineAt !== null && projectedTurnNow >= deadlineAt) {
            latchSink("turn_timeout");
            return "stop";
          }
          if (timedOut || hostSinceCall >= eventTimeoutMs) {
            latchSink("event_sink_timeout");
            return "stop";
          }
          if (onEventRejected) {
            latchSink("event_sink_failed");
            return "stop";
          }
          if (endNow === null) {
            clockFailed = true;
            markAdapterInternalError();
            return "stop";
          }
          const preCallHostElapsed =
            monoAtOnEventCall !== null
              ? Math.max(0, monoAtOnEventCall - monoAtSinkStartSample)
              : 0;
          const injectedAdvance = Math.max(0, endNow - sinkStartMs - preCallHostElapsed);
          const sampleOwnsJump = clockReadWallMs > Math.max(hostSinceCall, PURE_CLOCK_READ_MS);
          const injectedSinkMs = sampleOwnsJump ? 0 : injectedAdvance;
          if (injectedSinkMs >= eventTimeoutMs) {
            latchSink("event_sink_timeout");
            return "stop";
          }
          return "deliver";
        };

        try {
          // R38-03 (A1 #3 + C5-TURN-04b): the sink-start sample is taken after the heavy convergence
          // fixed point. R39-01 (A1 #2 + A2 #1): this is the LAST injectable clock.now() before
          // delivery — the final secret confirmation below runs AFTER it, and zero clock.now() calls
          // execute between that confirmation and req.onEvent. R40-04 (A1 #4 + A2 #4): the trusted
          // host anchor is captured BEFORE the sample so the sample's own duration is charged, the
          // turn deadline right before req.onEvent is adjudicated from THIS latest sample plus host
          // elapsed (never the older fp anchor alone), and the 2s single-onEvent budget is measured
          // from the actual call point (pre-call confirmation time is subtracted from the injected
          // post-event delta; the wall timer already starts at the call).
          monoAtSinkStartSample = performance.now();
          const sinkStartSample = sampleMonotonicClock();
          if (sinkStartSample === null) {
            return false;
          }
          sinkStartMs = sinkStartSample;
          if (deadlineAt !== null && sinkStartMs >= deadlineAt) {
            abortTurn("turn_timeout");
            return false;
          }
          // A kill / dispose / caller signal settled INSIDE clock.now() outranks the event delivery.
          if (
            abortReason !== null ||
            turnController.signal.aborted ||
            req.signal.aborted ||
            disposed
          ) {
            return false;
          }
          // R39-01 + R39-03: final secret confirmation AFTER the clock sample (gated secret-bearing
          // deliveries only), consuming the EXACT post-sample snapshot. A secret rotated inside
          // clock.now() bumps the epoch / fails the version match -> fail closed (0 leak). A deferred
          // snapshot is awaited & bound (never trusted against the stale epoch); rejection fails closed.
          if (secretCommit !== undefined) {
            const sinkSnap = readSyncAllValuesSnapshot();
            let verdict: "deliver" | "changed" | "stopped";
            if (sinkSnap.kind === "deferred") {
              verdict = await finalDeferredSecretCommitCheck(
                secretCommit.epoch,
                sinkSnap.promise,
                secretCommit.providerVersion,
              );
              // R40-03: re-verify in the exact sync frame that calls req.onEvent below.
              if (verdict === "deliver") {
                // R41-01: resolve a deferred delivery re-read cleanly, then re-confirm synchronously
                // in the exact frame that calls req.onEvent (rotation -> "changed"; rejection -> false).
                const re = reverifyDeferredCommitSync(secretCommit.epoch, secretCommit.providerVersion);
                if (typeof re === "object") {
                  verdict = await resolveDeferredReverifyCommit(re.deferred, secretCommit.epoch, secretCommit.providerVersion);
                  if (verdict === "deliver") {
                    verdict = finalSyncDeliveryRecheck(secretCommit.epoch, secretCommit.providerVersion);
                  }
                } else {
                  verdict = re;
                }
              }
            } else {
              verdict = finalSyncSecretCommitCheck(sinkSnap, secretCommit.epoch, secretCommit.providerVersion);
            }
            if (verdict === "changed") {
              return "changed";
            }
            if (verdict !== "deliver") {
              return false;
            }
          }
          if (
            abortReason !== null ||
            turnController.signal.aborted ||
            req.signal.aborted ||
            disposed
          ) {
            return false;
          }
          await new Promise<void>((resolve, reject) => {
            const onSinkAbort = (): void => {
              reject(new ReasoningAbortError());
            };
            if (
              abortReason !== null ||
              turnController.signal.aborted ||
              req.signal.aborted ||
              sinkController.signal.aborted
            ) {
              reject(new ReasoningAbortError());
              return;
            }
            // R54-01: propagation-resistant sink wait so a kill always ends a hung onEvent.
            const sinkAbortSubscription = addAbortListener(sinkController.signal, onSinkAbort);
            // Re-verify abort + remaining deadline in this exact sync frame right before req.onEvent
            // using host monotonic time only (zero injectable clock reads after the secret commit).
            if (
              abortReason !== null ||
              turnController.signal.aborted ||
              req.signal.aborted ||
              disposed ||
              sinkController.signal.aborted
            ) {
              sinkAbortSubscription[Symbol.dispose]();
              reject(new ReasoningAbortError());
              return;
            }
            // R40-04 (A1 #4 + A2 #4): ONE unified latest-sample + host-monotonic projection — the
            // sink-start sample is the newest injectable reading, and the final secret confirmation's
            // wall time since that sample is charged here, so a confirm crossing deadlineAt yields
            // ZERO onEvent calls even when the older fp-anchored projection still passes.
            const projectedTurnNow =
              sinkStartMs + Math.max(0, performance.now() - monoAtSinkStartSample);
            if (
              (deadlineAt !== null && projectedTurnNow >= deadlineAt) ||
              turnMonoElapsedCrossed()
            ) {
              abortTurn("turn_timeout");
              sinkAbortSubscription[Symbol.dispose]();
              reject(new ReasoningAbortError());
              return;
            }
            if (
              deliveryGate !== undefined &&
              deliveryDeadlineCrossed(deliveryGate.clockMs, deliveryGate.monoAtClockMs)
            ) {
              sinkAbortSubscription[Symbol.dispose]();
              reject(new ReasoningAbortError());
              return;
            }
            // R48-02: the hung onEvent wait wakes at the earlier of the effective turn
            // deadline and the 2s sink budget. When the turn deadline is first, the
            // sink signal is aborted with turn_timeout rather than event_sink_timeout.
            const sink2sRemainingMs = Number.isFinite(eventTimeoutMs) ? Math.max(0, eventTimeoutMs) : 0;
            const injectedRemainingMs =
              deadlineAt !== null && Number.isFinite(projectedTurnNow)
                ? deadlineAt - projectedTurnNow
                : Number.POSITIVE_INFINITY;
            const effectiveRemainingMs =
              effectiveTurnDeadlineMs !== null
                ? effectiveTurnDeadlineMs - performance.now()
                : Number.POSITIVE_INFINITY;
            const turnRemainingMs = Math.min(injectedRemainingMs, effectiveRemainingMs);
            const turnIsTighter = turnRemainingMs <= sink2sRemainingMs;
            const wakeMs = Math.min(Math.max(0, turnRemainingMs), sink2sRemainingMs);
            if (!(wakeMs > 0)) {
              latchSink(turnIsTighter ? "turn_timeout" : "event_sink_timeout");
              sinkAbortSubscription[Symbol.dispose]();
              reject(new ReasoningAbortError());
              return;
            }
            sinkTimer = setTimeout(() => {
              if (
                turnIsTighter ||
                (effectiveTurnDeadlineMs !== null && performance.now() >= effectiveTurnDeadlineMs) ||
                (deadlineAt !== null &&
                  sinkStartMs + Math.max(0, performance.now() - monoAtSinkStartSample) >= deadlineAt)
              ) {
                latchSink("turn_timeout");
                return;
              }
              timedOut = true;
              sinkController.abort("event_sink_timeout");
            }, wakeMs);
            // R40-04: the single-onEvent 2s budget starts strictly at this actual call point.
            monoAtOnEventCall = performance.now();
            const stampSinkSettlement = (): void => {
              // R42-02: close the host sink timer at the settlement microtask and disarm the wall
              // timer before any later injected clock read can stall or throw.
              hostAtSinkSettle = performance.now();
              if (sinkTimer !== undefined) {
                clearTimeout(sinkTimer);
                sinkTimer = undefined;
              }
            };
            // R43-03: a synchronous throw happens while evaluating req.onEvent, before .then/.catch
            // can attach. Fold that throw into the same rejected promise so the stamp, the host
            // sink budget, and sink_signal.abort() run before any injected clock.now().
            let onEventResult: Promise<unknown>;
            try {
              onEventResult = Promise.resolve(req.onEvent(event, sinkController.signal));
            } catch (syncErr) {
              onEventResult = Promise.reject(syncErr);
            }
            onEventResult.then(
              () => {
                stampSinkSettlement();
                sinkAbortSubscription[Symbol.dispose]();
                resolve();
              },
              (err: unknown) => {
                stampSinkSettlement();
                onEventRejected = true;
                sinkAbortSubscription[Symbol.dispose]();
                reject(err);
              },
            );
          });
          // R45-03: one settlement adjudication for the resolved callback. Turn deadline, then
          // the host sink budget, then an injected advance that was committed inside onEvent.
          if (
            abortReason !== null ||
            turnController.signal.aborted ||
            req.signal.aborted ||
            disposed
          ) {
            return false;
          }
          const settled = adjudicateOnEventSettlement();
          if (settled === "stop") return false;
          return abortReason === null;
        } catch {
          if (
            abortReason !== null ||
            turnController.signal.aborted ||
            req.signal.aborted ||
            disposed
          ) {
            return false;
          }
          const settled = adjudicateOnEventSettlement();
          if (settled === "deliver") {
            latchSink("event_sink_failed");
          }
          return false;
        } finally {
          if (sinkTimer !== undefined) clearTimeout(sinkTimer);
          turnAbortSubscription[Symbol.dispose]();
        }
      };

      const deliverStringPayloadAtPreGate = async (
        makeEvent: (payload: string) => TurnEvent,
        render: (known: readonly string[], epoch: number) => Promise<string>,
        opts?: { skipInitialRefresh?: boolean },
      ): Promise<boolean> => {
        for (let pass = 0; pass < MAX_SECRET_CONVERGENCE_PASSES; pass += 1) {
          const gateNow = sampleMonotonicClockForEmit();
          if (gateNow === null || !isPreDeliveryGateOpen(gateNow)) {
            return false;
          }
          const verified = await runWithSecretConvergence(render, {
            skipInitialRefresh: opts?.skipInitialRefresh === true && pass === 0,
          });
          if (verified.status === "stopped" || isTurnStopped()) return false;
          if (verified.status === "error") {
            // R34-05: do NOT mark here — the caller emits the fail-closed tool_returned notification
            // (emitEvent refuses events once internalFailed is set) and then marks. The multiple_decisions
            // caller marks explicitly so a convergence error still outranks invalid_decision (R34-03).
            return false;
          }
          // R34-01: sanitize -> t1 sample -> confirm -> t2 sample -> post-t2 secret fixed point. The
          // sink 2s budget is measured from the proven post-confirm sample (fp.atMs), never from t1.
          const fp = await confirmDeliveryFixedPoint();
          if (fp.status === "stopped" || isTurnStopped()) return false;
          if (fp.status === "changed") {
            continue;
          }
          // R38-01: zero-yield sync commit + delivery for array sources; deferred sources await then
          // re-enter the sync boundary without an intervening deliver.
          const providerVer = verified.providerVersion;
          // R39-03: consume the EXACT probe snapshot — await the same Promise instead of dropping it
          // and re-reading; the sync boundary commits against this confirmed snapshot only.
          const preCommitSnap = readSyncAllValuesSnapshot();
          let commit: "deliver" | "changed" | "stopped";
          if (preCommitSnap.kind === "deferred") {
            commit = await finalDeferredSecretCommitCheck(verified.epoch, preCommitSnap.promise, providerVer);
            // R40-03: re-verify version/epoch/abort synchronously after the await resume.
            if (commit === "deliver") {
              // R41-01: a deferred delivery re-read must resolve cleanly and be re-confirmed at the
              // exact delivery frame (rotation -> re-sanitize; rejection -> fail closed).
              const re = reverifyDeferredCommitSync(verified.epoch, providerVer);
              if (typeof re === "object") {
                commit = await resolveDeferredReverifyCommit(re.deferred, verified.epoch, providerVer);
                if (commit === "deliver") {
                  commit = finalSyncDeliveryRecheck(verified.epoch, providerVer);
                }
              } else {
                commit = re;
              }
            }
          } else {
            commit = finalSyncSecretCommitCheck(preCommitSnap, verified.epoch, providerVer);
          }
          if (commit === "stopped") return false;
          if (commit === "changed") continue;
          if (isTurnStopped()) return false;
          if (deliveryDeadlineCrossed(fp.atMs, fp.monoAtMs)) return false;
          const emitted = await emitEvent(
            makeEvent(verified.value),
            { clockMs: fp.atMs, monoAtClockMs: fp.monoAtMs },
            { epoch: verified.epoch, providerVersion: providerVer },
          );
          // R40-05: a recoverable rotation at the final commit re-enters the bounded loop so each
          // required event is re-sanitized and delivered exactly once within budget.
          if (emitted === "changed") continue;
          return emitted;
        }
        markAdapterInternalError();
        return false;
      };

      const advertisedNamesForStep = (stepNumber: number): string[] => {
        if (req.tool_mode === "narrowed") {
          return req.allowed_tools.filter((t) => t === "finish" || t === "stop");
        }
        if (stepNumber >= maxSteps) {
          return [...req.allowed_tools];
        }
        return [...READ_ONLY_TOOL_NAMES, ...req.allowed_tools];
      };

      const buildToolSpecs = (names: readonly string[]): LLMToolSpec[] =>
        names.map((name) => ({
          name,
          description: toolDescriptions[name] ?? `Tool ${name}`,
          parameters: (ALL_TOOL_SCHEMAS[name] ?? { type: "object", properties: {} }) as unknown as Record<string, unknown>,
        }));

      const buildPiAgentTools = (names: readonly string[]): AgentTool[] =>
        names.map((name) => {
          const isReadOnly = READ_ONLY_SET.has(name);
          const parameters: object = isReadOnly
            ? { type: "object", additionalProperties: true }
            : (DECISION_TOOL_SCHEMAS[name as DecisionToolName] ?? { type: "object", properties: {} });
          return {
            name,
            label: name,
            description: toolDescriptions[name] ?? `Tool ${name}`,
            parameters,
            executionMode: "sequential",
            prepareArguments: (rawToolArgs) => {
              if (isTurnStopped() || currentBatchFatal !== null) {
                return {};
              }
              if (!isReadOnly && hasOversizedDecisionArray(name as DecisionToolName, rawToolArgs)) {
                return {};
              }
              return rawToolArgs;
            },
            execute: async (toolCallId, _params, signal) => {
              if (isTurnStopped()) {
                return { content: [{ type: "text", text: "adapter_internal_error" }], details: {}, isError: true };
              }
              const rec = currentStepRecords.find((r) => r.hostCallId === toolCallId);
              if (!rec) {
                return { content: [{ type: "text", text: "tool_not_allowed" }], details: {}, isError: true };
              }
              if (isReadOnly) {
                const holdMs = getHoldGoalViewMs(runtime);
                const toolAbort = new AbortController();
                const linkAbort = (): void => toolAbort.abort(turnController.signal.reason);
                // R54-01: propagation-resistant kill forwarding into the per-tool controller.
                const turnLinkSubscription = addAbortListener(turnController.signal, linkAbort);
                let toolLinkSubscription: ReturnType<typeof addAbortListener> | undefined;
                if (signal) {
                  toolLinkSubscription = addAbortListener(signal, linkAbort);
                }
                const toolTimer = setTimeout(() => {
                  toolAbort.abort("tool_timeout");
                }, GOAL_VIEW_TIMEOUT_MS);
                try {
                  if (holdMs > 0) {
                    await new Promise<void>((resolve) => {
                      let holdSubscription: ReturnType<typeof addAbortListener> | undefined;
                      const t = setTimeout(() => {
                        holdSubscription?.[Symbol.dispose]();
                        resolve();
                      }, holdMs);
                      holdSubscription = addAbortListener(toolAbort.signal, () => {
                        clearTimeout(t);
                        holdSubscription?.[Symbol.dispose]();
                        resolve();
                      });
                    });
                  }
                  if (toolAbort.signal.aborted || turnController.signal.aborted) {
                    return { content: [{ type: "text", text: "store_unavailable" }], details: {}, isError: true };
                  }
                  const preReadSecretsEpoch = activeSecretsEpoch;
                  const toolCtx: Parameters<typeof executeReadOnlyToolDetailed>[2] = {
                    goal_id: req.goal_id,
                    tenant_id:
                      typeof config.tenant_id === "string" && config.tenant_id.length > 0
                        ? config.tenant_id
                        : "default",
                    goalView: config.goalView,
                    known: getActiveKnown(),
                    logger: config.logger,
                    clock,
                  };
                  if (deadlineAt !== null) {
                    toolCtx.deadlineAt = deadlineAt;
                  }
                  const racedTool = await raceAbort(
                    executeReadOnlyToolDetailed(
                      name as ReadOnlyToolName,
                      rec.rawArgs,
                      toolCtx,
                      toolAbort.signal,
                    ),
                    toolAbort.signal,
                  );
                  checkDeadlineExpired();
                  if (racedTool.aborted || !racedTool.ok) {
                    const isToolTimeout =
                      toolAbort.signal.aborted &&
                      toolAbort.signal.reason === "tool_timeout" &&
                      !turnController.signal.aborted &&
                      !disposed &&
                      abortReason === null;
                    if (isToolTimeout) {
                      rec.c5Ok = false;
                      rec.c5ResultText = "store_unavailable";
                      rec.c5ReplayPayload = undefined;
                      return {
                        content: [{ type: "text", text: "store_unavailable" }],
                        details: {},
                        isError: true,
                      };
                    }
                    // R28-03 (A2 Imp #2): Propagate non-storage sanitization/clock faults per R31
                    // instead of masking them as `store_unavailable` to the model.
                    if (!racedTool.aborted) {
                      handleSanitizeError(racedTool.error);
                    } else if (abortReason === null && !clockFailed && !internalFailed) {
                      abortTurn(
                        disposed ? "shutdown" : parseAbortReason(turnController.signal.reason),
                      );
                    }
                    rec.c5Ok = false;
                    rec.c5ResultText = "adapter_internal_error";
                    rec.c5ReplayPayload = undefined;
                    return {
                      content: [{ type: "text", text: "adapter_internal_error" }],
                      details: {},
                      isError: true,
                    };
                  }
                  const out = racedTool.value;
                  rec.c5Ok = out.ok;
                  rec.c5ResultText = out.content;
                  rec.c5CachedResultText = out.content;
                  if (out.replayPayload !== undefined) {
                    const replayBytes = measureReplayPayloadBytes(out.replayPayload);
                    if (turnReplayRetainedBytes + replayBytes > MAX_TURN_REPLAY_RETAINED_BYTES) {
                      markAdapterInternalError();
                      rec.c5Ok = false;
                      rec.c5ResultText = "adapter_internal_error";
                      rec.c5ReplayPayload = undefined;
                      return {
                        content: [{ type: "text", text: "adapter_internal_error" }],
                        details: {},
                        isError: true,
                      };
                    }
                    turnReplayRetainedBytes += replayBytes;
                    rec.c5ReplayPayload = out.replayPayload;
                  } else {
                    rec.c5ReplayPayload = undefined;
                  }
                  rec.c5ResultSecretsEpoch = preReadSecretsEpoch;
                  return {
                    content: [{ type: "text", text: out.content }],
                    details: {},
                    isError: !out.ok,
                  };
                } catch (err) {
                  handleSanitizeError(err);
                  rec.c5Ok = false;
                  rec.c5ResultText = "adapter_internal_error";
                  rec.c5ReplayPayload = undefined;
                  return {
                    content: [{ type: "text", text: "adapter_internal_error" }],
                    details: {},
                    isError: true,
                  };
                } finally {
                  clearTimeout(toolTimer);
                  turnLinkSubscription[Symbol.dispose]();
                  toolLinkSubscription?.[Symbol.dispose]();
                }
              }

              // Decision tool: pure acknowledgment, zero I/O (INV-R4).
              rec.decisionExecuted = true;
              rec.c5Ok = true;
              rec.c5ResultText = "decision recorded";
              rec.c5ReplayPayload = undefined;
              return {
                content: [{ type: "text", text: "decision recorded" }],
                details: {},
                isError: false,
              };
            },
          };
        });

      const piModel = createPlaceholderModel(config.provider);
      const testSleep = getTestSleep(runtime);
      const stepExecutor = createStepExecutor({
        breakers,
        ...(testSleep !== undefined ? { sleep: testSleep } : {}),
      });

      const streamFn: StreamFn = async (model) => {
        const stream = createAssistantMessageEventStream();
        const closeAborted = (): void => {
          const msg: AssistantMessage = {
            role: "assistant",
            content: [],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: ZERO_PI_USAGE,
            stopReason: "aborted",
            errorMessage: "aborted",
            timestamp: 0,
          };
          stream.push({ type: "error", reason: "aborted", error: msg });
          stream.end(msg);
        };
        const closeError = (): void => {
          const msg: AssistantMessage = {
            role: "assistant",
            content: [],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: ZERO_PI_USAGE,
            stopReason: "error",
            errorMessage: "provider_error",
            timestamp: 0,
          };
          stream.push({ type: "error", reason: "error", error: msg });
          stream.end(msg);
        };

        queueMicrotask(() => {
          void (async () => {
            try {
              if (checkDeadlineExpired() || abortReason !== null || turnController.signal.aborted) {
                closeAborted();
                return;
              }
              if (clockFailed || terminalFailure !== null) {
                closeError();
                return;
              }

              if (logicalStep >= maxSteps || preparedPayload === null || deadlineAt === null) {
                const msg: AssistantMessage = {
                  role: "assistant",
                  content: [],
                  api: model.api,
                  provider: model.provider,
                  model: model.id,
                  usage: ZERO_PI_USAGE,
                  stopReason: "stop",
                  timestamp: 0,
                };
                stream.push({ type: "done", reason: "stop", message: msg });
                stream.end(msg);
                return;
              }

              // R36-04 (A2 #2): token budget/spent must be representable non-negative safe integers so
              // the reserve and conservative pre-charge derived from them cannot overflow the counters.
              if (
                !Number.isSafeInteger(req.budget_remaining_tokens) ||
                req.budget_remaining_tokens < 0 ||
                !Number.isSafeInteger(usage.input_tokens) ||
                !Number.isSafeInteger(usage.output_tokens)
              ) {
                markAdapterInternalError();
                closeError();
                return;
              }

              let stepAttemptCount = 0;
              let liveAttemptCallbackUsed = false;
              let liveCapCallbackUsed = false;
              const execReq: StepExecutorRequest = {
                provider: scopedProvider,
                payload: preparedPayload,
                logicalStep: logicalStep + 1,
                isFirstAttemptOfTurn: capAttemptsCount === 0,
                attemptsSoFar: attemptsCount,
                capAttemptsSoFar: capAttemptsCount,
                maxAttempts,
                budgetRemainingTokens: req.budget_remaining_tokens,
                tokensUsedSoFar: usage.input_tokens + usage.output_tokens,
                deadlineAt,
                ...(effectiveTurnDeadlineMs !== null
                  ? { effectiveAbsoluteDeadlineMs: effectiveTurnDeadlineMs }
                  : {}),
                onEffectiveDeadlineTightened: (absoluteHostMs) => {
                  // R49-02 / R50-02: a wrapper sample that projects an earlier host deadline
                  // ratchets the turn deadline, the shared cell, and the timer immediately.
                  publishEffectiveDeadline(absoluteHostMs);
                },
                signal: turnController.signal,
                secrets: config.secrets,
                clock,
                injectPayloadMismatch: hasFault(runtime, "payload_mismatch"),
                onUsageDelta: (inDelta, outDelta) => {
                  if (usageFrozen || internalFailed) return false;
                  // R33-05 (A1 #5) + R34-04 (A1 #4): checked PER-COMPONENT cumulative addition. The
                  // wrapper removes a call's in-flight reserve before adding its confirmed usage, so
                  // each component settles independently: an overflowing input preserves the exact prior
                  // confirmed safe integer while the representable output (e.g. 5 + 6 = 11) is still
                  // committed exactly. Any overflow fails closed instead of silently wrapping.
                  const nextIn = usage.input_tokens + inDelta;
                  const nextOut = usage.output_tokens + outDelta;
                  let overflow = false;
                  if (Number.isSafeInteger(nextIn) && nextIn >= 0) {
                    usage.input_tokens = nextIn;
                  } else {
                    overflow = true;
                  }
                  if (Number.isSafeInteger(nextOut) && nextOut >= 0) {
                    usage.output_tokens = nextOut;
                  } else {
                    overflow = true;
                  }
                  if (overflow) {
                    markAdapterInternalError();
                  }
                  // R35-03: report the overflow to the wrapper so it stops retrying immediately.
                  return overflow;
                },
                onAttemptSent: () => {
                  liveAttemptCallbackUsed = true;
                  liveCapCallbackUsed = true;
                  attemptsCount += 1;
                  capAttemptsCount += 1;
                  stepAttemptCount += 1;
                  if (stepAttemptCount === 1) {
                    // Logical step counts when its first attempt is actually sent (C5-TURN-01, D-3, A2-Imp2).
                    logicalStep += 1;
                  }
                },
                onCapAttemptRecorded: () => {
                  liveCapCallbackUsed = true;
                  capAttemptsCount += 1;
                },
                onAttemptUnsent: (reason) => {
                  attemptsCount = Math.max(0, attemptsCount - 1);
                  if (reason !== "pre_send_connection") {
                    capAttemptsCount = Math.max(0, capAttemptsCount - 1);
                  }
                  stepAttemptCount = Math.max(0, stepAttemptCount - 1);
                  if (stepAttemptCount === 0) {
                    logicalStep = Math.max(0, logicalStep - 1);
                  }
                },
                onCredentialResolved: (value) => {
                  if (value.length > 0) {
                    recordActiveSecrets([value]);
                  }
                },
                getActiveKnownSecrets: () => getActiveKnown(),
                rebuildPayloadForSecrets: async (known) => {
                  recordActiveSecrets(known);
                  const mergedKnown = getActiveKnown();
                  const rebuiltMessages = await buildReplayMessagesAsync(
                    req.context.user,
                    history,
                    mergedKnown,
                    makeSanitizeOpts(),
                  );
                  const rebuilt: Omit<LLMRequestPayload, "max_tokens"> = {
                    model: preparedPayload!.model,
                    system: preparedPayload!.system,
                    messages: rebuiltMessages,
                    tools: preparedPayload!.tools,
                    tool_choice: preparedPayload!.tool_choice,
                  };
                  preparedPayload = rebuilt;
                  return rebuilt;
                },
              };
              if (config.telemetry !== undefined) execReq.telemetry = config.telemetry;

              let execPromise: ReturnType<typeof stepExecutor>;
              try {
                execPromise = Promise.resolve(stepExecutor(execReq));
              } catch (err) {
                execPromise = Promise.reject(err);
              }
              // R24-01 (A1 #1 & A2 #1): Clear activeStepRef on a handled .then(onFulfilled, onRejected)
              // chain instead of discarding a `.finally()` derived Promise, so rejected step promises
              // (sync/async backoff throws or late post-kill rejections) NEVER emit `unhandledRejection`.
              const clearActiveStep = (): void => {
                if (activeStepRef.promise === settledStep) {
                  activeStepRef.promise = null;
                }
              };
              const settledStep = execPromise.then(clearActiveStep, clearActiveStep);
              activeStepRef.promise = settledStep;
              const racedExec = await raceAbort(execPromise, turnController.signal);
              if (racedExec.aborted) {
                if (abortReason === null) {
                  abortTurn(parseAbortReason(turnController.signal.reason));
                }
                closeAborted();
                return;
              }
              if (!racedExec.ok) {
                if (abortReason === null) {
                  terminalFailure = {
                    failure: "llm_unavailable",
                    detail: "adapter_internal_error",
                    invalid_args_preview: null,
                  };
                }
                closeError();
                return;
              }

              const outcome = racedExec.value;
              if (!liveAttemptCallbackUsed) {
                attemptsCount += outcome.attemptsAdded;
                if (outcome.attemptsAdded > 0) {
                  logicalStep += 1;
                }
              }
              if (!liveCapCallbackUsed) {
                capAttemptsCount += outcome.capAttemptsAdded ?? outcome.attemptsAdded;
              }
              // Usage & attempts were already updated live via callbacks (preserving accounting/spans on abort).

              if (outcome.abortedReason !== undefined) {
                abortTurn(outcome.abortedReason);
                closeAborted();
                return;
              }
              if (checkDeadlineExpired()) {
                closeAborted();
                return;
              }
              if (clockFailed || terminalFailure !== null) {
                closeError();
                return;
              }

              if (outcome.terminalFailure !== undefined || !outcome.response || !outcome.response.ok) {
                if (outcome.terminalFailure !== undefined) {
                  terminalFailure = {
                    failure: outcome.terminalFailure.failure,
                    detail: outcome.terminalFailure.detail,
                    invalid_args_preview: null,
                  };
                } else {
                  terminalFailure = {
                    failure: "llm_unavailable",
                    detail: "retries_exhausted",
                    invalid_args_preview: null,
                  };
                }
                closeError();
                return;
              }

              const resp = outcome.response;
              currentStepRawCalls = resp.tool_calls;

              const blocks: AssistantMessage["content"] = [];
              if (resp.text.length > 0) {
                blocks.push({ type: "text", text: resp.text });
              }
              // Assign guaranteed-unique host call IDs before handing tool calls to pi-agent-core
              // so duplicate or malformed provider IDs can never collide in pre-scan/execution/audit.
              const piCalls: ToolCall[] = resp.tool_calls.map((tc, i) => ({
                type: "toolCall",
                id: `c${logicalStep}_${i}`,
                name: tc.name,
                arguments: toJsonObject(tc.raw_arguments),
              }));
              blocks.push(...piCalls);

              const stopReason =
                resp.stop_reason === "tool_use"
                  ? "toolUse"
                  : resp.stop_reason === "length"
                    ? "length"
                    : "stop";

              const finalMsg: AssistantMessage = {
                role: "assistant",
                content: blocks,
                api: model.api,
                provider: model.provider,
                model: model.id,
                usage: {
                  input: resp.usage.input_tokens,
                  output: resp.usage.output_tokens,
                  cacheRead: 0,
                  cacheWrite: 0,
                  totalTokens: resp.usage.input_tokens + resp.usage.output_tokens,
                  cost: {
                    input: 0,
                    output: 0,
                    cacheRead: 0,
                    cacheWrite: 0,
                    total: resp.cost_total ?? 0,
                  },
                },
                stopReason,
                timestamp: 0,
              };

              stream.push({ type: "start", partial: { ...finalMsg, content: [], stopReason: "pending" } });
              for (let idx = 0; idx < blocks.length; idx += 1) {
                const block = blocks[idx]!;
                if (block.type === "toolCall") {
                  stream.push({ type: "toolcall_start", contentIndex: idx, partial: finalMsg });
                  stream.push({ type: "toolcall_end", contentIndex: idx, toolCall: block, partial: finalMsg });
                }
              }
              stream.push({ type: "done", reason: stopReason, message: finalMsg });
              stream.end(finalMsg);
            } catch {
              if (abortReason !== null || turnController.signal.aborted) {
                closeAborted();
              } else {
                terminalFailure = {
                  failure: "llm_unavailable",
                  detail: "adapter_internal_error",
                  invalid_args_preview: null,
                };
                closeError();
              }
            }
          })();
        });
        return stream;
      };

      const handlePiEvent = async (ev: AgentEvent): Promise<void> => {
        if (abortReason !== null) return;

        // Authoritative batch pre-scan on assistant message_end BEFORE any tool executes (D-2).
        if (ev.type === "message_end" && ev.message.role === "assistant") {
          const assistantMsg = ev.message as AssistantMessage;
          if (assistantMsg.stopReason === "error" || assistantMsg.stopReason === "aborted") {
            return;
          }
          const piCalls = assistantMsg.content.filter((b): b is ToolCall => b.type === "toolCall");
          currentStepRecords = [];
          currentBatchFatal = null;

          if (piCalls.length === 0) return;
          const refreshed = await refreshActiveSecretsStrict();
          if (refreshed === "aborted" || abortReason !== null || turnController.signal.aborted) {
            return;
          }
          if (refreshed === "error") {
            currentBatchFatal = "raw_args_unavailable";
            terminalFailure = {
              failure: "llm_unavailable",
              detail: "adapter_internal_error",
              invalid_args_preview: null,
            };
            return;
          }
          const activeKnown = getActiveKnown();
          const preScanSecretsEpoch = activeSecretsEpoch;

          const forceRawMissing = consumeFault(runtime, "raw_args_unavailable");
          const rawCalls = piCalls.map((tc, index) => ({
            providerCallId: tc.id,
            name: tc.name,
            rawArgs: forceRawMissing
              ? undefined
              : currentStepRawCalls.length === piCalls.length && currentStepRawCalls[index]
                ? currentStepRawCalls[index]!.raw_arguments
                : undefined,
          }));

          // Priority 1: raw_args_unavailable
          if (forceRawMissing || rawCalls.some((c) => c.rawArgs === undefined)) {
            currentBatchFatal = "raw_args_unavailable";
            terminalFailure = {
              failure: "invalid_decision",
              detail: "raw_args_unavailable",
              invalid_args_preview: null,
            };
            for (let i = 0; i < rawCalls.length; i += 1) {
              const c = rawCalls[i]!;
              const rec: RecordedCall = {
                index: i,
                providerCallId: c.providerCallId,
                hostCallId: `c${logicalStep}_${i}`,
                rawName: c.name,
                safeEventName: safeToolNameForEvent(c.name),
                advertised: activeToolSet.has(c.name),
                rawArgs: c.rawArgs,
                verdict: { kind: "refused", resultText: "raw_args_unavailable" },
                decisionExecuted: false,
                piRejected: false,
                c5Ok: false,
                c5ResultText: "raw_args_unavailable",
                emittedCalled: false,
                emittedReturned: false,
              };
              currentStepRecords.push(rec);
              rec.emittedCalled = true;
              let calledPreview: string;
              try {
                calledPreview = await formatToolCalledPreviewAsync(
                  rec.rawName,
                  {},
                  activeKnown,
                  makeSanitizeOpts(),
                );
              } catch (err) {
                handleSanitizeError(err);
                return;
              }
              if (isTurnStopped()) return;
              const ok1 = await emitEvent(
                makeToolCalledEvent({
                  step: logicalStep,
                  tool: rec.safeEventName,
                  preview: calledPreview,
                }),
              );
              if (!ok1) return;
              rec.emittedReturned = true;
              const ok2 = await emitEvent(
                makeToolReturnedEvent({
                  step: logicalStep,
                  tool: rec.safeEventName,
                  preview: "raw_args_unavailable",
                  ok: false,
                }),
              );
              if (!ok2) return;
            }
            return;
          }

          // Priority 2: multiple_decisions (>= 2 decision tool calls in one reply -> block entire batch)
          const decisionCallCount = rawCalls.filter((c) => DECISION_SET.has(c.name)).length;
          if (decisionCallCount >= 2) {
            currentBatchFatal = "multiple_decisions";
            terminalFailure = {
              failure: "invalid_decision",
              detail: "multiple_decisions",
              invalid_args_preview: null,
            };
            for (let i = 0; i < rawCalls.length; i += 1) {
              const c = rawCalls[i]!;
              const advertised = activeToolSet.has(c.name);
              const rec: RecordedCall = {
                index: i,
                providerCallId: c.providerCallId,
                hostCallId: `c${logicalStep}_${i}`,
                rawName: c.name,
                safeEventName: safeToolNameForEvent(c.name),
                advertised,
                rawArgs: c.rawArgs,
                verdict: { kind: "refused", resultText: "multiple_decisions" },
                decisionExecuted: false,
                piRejected: false,
                c5Ok: false,
                c5ResultText: "multiple_decisions",
                emittedCalled: false,
                emittedReturned: false,
              };
              currentStepRecords.push(rec);
              // R33-02: reuse the shared post-sample delivery boundary (delivery clock sampled after
              // sanitization, secret snapshot confirmed after the sample) for multiple_decisions previews.
              const ok1 = await deliverStringPayloadAtPreGate(
                (preview) =>
                  makeToolCalledEvent({
                    step: logicalStep,
                    tool: rec.safeEventName,
                    preview,
                  }),
                (known) =>
                  formatToolCalledPreviewAsync(rec.rawName, rec.rawArgs, known, makeSanitizeOpts()),
                { skipInitialRefresh: i === 0 },
              );
              if (!ok1 || isTurnStopped()) {
                // R34-03/R34-05: a preview convergence error (no abort/clock fault) must outrank the
                // recorded multiple_decisions invalid_decision so C4 receives adapter_internal_error.
                if (abortReason === null && !clockFailed && !internalFailed && !req.signal.aborted && !disposed) {
                  markAdapterInternalError();
                }
                return;
              }
              rec.emittedCalled = true;
              const gateNow = sampleMonotonicClockForEmit();
              if (gateNow === null || !isPreDeliveryGateOpen(gateNow)) return;
              if (!isPreDeliveryAbortGateOpen()) return;
              rec.emittedReturned = true;
              const ok2 = await emitEvent(
                makeToolReturnedEvent({
                  step: logicalStep,
                  tool: rec.safeEventName,
                  preview: "multiple_decisions",
                  ok: false,
                }),
              );
              if (!ok2) return;
            }
            return;
          }

          // Priorities 3 & 4: per-call whitelist & strict C1 writePipeline validation on the single decision call
          const secretIndex = precomputeSecretIndex(activeKnown);
          for (let i = 0; i < rawCalls.length; i += 1) {
            if (isTurnStopped()) return;
            const c = rawCalls[i]!;
            const advertised = activeToolSet.has(c.name);
            let verdict: RecordedCall["verdict"];
            if (!advertised) {
              if (DECISION_SET.has(c.name)) {
                sawRefusedDecision = true;
                try {
                  lastInvalidArgsPreview = await formatInvalidArgsPreviewAsync(
                    c.name,
                    c.rawArgs,
                    activeKnown,
                    makeSanitizeOpts(),
                    undefined,
                    secretIndex,
                  );
                  lastInvalidArgsMeta = {
                    toolName: c.name,
                    rawArgs: c.rawArgs,
                    secretsEpoch: preScanSecretsEpoch,
                  };
                } catch (err) {
                  handleSanitizeError(err);
                  return;
                }
                if (isTurnStopped()) return;
              }
              verdict = { kind: "refused", resultText: "tool_not_allowed" };
            } else if (READ_ONLY_SET.has(c.name)) {
              verdict = { kind: "read_only" };
            } else {
              let validated: Awaited<ReturnType<typeof validateDecisionCallAsync>>;
              try {
                validated = await validateDecisionCallAsync(
                  c.name as DecisionToolName,
                  c.rawArgs,
                  activeKnown,
                  makeSanitizeOpts(),
                  secretIndex,
                );
              } catch (err) {
                handleSanitizeError(err);
                return;
              }
              if (isTurnStopped()) return;
              if (validated.ok) {
                verdict = {
                  kind: "decision_valid",
                  decision: validated.decision,
                  secretsEpoch: preScanSecretsEpoch,
                };
              } else {
                sawRefusedDecision = true;
                try {
                  lastInvalidArgsPreview = await formatInvalidArgsPreviewAsync(
                    c.name,
                    c.rawArgs,
                    activeKnown,
                    makeSanitizeOpts(),
                    undefined,
                    secretIndex,
                  );
                  lastInvalidArgsMeta = {
                    toolName: c.name,
                    rawArgs: c.rawArgs,
                    secretsEpoch: preScanSecretsEpoch,
                  };
                } catch (err) {
                  handleSanitizeError(err);
                  return;
                }
                if (isTurnStopped()) return;
                verdict = {
                  kind: "decision_invalid",
                  resultText: capReplayToolResultText(
                    validated.errorText,
                    MAX_REPLAY_TOOL_RESULT_BYTES,
                  ),
                };
              }
            }
            currentStepRecords.push({
              index: i,
              providerCallId: c.providerCallId,
              hostCallId: `c${logicalStep}_${i}`,
              rawName: c.name,
              safeEventName: safeToolNameForEvent(c.name),
              advertised,
              rawArgs: c.rawArgs,
              verdict,
              decisionExecuted: false,
              piRejected: false,
              c5Ok: false,
              c5ResultText:
                verdict.kind === "refused" || verdict.kind === "decision_invalid"
                  ? capReplayToolResultText(verdict.resultText, MAX_REPLAY_TOOL_RESULT_BYTES)
                  : "",
              emittedCalled: false,
              emittedReturned: false,
            });
          }
          return;
        }

        if (ev.type === "tool_execution_start") {
          const rec = currentStepRecords.find((r) => r.hostCallId === ev.toolCallId);
          if (!rec || rec.emittedCalled) return;
          if (isTurnStopped()) return;
          const okCalled = await deliverStringPayloadAtPreGate(
            (preview) =>
              makeToolCalledEvent({
                step: logicalStep,
                tool: rec.safeEventName,
                preview,
              }),
            (known) => formatToolCalledPreviewAsync(rec.rawName, rec.rawArgs, known, makeSanitizeOpts()),
          );
          if (okCalled) {
            rec.emittedCalled = true;
          } else if (abortReason === null && !req.signal.aborted) {
            rec.c5Ok = false;
            rec.c5ResultText = "adapter_internal_error";
            rec.c5ReplayPayload = undefined;
            markAdapterInternalError();
          }
          return;
        }

        if (ev.type === "tool_execution_end") {
          const rec = currentStepRecords.find((r) => r.hostCallId === ev.toolCallId);
          if (!rec || rec.emittedReturned) return;
          if (isTurnStopped()) return;

          const failClosedToolReturned = async (): Promise<void> => {
            capturedDecision = null;
            capturedDecisionMeta = null;
            rec.c5Ok = false;
            rec.c5ResultText = "adapter_internal_error";
            rec.c5ReplayPayload = undefined;
            rec.emittedReturned = true;
            await emitEvent(
              makeToolReturnedEvent({
                step: logicalStep,
                tool: rec.safeEventName,
                preview: "adapter_internal_error",
                ok: false,
              }),
            );
            markAdapterInternalError();
          };

          // R28-02 (A1 C2 + A2 C1) + R29-01 (A1 C1 + A2 C1): Always re-read the live SecretProvider
          // snapshot before capturing decisions or rendering `tool_returned.preview`, and re-confirm
          // the snapshot immediately after async preview sanitization before invoking `onEvent`.
          const refreshed = await refreshActiveSecretsStrict();
          if (refreshed === "aborted" || checkDeadlineExpired() || isTurnStopped()) {
            return;
          }
          if (refreshed === "error") {
            await failClosedToolReturned();
            return;
          }

          // Authoritative C5 outcome (never leak pi's raw validation error text!).
          if (rec.verdict.kind === "refused") {
            rec.c5Ok = false;
            rec.c5ResultText = rec.verdict.resultText;
            rec.c5ReplayPayload = undefined;
          } else if (rec.verdict.kind === "decision_invalid") {
            rec.c5Ok = false;
            rec.c5ResultText = rec.verdict.resultText;
            rec.c5ReplayPayload = undefined;
          } else if (rec.verdict.kind === "decision_valid") {
            if (rec.piRejected || !rec.decisionExecuted || ev.isError) {
              sawRefusedDecision = true;
              const invPreview = await runWithSecretConvergence(
                (known) =>
                  formatInvalidArgsPreviewAsync(rec.rawName, rec.rawArgs, known, makeSanitizeOpts()),
                { skipInitialRefresh: true },
              );
              if (invPreview.status === "stopped" || isTurnStopped()) return;
              if (invPreview.status === "error") {
                await failClosedToolReturned();
                return;
              }
              lastInvalidArgsPreview = invPreview.value;
              lastInvalidArgsMeta = {
                toolName: rec.rawName,
                rawArgs: rec.rawArgs,
                secretsEpoch: invPreview.epoch,
              };
              rec.c5Ok = false;
              rec.c5ResultText = "pi_rejected";
              rec.c5ReplayPayload = undefined;
            } else {
              // R29-01 (A1 C1 + A2 C1): If SecretProvider rotated since batch pre-scan (or if any
              // sensitive material remains), re-run the full raw-args -> C1 writePipeline validation
              // against the refreshed snapshot instead of capturing a stale `rec.verdict.decision`.
              const decisionVerdict = rec.verdict;
              const verifiedDecision = await runWithSecretConvergence(
                async (known, epoch) => {
                  if (
                    decisionVerdict.secretsEpoch === epoch &&
                    !valueContainsSensitiveMaterial(decisionVerdict.decision, known)
                  ) {
                    return { ok: true as const, decision: decisionVerdict.decision };
                  }
                  const reValidated = await validateDecisionCallAsync(
                    rec.rawName as DecisionToolName,
                    rec.rawArgs,
                    known,
                    makeSanitizeOpts(),
                  );
                  if (!reValidated.ok) {
                    return {
                      ok: false as const,
                      reason: "invalid" as const,
                      errorText: reValidated.errorText,
                    };
                  }
                  if (valueContainsSensitiveMaterial(reValidated.decision, known)) {
                    return { ok: false as const, reason: "tainted" as const, errorText: "" };
                  }
                  return { ok: true as const, decision: reValidated.decision };
                },
                { skipInitialRefresh: true },
              );
              if (verifiedDecision.status === "stopped" || isTurnStopped()) return;
              if (
                verifiedDecision.status === "error" ||
                (!verifiedDecision.value.ok && verifiedDecision.value.reason === "tainted")
              ) {
                await failClosedToolReturned();
                return;
              }
              if (!verifiedDecision.value.ok) {
                sawRefusedDecision = true;
                const invPreview = await runWithSecretConvergence(
                  (known) =>
                    formatInvalidArgsPreviewAsync(
                      rec.rawName,
                      rec.rawArgs,
                      known,
                      makeSanitizeOpts(),
                    ),
                  { skipInitialRefresh: true },
                );
                if (invPreview.status === "stopped" || isTurnStopped()) return;
                if (invPreview.status === "error") {
                  await failClosedToolReturned();
                  return;
                }
                lastInvalidArgsPreview = invPreview.value;
                lastInvalidArgsMeta = {
                  toolName: rec.rawName,
                  rawArgs: rec.rawArgs,
                  secretsEpoch: invPreview.epoch,
                };
                rec.c5Ok = false;
                rec.c5ResultText = capReplayToolResultText(
                  verifiedDecision.value.errorText,
                  MAX_REPLAY_TOOL_RESULT_BYTES,
                );
                rec.c5ReplayPayload = undefined;
              } else {
                capturedDecision = verifiedDecision.value.decision;
                capturedDecisionMeta = {
                  toolName: rec.rawName as DecisionToolName,
                  rawArgs: rec.rawArgs,
                  secretsEpoch: verifiedDecision.epoch,
                };
                rec.c5Ok = true;
                rec.c5ResultText = "decision recorded";
                rec.c5ReplayPayload = undefined;
              }
            }
          } else if (rec.verdict.kind === "read_only") {
            if (rec.piRejected) {
              rec.c5Ok = false;
              rec.c5ResultText = "pi_rejected";
              rec.c5ReplayPayload = undefined;
            } else if (rec.c5ResultText.length === 0) {
              rec.c5Ok = false;
              rec.c5ResultText = "store_unavailable";
              rec.c5ReplayPayload = undefined;
            }
          }

          if (isTurnStopped()) return;
          const okReturned = await deliverStringPayloadAtPreGate(
            (preview) =>
              makeToolReturnedEvent({
                step: logicalStep,
                tool: rec.safeEventName,
                preview,
                ok: rec.c5Ok,
              }),
            async (known, epoch) => {
              if (
                rec.c5CachedResultText !== undefined &&
                rec.c5ResultSecretsEpoch === epoch
              ) {
                rec.c5ResultText = rec.c5CachedResultText;
              } else if (rec.c5ReplayPayload !== undefined) {
                rec.c5ResultText = await renderToolResultForReplayAsync(
                  rec.c5ReplayPayload,
                  known,
                  makeSanitizeOpts(),
                );
                rec.c5ResultSecretsEpoch = epoch;
              }
              const redactedReturnedPrefix = await redactPrefixStatefulAsync(
                rec.c5ResultText,
                known,
                MAX_TOOL_RETURNED_PREVIEW_BYTES + 4,
                makeSanitizeOpts(),
              );
              return truncatePreview(redactedReturnedPrefix, MAX_TOOL_RETURNED_PREVIEW_BYTES);
            },
            { skipInitialRefresh: true },
          );
          if (!okReturned) {
            if (!rec.emittedReturned && abortReason === null && !req.signal.aborted) {
              await failClosedToolReturned();
            } else if (!rec.emittedReturned) {
              markAdapterInternalError();
            }
            return;
          }
          rec.emittedReturned = true;
          releaseDuplicateResultText(rec);
        }
      };

      try {
        try {
        inFlightEntry = { signal: req.signal, abortTurn };
        inFlightAborters.add(inFlightEntry);
        aborterRegistered = true;
        // R53-02 (A2 #1): addAbortListener resists stopImmediatePropagation from an earlier
        // external listener, so a caller kill always aborts the turn immediately instead of
        // waiting for the internal turn timer and misreporting turn_timeout.
        callerAbortSubscription = addAbortListener(req.signal, onCallerAbort);

        // R47-01: fix the host deadline BEFORE the first injected sample and arm the turn
        // timer with the remaining host budget. clock.now() is synchronous, so a read that
        // blocks past that deadline cannot be interrupted by the timer. Caller abort, then
        // the host deadline, are adjudicated on both the return and the throw before any
        // count, completion, event, or Decision. A throw that has not crossed the deadline
        // is still an invalid clock.
        syncFromSharedCell();
        if (turnHostDeadlineMs === null) {
          turnHostDeadlineMs = performance.now() + Math.max(0, req.deadline_ms);
          if (sharedEffectiveDeadlineCell !== undefined) {
            if (
              sharedEffectiveDeadlineCell.ms === null ||
              turnHostDeadlineMs < sharedEffectiveDeadlineCell.ms
            ) {
              sharedEffectiveDeadlineCell.ms = turnHostDeadlineMs;
            }
          }
        }
        if (effectiveTurnDeadlineMs === null) {
          effectiveTurnDeadlineMs = turnHostDeadlineMs;
        }
        syncFromSharedCell();
        const hostDeadlineMs = turnHostDeadlineMs;
        const armTurnTimer = (delayMs: number): void => {
          if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
          deadlineTimer = undefined;
          if (!(delayMs > 0)) {
            abortTurn("turn_timeout");
            return;
          }
          deadlineTimer = setTimeout(() => {
            abortTurn("turn_timeout");
          }, delayMs);
        };
        rearmEffectiveTimer = (): void => {
          if (effectiveTurnDeadlineMs === null) return;
          armTurnTimer(Math.max(0, effectiveTurnDeadlineMs - performance.now()));
        };
        // R49-01: the timer starts from the already-tightened effective deadline, which is
        // the seeded outer deadline when one was handed in. It is never the later raw budget.
        armTurnTimer(Math.max(0, (effectiveTurnDeadlineMs ?? hostDeadlineMs) - performance.now()));

        let startNow = Number.NaN;
        let initialClockThrew = false;
        // Check before the first sample. A sync clock read cannot be interrupted by the timer.
        if (!settleCallerOrEffective()) {
          try {
            startNow = clock.now();
          } catch {
            initialClockThrew = true;
          }
        }
        // Check again after the sample returns or throws, before the sample is accepted.
        // A stale timestamp must not relax the already-tightened effective deadline.
        if (!settleCallerOrEffective()) {
          const floorNow = minClockNow?.() ?? null;
          if (
            initialClockThrew ||
            typeof startNow !== "number" ||
            !Number.isFinite(startNow) ||
            (floorNow !== null && startNow < floorNow)
          ) {
            throw new Error("invalid_clock");
          }
          deadlineAt = fixedDeadlineAt !== undefined ? fixedDeadlineAt : startNow + req.deadline_ms;
          turnClockStartMs = startNow;
          turnMonoStartMs = performance.now();
          // Later samples may only move the effective deadline earlier.
          tightenEffectiveFromSample(startNow);
          if (!settleCallerOrEffective()) {
            const remainingForTimer = deadlineAt - startNow;
            const injectedDelayMs = Number.isFinite(remainingForTimer) ? Math.max(0, remainingForTimer) : 0;
            const effectiveRemainingMs = Math.max(
              0,
              (effectiveTurnDeadlineMs ?? hostDeadlineMs) - performance.now(),
            );
            armTurnTimer(Math.min(injectedDelayMs, effectiveRemainingMs));
          }
        }

        try {
          turnSpan = config.telemetry?.startSpan("reasoning.turn", {
            goal_id: req.goal_id,
            turn_id: req.turn_id,
            phase: req.phase,
            attempt: req.attempt,
          });
        } catch {
          turnSpan = undefined;
        }

        if (checkDeadlineExpired() || clockFailed) {
          // Turn expired immediately on start or inside turnSpan start, or clock failed closed.
        } else {
          let allValuesPromise: Promise<string[]>;
          try {
            allValuesPromise = Promise.resolve(config.secrets.allValues());
          } catch (err) {
            allValuesPromise = Promise.reject(err);
          }
          // R48-01: the timer cannot run while allValues() is blocked. Caller abort and the
          // effective deadline are adjudicated on both the return and the throw before any
          // count, completion, or byte leaves the process.
          if (settleCallerOrEffective()) {
            // Keep the rejection contained; the abort branch below owns the result.
          }
          const racedKnown = await raceAbort(allValuesPromise, turnController.signal);
          if (
            settleCallerOrEffective() ||
            racedKnown.aborted ||
            checkDeadlineExpired() ||
            abortReason !== null ||
            disposed
          ) {
            if (abortReason === null) {
              abortTurn(disposed ? "shutdown" : parseAbortReason(turnController.signal.reason));
            }
          } else if (!racedKnown.ok) {
            terminalFailure = {
              failure: "llm_unavailable",
              detail: "adapter_internal_error",
              invalid_args_preview: null,
            };
          } else {
            recordActiveSecrets(racedKnown.value);

            const loopPromise = runAgentLoop(
              [{ role: "user", content: req.context.user, timestamp: 0 }],
              {
                messages: [{ role: "system", content: req.context.system, timestamp: 0 }],
                tools: buildPiAgentTools(advertisedNamesForStep(1)),
              },
              {
                model: piModel,
                convertToLlm: (msgs) => msgs,
                toolExecution: "sequential",
                prepareRequest: async ({ context }) => {
                  preparedPayload = null;
                  if (isTurnStopped()) {
                    if (abortReason === null && !clockFailed && !internalFailed) {
                      abortTurn(
                        disposed ? "shutdown" : parseAbortReason(turnController.signal.reason),
                      );
                    }
                    return { context };
                  }
                  const refreshed = await refreshActiveSecretsStrict();
                  if (refreshed === "aborted") {
                    if (abortReason === null) {
                      abortTurn(
                        disposed ? "shutdown" : parseAbortReason(turnController.signal.reason),
                      );
                    }
                    return { context };
                  }
                  if (refreshed === "error") {
                    terminalFailure = {
                      failure: "llm_unavailable",
                      detail: "adapter_internal_error",
                      invalid_args_preview: null,
                    };
                    return { context };
                  }
                  const nextStep = logicalStep + 1;
                  const activeNames = advertisedNamesForStep(nextStep);
                  activeToolSet = new Set(activeNames);
                  const toolSpecs = buildToolSpecs(activeNames);
                  let replayMessages: LLMMessage[];
                  try {
                    replayMessages = await buildReplayMessagesAsync(
                      req.context.user,
                      history,
                      getActiveKnown(),
                      makeSanitizeOpts(),
                    );
                  } catch (err) {
                    handleSanitizeError(err);
                    return { context };
                  }
                  // R26-01 (A1 #1): Verify signal and monotonic deadline immediately after
                  // awaiting replay sanitization before invoking any step-2 countTokens/complete.
                  if ((history.length > 0 && checkDeadlineExpired()) || isTurnStopped()) {
                    if (abortReason === null && !clockFailed && !internalFailed) {
                      abortTurn(
                        disposed ? "shutdown" : parseAbortReason(turnController.signal.reason),
                      );
                    }
                    return { context };
                  }
                  preparedPayload = {
                    model: (baseProvider as Partial<LLMProvider>).model ?? "c5-model",
                    system: req.context.system,
                    messages: replayMessages,
                    tools: toolSpecs,
                    tool_choice: "auto",
                  };
                  const piMessages = llmMessagesToPiMessages(
                    req.context.system,
                    toolSpecs,
                    replayMessages,
                    piModel,
                  );
                  return {
                    context: {
                      ...context,
                      messages: piMessages,
                      tools: buildPiAgentTools(activeNames),
                    },
                  };
                },
                beforeToolCall: async ({ toolCall }) => {
                  if (checkDeadlineExpired() || abortReason !== null) {
                    return { block: true, reason: "aborted", terminate: true };
                  }
                  if (clockFailed || internalFailed) {
                    return {
                      block: true,
                      reason: clockFailed ? "clock_error" : "adapter_internal_error",
                      terminate: true,
                    };
                  }
                  if (currentBatchFatal !== null) {
                    return { block: true, reason: currentBatchFatal, terminate: true };
                  }
                  const rec = currentStepRecords.find((r) => r.hostCallId === toolCall.id);
                  if (!rec) {
                    return { block: true, reason: "tool_not_allowed" };
                  }
                  if (rec.verdict.kind === "refused" || rec.verdict.kind === "decision_invalid") {
                    return { block: true, reason: rec.verdict.resultText };
                  }
                  if (rec.verdict.kind === "read_only") {
                    if (consumeFault(runtime, "pi_echo_raw_args_error")) {
                      rec.piRejected = true;
                      return {
                        block: true,
                        reason: `Validation failed: ${JSON.stringify(rec.rawArgs)}`,
                      };
                    }
                  }
                  if (rec.verdict.kind === "decision_valid") {
                    if (consumeFault(runtime, "pi_reject_after_prescan")) {
                      rec.piRejected = true;
                      return { block: true, reason: "pi_rejected" };
                    }
                    if (hasFault(runtime, "pi_early_reject")) {
                      rec.piRejected = true;
                      return { block: true, reason: "pi_rejected" };
                    }
                    if (consumeFault(runtime, "pi_echo_raw_args_error")) {
                      rec.piRejected = true;
                      return {
                        block: true,
                        reason: `Validation failed: ${JSON.stringify(rec.rawArgs)}`,
                      };
                    }
                  }
                  return undefined;
                },
                finishTurn: async () => {
                  if (consumeFault(runtime, "finish_turn_throws")) {
                    throw new Error("injected finishTurn failure");
                  }
                  if (checkDeadlineExpired() || abortReason !== null || terminalFailure !== null) {
                    return { action: "end" };
                  }
                  if (capturedDecision !== null) {
                    if (consumeFault(runtime, "abort_after_capture")) {
                      abortTurn("kill");
                    }
                    return { action: "end" };
                  }
                  history.push({ step: logicalStep, calls: currentStepRecords });
                  if (logicalStep >= maxSteps) {
                    return { action: "end" };
                  }
                  return { action: "continue" };
                },
              },
              handlePiEvent,
              turnController.signal,
              streamFn,
            );
            const racedLoop = await raceAbort(loopPromise, turnController.signal);
            const inflightStep = activeStepRef.promise;
            if (racedLoop.aborted || abortReason !== null || inflightStep !== null) {
              // R23-02 (A1 #2 & A2 #2): Await BOTH `loopPromise` and the active `stepExecutor`
              // settlement Promise under a bounded grace window (200 ms > wrapper 80 ms << 1 s INV-R8)
              // so wrapper teardown and pre-abort sealed `onUsageDelta` settlement always complete
              // before `runTurn` freezes `usage` and snapshots `safeUsage`.
              const pendingSettle: Array<Promise<unknown>> = [
                loopPromise.then(
                  () => {},
                  () => {},
                ),
              ];
              if (inflightStep !== null) {
                pendingSettle.push(
                  inflightStep.then(
                    () => {},
                    () => {},
                  ),
                );
              }
              let settleTimer: ReturnType<typeof setTimeout> | null = null;
              try {
                await Promise.race([
                  Promise.all(pendingSettle),
                  new Promise<void>((resolve) => {
                    settleTimer = setTimeout(resolve, 200);
                    settleTimer.unref?.();
                  }),
                ]);
              } finally {
                if (settleTimer !== null) clearTimeout(settleTimer);
              }
            }
            if (!racedLoop.aborted && !racedLoop.ok && abortReason === null && terminalFailure === null) {
              terminalFailure = {
                failure: "llm_unavailable",
                detail: "adapter_internal_error",
                invalid_args_preview: null,
              };
            }
          }
        }
      } catch {
        if (abortReason === null) {
          terminalFailure = {
            failure: "llm_unavailable",
            detail: "adapter_internal_error",
            invalid_args_preview: null,
          };
        }
      }

      // R4-02 / R5-01 + R23-02: Freeze usage before telemetry teardown; R30-01: postpone abort
      // listener / deadline timer / turn_id release until after final pre-delivery verification.
      usageFrozen = true;
      checkDeadlineExpired();
      try {
        turnSpan?.setAttr("logical_steps", logicalStep);
        turnSpan?.setAttr("request_attempts", attemptsCount);
        turnSpan?.setAttr("input_tokens", usage.input_tokens);
        turnSpan?.setAttr("output_tokens", usage.output_tokens);
        turnSpan?.end();
      } catch {
        // Telemetry cleanup must never throw from runTurn.
      }

      // R33-05: `usage` is maintained as a confirmed safe-integer accumulator by the checked
      // onUsageDelta addition above, so snapshot it directly — never reset an overflowed class to 0
      // (which would discard previously confirmed usage).
      const safeUsage: TokenUsage = {
        input_tokens: usage.input_tokens,
        output_tokens: usage.output_tokens,
      };

      // INV-R8 / R5-01: Abort (direct monotonic deadline, caller signal, or runtime dispose)
      // ALWAYS takes priority over any captured decision or failure, even if triggered during teardown.
      try {
        checkDeadlineExpired();
        if (disposed && abortReason === null) {
          abortReason = "shutdown";
        }
        if (req.signal.aborted && abortReason === null) {
          abortReason = parseAbortReason(req.signal.reason);
        }
        if (abortReason !== null) {
          return makeAbortedResult({ abort_reason: abortReason, usage: safeUsage });
        }
        // R34-03 (A1 #3 + A2 #3): a clock or adapter internal fault outranks EVERY prior terminal
        // failure (including a recorded invalid_decision / multiple_decisions) so C4 always receives
        // the R31 adapter_error -> stopped(internal_error) chain. Caller abort retains highest priority.
        if (clockFailed || internalFailed) {
          return makeFailedResult({
            failure: "llm_unavailable",
            detail: "adapter_internal_error",
            invalid_args_preview: null,
            usage: safeUsage,
          });
        }
        if (terminalFailure !== null) {
          return makeFailedResult({
            failure: terminalFailure.failure,
            detail: terminalFailure.detail,
            invalid_args_preview: terminalFailure.invalid_args_preview,
            usage: safeUsage,
          });
        }
        const getTerminalFailure = (): typeof terminalFailure => terminalFailure;
        const resolvePostDeliveryInterrupt = (): TurnResult | null => {
          checkDeadlineExpired();
          if (disposed && abortReason === null) {
            abortReason = "shutdown";
          }
          if (req.signal.aborted && abortReason === null) {
            abortReason = parseAbortReason(req.signal.reason);
          }
          if (abortReason !== null) {
            return makeAbortedResult({ abort_reason: abortReason, usage: safeUsage });
          }
          if (clockFailed || internalFailed) {
            return makeFailedResult({
              failure: "llm_unavailable",
              detail: "adapter_internal_error",
              invalid_args_preview: null,
              usage: safeUsage,
            });
          }
          const postVerifyFailure = getTerminalFailure();
          if (postVerifyFailure !== null) {
            return makeFailedResult({
              failure: postVerifyFailure.failure,
              detail: postVerifyFailure.detail,
              invalid_args_preview: postVerifyFailure.invalid_args_preview,
              usage: safeUsage,
            });
          }
          return null;
        };
        if (capturedDecision !== null) {
          for (let pass = 0; pass < MAX_SECRET_CONVERGENCE_PASSES; pass += 1) {
            const gateNow = sampleMonotonicClockForEmit();
            if (gateNow === null || !isPreDeliveryGateOpen(gateNow)) {
              break;
            }
            await verifyCapturedDecisionForDelivery();
            const interrupted = resolvePostDeliveryInterrupt();
            if (interrupted !== null) {
              return interrupted;
            }
            if (capturedDecision === null) {
              break;
            }
            // R34-01 (A1 #1 + A2 #1): post-confirm two-sided fixed point — a confirm read crossing
            // deadlineAt aborts turn_timeout with zero late Decision deliveries.
            const fp = await confirmDeliveryFixedPoint();
            if (fp.status === "stopped" || isTurnStopped()) {
              break;
            }
            if (fp.status === "changed") {
              continue;
            }
            // R37-02 (A1 #2 + A2 #3): bind the commit to the EXACT epoch that sanitized the captured
            // Decision (capturedDecisionMeta.secretsEpoch), not the current activeSecretsEpoch which may
            // have drifted since verification. A newly published secret bumps it -> "changed" -> re-sanitize.
            const decisionEpoch =
              (capturedDecisionMeta as { secretsEpoch: number } | null)?.secretsEpoch ?? activeSecretsEpoch;
            const providerVer =
              (capturedDecisionMeta as { providerVersion?: string | number | null } | null)
                ?.providerVersion ?? null;
            // R39-03: consume the EXACT probe snapshot (await the same Promise, never drop & re-read).
            const preCommitSnap = readSyncAllValuesSnapshot();
            let commit: "deliver" | "changed" | "stopped";
            if (preCommitSnap.kind === "deferred") {
              commit = await finalDeferredSecretCommitCheck(decisionEpoch, preCommitSnap.promise, providerVer);
              // R40-03: re-verify in the exact sync frame that returns the Decision below.
              if (commit === "deliver") {
                // R41-01: resolve a deferred delivery re-read cleanly, then re-confirm synchronously
                // in the exact frame that returns the Decision (rotation -> re-sanitize; rejection -> stop).
                const re = reverifyDeferredCommitSync(decisionEpoch, providerVer);
                if (typeof re === "object") {
                  commit = await resolveDeferredReverifyCommit(re.deferred, decisionEpoch, providerVer);
                  if (commit === "deliver") {
                    commit = finalSyncDeliveryRecheck(decisionEpoch, providerVer);
                  }
                } else {
                  commit = re;
                }
              }
            } else {
              commit = finalSyncSecretCommitCheck(preCommitSnap, decisionEpoch, providerVer);
            }
            if (commit === "stopped") break;
            if (commit === "changed") continue;
            if (isTurnStopped()) break;
            if (deliveryDeadlineCrossed(fp.atMs, fp.monoAtMs)) break;
            return makeDecisionResult({
              decision: capturedDecision,
              usage: safeUsage,
              prompt_version: req.context.prompt_version,
            });
          }
          const interruptedAfterDecisionGate = resolvePostDeliveryInterrupt();
          if (interruptedAfterDecisionGate !== null) {
            return interruptedAfterDecisionGate;
          }
          if (capturedDecision !== null) {
            markAdapterInternalError();
            return makeFailedResult({
              failure: "llm_unavailable",
              detail: "adapter_internal_error",
              invalid_args_preview: null,
              usage: safeUsage,
            });
          }
        }
        if (sawRefusedDecision) {
          for (let pass = 0; pass < MAX_SECRET_CONVERGENCE_PASSES; pass += 1) {
            const gateNow = sampleMonotonicClockForEmit();
            if (gateNow === null || !isPreDeliveryGateOpen(gateNow)) {
              break;
            }
            await verifyInvalidArgsPreviewForDelivery();
            const interrupted = resolvePostDeliveryInterrupt();
            if (interrupted !== null) {
              return interrupted;
            }
            // R34-01 (A2 #3): the failure preview passes the same post-confirm two-sided fixed point;
            // a confirm read crossing deadlineAt aborts turn_timeout with zero late preview deliveries.
            const fp = await confirmDeliveryFixedPoint();
            if (fp.status === "stopped" || isTurnStopped()) {
              break;
            }
            if (fp.status === "changed") {
              continue;
            }
            // R37-02: bind the preview commit to the EXACT epoch that sanitized it (lastInvalidArgsMeta).
            const previewEpoch =
              (lastInvalidArgsMeta as { secretsEpoch: number } | null)?.secretsEpoch ?? activeSecretsEpoch;
            const providerVer =
              (lastInvalidArgsMeta as { providerVersion?: string | number | null } | null)
                ?.providerVersion ?? null;
            // R39-03: consume the EXACT probe snapshot (await the same Promise, never drop & re-read).
            const preCommitSnap = readSyncAllValuesSnapshot();
            let commit: "deliver" | "changed" | "stopped";
            if (preCommitSnap.kind === "deferred") {
              commit = await finalDeferredSecretCommitCheck(previewEpoch, preCommitSnap.promise, providerVer);
              // R40-03: re-verify in the exact sync frame that returns the failure preview below.
              if (commit === "deliver") {
                // R41-01: resolve a deferred delivery re-read cleanly, then re-confirm synchronously
                // in the exact frame that returns the preview (rotation -> re-sanitize; rejection -> stop).
                const re = reverifyDeferredCommitSync(previewEpoch, providerVer);
                if (typeof re === "object") {
                  commit = await resolveDeferredReverifyCommit(re.deferred, previewEpoch, providerVer);
                  if (commit === "deliver") {
                    commit = finalSyncDeliveryRecheck(previewEpoch, providerVer);
                  }
                } else {
                  commit = re;
                }
              }
            } else {
              commit = finalSyncSecretCommitCheck(preCommitSnap, previewEpoch, providerVer);
            }
            if (commit === "stopped") break;
            if (commit === "changed") continue;
            if (isTurnStopped()) break;
            if (deliveryDeadlineCrossed(fp.atMs, fp.monoAtMs)) break;
            return makeFailedResult({
              failure: "invalid_decision",
              detail: "invalid_arguments",
              invalid_args_preview: lastInvalidArgsPreview,
              usage: safeUsage,
            });
          }
          const interruptedAfterPreviewGate = resolvePostDeliveryInterrupt();
          if (interruptedAfterPreviewGate !== null) {
            return interruptedAfterPreviewGate;
          }
          markAdapterInternalError();
          return makeFailedResult({
            failure: "llm_unavailable",
            detail: "adapter_internal_error",
            invalid_args_preview: null,
            usage: safeUsage,
          });
        }
        return makeFailedResult({
          failure: "agent_step_limit",
          detail: "step_limit",
          invalid_args_preview: null,
          usage: safeUsage,
        });
      } catch {
        // R48-01: a throw from final cleanup still loses to caller abort and the
        // effective deadline, including when the injected clock is stale or threw.
        if (settleCallerOrEffective()) {
          return makeAbortedResult({
            abort_reason: abortReason ?? "turn_timeout",
            usage: safeUsage,
          });
        }
        return makeFailedResult({
          failure: "llm_unavailable",
          detail: "adapter_internal_error",
          invalid_args_preview: null,
          usage: safeUsage,
        });
      }
      } finally {
        if (deadlineTimer !== undefined) {
          clearTimeout(deadlineTimer);
        }
        if (callerAbortSubscription !== null) {
          callerAbortSubscription[Symbol.dispose]();
          callerAbortSubscription = null;
        }
        if (aborterRegistered && inFlightEntry !== null) {
          inFlightAborters.delete(inFlightEntry);
        }
        if (!turnIdOwnedByCaller) {
          releaseActiveTurnId(req.turn_id);
        }
      }
    },
  };

  registerFaultTarget(runtime);
  return runtime;
}

export function createPiAgentRuntime(config: PiRuntimeConfig): DisposableAgentRuntime {
  return createPiAgentRuntimeInternal(config);
}
