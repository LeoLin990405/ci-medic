// INV-R10: Validated constructors for TurnResult and TurnEvent using C1's contract validator.

import { InvalidValue, validator } from "../../shared-kernel/index.js";
import {
  ABORT_REASONS,
  type AbortReason,
  type Decision,
  type TokenUsage,
  type TurnEvent,
  type TurnFailureDetail,
  type TurnFailureKind,
  type TurnResult,
} from "../ports/contracts.js";
import { utf8ByteLength } from "./utf8.js";

const validateTurnResult = validator("ports/agent-runtime.v1.schema.json#/$defs/TurnResult");
const validateTurnEvent = validator("ports/agent-runtime.v1.schema.json#/$defs/TurnEvent");

const ABORT_REASON_SET: ReadonlySet<string> = new Set(ABORT_REASONS);

export const MAX_TOOL_CALLED_PREVIEW_BYTES = 8192;
export const MAX_TOOL_RETURNED_PREVIEW_BYTES = 2048;
export const MAX_INVALID_ARGS_PREVIEW_BYTES = 2048;

function assertValidTurnResult(candidate: TurnResult): TurnResult {
  const res = validateTurnResult(candidate);
  if (!res.ok) {
    const summary = res.errors.map((e) => `${e.path}:${e.code}`).join(",");
    throw new InvalidValue(`invalid TurnResult: ${summary}`);
  }
  if (
    candidate.kind === "failed" &&
    candidate.invalid_args_preview !== null &&
    utf8ByteLength(candidate.invalid_args_preview) > MAX_INVALID_ARGS_PREVIEW_BYTES
  ) {
    throw new InvalidValue("invalid TurnResult: /invalid_args_preview:max_bytes");
  }
  return candidate;
}

function assertValidTurnEvent(candidate: TurnEvent, maxBytes: number): TurnEvent {
  const res = validateTurnEvent(candidate);
  if (!res.ok) {
    const summary = res.errors.map((e) => `${e.path}:${e.code}`).join(",");
    throw new InvalidValue(`invalid TurnEvent: ${summary}`);
  }
  if (utf8ByteLength(candidate.preview) > maxBytes) {
    throw new InvalidValue("invalid TurnEvent: /preview:max_bytes");
  }
  return candidate;
}

export function makeDecisionResult(input: {
  decision: Decision;
  usage: TokenUsage;
  prompt_version: string;
}): Extract<TurnResult, { kind: "decision" }> {
  const candidate: Extract<TurnResult, { kind: "decision" }> = {
    kind: "decision",
    decision: input.decision,
    usage: {
      input_tokens: input.usage.input_tokens,
      output_tokens: input.usage.output_tokens,
    },
    prompt_version: input.prompt_version,
  };
  return assertValidTurnResult(candidate) as Extract<TurnResult, { kind: "decision" }>;
}

export function makeFailedResult(input: {
  failure: TurnFailureKind;
  detail: TurnFailureDetail;
  invalid_args_preview: string | null;
  usage: TokenUsage;
}): Extract<TurnResult, { kind: "failed" }> {
  const candidate: Extract<TurnResult, { kind: "failed" }> = {
    kind: "failed",
    failure: input.failure,
    detail: input.detail,
    invalid_args_preview: input.invalid_args_preview,
    usage: {
      input_tokens: input.usage.input_tokens,
      output_tokens: input.usage.output_tokens,
    },
  };
  return assertValidTurnResult(candidate) as Extract<TurnResult, { kind: "failed" }>;
}

export function makeAbortedResult(input: {
  abort_reason: AbortReason;
  usage: TokenUsage;
}): Extract<TurnResult, { kind: "aborted" }> {
  const candidate: Extract<TurnResult, { kind: "aborted" }> = {
    kind: "aborted",
    abort_reason: input.abort_reason,
    usage: {
      input_tokens: input.usage.input_tokens,
      output_tokens: input.usage.output_tokens,
    },
  };
  return assertValidTurnResult(candidate) as Extract<TurnResult, { kind: "aborted" }>;
}

export function makeToolCalledEvent(input: {
  step: number;
  tool: string;
  preview: string;
}): TurnEvent {
  return assertValidTurnEvent(
    {
      kind: "tool_called",
      step: input.step,
      tool: input.tool,
      preview: input.preview,
    },
    MAX_TOOL_CALLED_PREVIEW_BYTES,
  );
}

export function makeToolReturnedEvent(input: {
  step: number;
  tool: string;
  preview: string;
  ok: boolean;
}): TurnEvent {
  return assertValidTurnEvent(
    {
      kind: "tool_returned",
      step: input.step,
      tool: input.tool,
      preview: input.preview,
      ok: input.ok,
    },
    MAX_TOOL_RETURNED_PREVIEW_BYTES,
  );
}

export function parseAbortReason(reason: unknown): AbortReason {
  if (reason !== undefined && reason !== null) {
    try {
      const text = String(reason);
      if (ABORT_REASON_SET.has(text)) {
        return text as AbortReason;
      }
    } catch {
      // Fall back cleanly to "shutdown" if converting reason to string throws.
    }
  }
  return "shutdown";
}
