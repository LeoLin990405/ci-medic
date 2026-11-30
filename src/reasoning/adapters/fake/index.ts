// Minimal fake AgentRuntime and LLMProvider for test profile (zero pi, zero I/O).

import { makeAbortedResult, makeFailedResult, parseAbortReason } from "../../domain/turn-result.js";
import type {
  AgentRuntime,
  RunTurnInput,
  RunTurnOptions,
  TurnRequest,
  TurnResult,
} from "../../ports/contracts.js";
import type { LLMProvider, LLMStreamResult } from "../../ports/ports.js";
import type { DisposableLLMProvider } from "../pi/providers.js";
import type { ManagedAgentRuntime } from "../pi/scripted.js";

export interface FakeRuntimeConfig {
  results?: TurnResult[];
}

export interface FakeProviderConfig {
  responses?: LLMStreamResult[];
  input_tokens?: number;
}

export function createFakeAgentRuntime(config: FakeRuntimeConfig = {}): ManagedAgentRuntime {
  const queue = [...(config.results ?? [])];
  let index = 0;
  let disposed = false;

  const runtime: AgentRuntime = {
    async runTurn(
      reqOrInput: RunTurnInput | TurnRequest,
      maybeOpts?: RunTurnOptions,
    ): Promise<TurnResult> {
      const signal =
        maybeOpts?.signal ??
        (reqOrInput as Partial<RunTurnInput>).signal ??
        new AbortController().signal;
      const zero = { input_tokens: 0, output_tokens: 0 };
      if (disposed) {
        return makeAbortedResult({ abort_reason: "shutdown", usage: zero });
      }
      if (signal.aborted) {
        return makeAbortedResult({ abort_reason: parseAbortReason(signal.reason), usage: zero });
      }
      const next = queue[index];
      index += 1;
      if (!next) {
        return makeFailedResult({
          failure: "llm_unavailable",
          detail: "script_exhausted",
          invalid_args_preview: null,
          usage: zero,
        });
      }
      return next;
    },
  };

  return {
    runtime,
    async start(): Promise<void> {},
    async dispose(): Promise<void> {
      disposed = true;
    },
  };
}

export function createFakeLLMProvider(config: FakeProviderConfig = {}): DisposableLLMProvider {
  const responses = [...(config.responses ?? [])];
  const fixedTokens = config.input_tokens ?? 10;
  let index = 0;
  let disposed = false;

  const provider: LLMProvider = {
    providerId: "fake",
    hostKey: "fake",
    model: "fake-model",
    maxOutputTokens: 2048,
    marginPct: 10,
    marginAbs: 512,
    guardTokens: 2048,
    countTimeoutMs: 5000,
    attemptTimeoutMs: 60000,
    requiresApiKey: false,
    countsLocally: true,

    async countInputTokens(_payload, optsOrSignal) {
      const signal = optsOrSignal instanceof AbortSignal ? optsOrSignal : optsOrSignal.signal;
      if (disposed || signal.aborted) return { ok: false, error_kind: "aborted" };
      return { ok: true, input_tokens: fixedTokens };
    },

    async stream(_payload, optsOrSignal) {
      const signal = optsOrSignal instanceof AbortSignal ? optsOrSignal : optsOrSignal.signal;
      if (disposed || signal.aborted) return { ok: false, error_kind: "aborted" };
      const next = responses[index];
      index += 1;
      if (next) return next;
      return {
        ok: true,
        text: "fake",
        tool_calls: [],
        usage: { input_tokens: fixedTokens, output_tokens: 5 },
        stop_reason: "stop",
      };
    },
  };

  return {
    provider,
    async start(): Promise<void> {},
    async dispose(): Promise<void> {
      disposed = true;
    },
  };
}
