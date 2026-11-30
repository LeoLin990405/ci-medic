// Read-only tool execution (C5-TOOL-01, INV-R4, INV-R6, INV-R7).
// All 4 read-only tools read exclusively through GoalView and perform zero writes.

import {
  expandKnownSecretsForLineEndings,
  findExtraKeyPaths,
  htmlEscapedUtf8ByteLength,
  jsonStringUtf8ByteLength,
  precomputeSecretIndex,
  redactEventTextPreSerializeStrictAsync,
  redactFullChunkedAsync,
  redactParsedEventPreSerializeStrictAsync,
  redactJsonValue,
  redactLineRangeAsync,
  redactSafe,
  SanitizationClockError,
  sliceByJsonStringBytes,
  trimTrailingIncompleteHtmlEntity,
  wrapAlreadyRedactedUntrustedAsync,
  wrapAndBoundUntrustedLinesAsync,
  type AsyncSanitizeOptions,
  type PrecomputedSecretIndex,
} from "../domain/sanitization.js";
import { READ_ONLY_TOOL_SCHEMAS } from "../domain/tool-schemas.js";
import { sliceUtf8Prefix, utf8ByteLength } from "../domain/utf8.js";
import type { ReadOnlyToolName } from "../ports/contracts.js";
import {
  ArtifactCorruptError,
  ReasoningAbortError,
  type GoalView,
  type Logger,
  type MonotonicClock,
} from "../ports/ports.js";
import { raceAbort } from "./abort.js";
import {
  artifactOwnershipOk,
  artifactPointerSha,
  classifyParsedEventOwnership,
  eventPointerId,
  expectedTenantId,
  scanEventLinesWithinBudget,
  sideChannelMatches,
  taskOwnershipOk,
} from "./ownership.js";

export const MAX_TOOL_RESULT_BYTES = 16384;
export const MAX_REPLAY_PAYLOAD_RETAINED_BYTES = 128 * 1024;
export const MAX_TURN_REPLAY_RETAINED_BYTES = MAX_REPLAY_PAYLOAD_RETAINED_BYTES * 32;
export const MAX_REPLAY_BODY_WINDOW_BYTES = 24 * 1024;
const MAX_STRUCTURAL_EVENT_BYTES = 2 * 1024 * 1024;

const DEFAULT_MAX_LINES = 100;
const MAX_ALLOWED_LINES = 200;
const MAX_GOAL_EVIDENCE_RETAINED_BYTES = 16 * 1024;
const MAX_GOAL_OBJECTIVE_RETAINED_BYTES = 8 * 1024;
const MAX_GOAL_SCOPE_RETAINED_BYTES = 4 * 1024;
const MAX_TASK_ARTIFACTS_RETAINED_BYTES = 16 * 1024;
const MAX_JSON_REPLAY_RETAINED_BYTES = 24 * 1024;

const TASK_ID_RE = /^t_[0-9A-HJKMNP-TV-Z]{26}$/;
const POINTER_RE =
  /^(artifact:[0-9a-f]{64}|event:e_[0-9A-HJKMNP-TV-Z]{26})(?:#L([0-9]{1,7})(?:-L([0-9]{1,7}))?)?$/;

/**
 * R28-03 (A2 Imp #2): Distinct internal error thrown when read-only tool sanitization or
 * formatting fails AFTER `GoalView` storage returned successfully, ensuring R31 classifies it
 * as `adapter_internal_error` rather than impersonating `store_unavailable` (`C5-RT-01a`).
 */
export class ToolSanitizationError extends Error {
  constructor(cause?: unknown) {
    super("tool_sanitization_error", { cause });
    this.name = "ToolSanitizationError";
  }
}

export interface ReadOnlyToolContext {
  goal_id: string;
  /** Bound tenant for this turn/runtime (C5-GV-01 / C5-TOOL-01). Defaults to "default". */
  tenant_id?: string;
  goalView: GoalView;
  known: readonly string[];
  logger: Logger;
  clock?: MonotonicClock;
  deadlineAt?: number;
}

export interface ReadOnlyToolResult {
  ok: boolean;
  content: string;
}

/**
 * R27-01 + R28-03 (A2 C2 / A1 Imp #1): Preserves a strictly bounded (`<= 32 KiB` per call)
 * unescaped structured tool replay window alongside exact omitted escaped-byte counts so
 * mid-turn secret rotation re-redacts unescaped inner content and reserves exact
 * `<untrusted ...>...</untrusted>` envelope bytes within `<= 16 KiB` without retaining multi-MiB
 * raw artifact strings in turn heap.
 */
export type StructuredToolReplay =
  | {
      readonly kind: "untrusted_text";
      readonly rawBody: string;
      readonly omittedEscapedBytes: number;
      readonly source: string;
      readonly id: string;
      readonly maxBytes: number;
    }
  | {
      readonly kind: "untrusted_event";
      readonly rawEventText: string;
      readonly source: string;
      readonly id: string;
      readonly maxBytes: number;
    }
  | {
      readonly kind: "get_goal";
      readonly structuralValue: Record<string, unknown>;
      readonly rawObjective: string;
      readonly omittedObjectiveEscapedBytes: number;
      readonly rawAllowedScope: readonly string[];
      readonly goalId: string;
      readonly maxBytes: number;
    }
  | {
      readonly kind: "task_result";
      readonly taskId: string;
      readonly role: unknown;
      readonly stepId: unknown;
      readonly state: unknown;
      readonly failure: unknown;
      readonly exitReason: unknown;
      readonly diffArtifact: unknown;
      readonly argvArtifact: unknown;
      readonly allArtifacts: readonly string[];
      readonly totalArtifactsCount: number;
      readonly reviewOutcome: unknown;
      readonly rawUntrustedBody: string | null;
      readonly omittedUntrustedEscapedBytes: number;
      readonly maxBytes: number;
    }
  | {
      readonly kind: "json";
      readonly value: unknown;
      readonly maxBytes: number;
    };

export interface DetailedReadOnlyToolResult extends ReadOnlyToolResult {
  replayPayload?: StructuredToolReplay | undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function capText(text: string, maxBytes: number): string {
  if (utf8ByteLength(text) <= maxBytes) return text;
  return sliceUtf8Prefix(text, maxBytes);
}

function boundTextForReplayWindow(
  rawText: string,
  maxJsonBodyBytes: number,
  priorOmittedEscapedBytes = 0,
): { text: string; omittedEscapedBytes: number } {
  const limit = Math.max(0, Math.floor(maxJsonBodyBytes));
  if (jsonStringUtf8ByteLength(rawText) <= limit) {
    return { text: rawText, omittedEscapedBytes: priorOmittedEscapedBytes };
  }
  let kept = limit > 0 ? sliceByJsonStringBytes(rawText, limit) : "";
  if (kept.length > 0) {
    kept = trimTrailingIncompleteHtmlEntity(kept);
  }
  const removedTail = rawText.slice(kept.length);
  return {
    text: kept,
    omittedEscapedBytes: priorOmittedEscapedBytes + htmlEscapedUtf8ByteLength(removedTail),
  };
}

function boundStringArrayByBytes(items: readonly string[], maxJsonBytes: number): string[] {
  const out: string[] = [];
  let used = 2;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    const itemBytes = utf8ByteLength(JSON.stringify(item)) + (out.length > 0 ? 1 : 0);
    if (used + itemBytes > maxJsonBytes) {
      break;
    }
    out.push(item);
    used += itemBytes;
  }
  return out;
}

export function measureReplayPayloadBytes(payload: StructuredToolReplay): number {
  return utf8ByteLength(JSON.stringify(payload));
}

function computeUntrustedTextJsonBodyBudget(
  source: string,
  id: string,
  maxBytes: number,
): number {
  const emptyEnvelope: StructuredToolReplay = {
    kind: "untrusted_text",
    rawBody: "",
    omittedEscapedBytes: 999_999_999_999,
    source,
    id,
    maxBytes,
  };
  return Math.max(0, MAX_REPLAY_PAYLOAD_RETAINED_BYTES - measureReplayPayloadBytes(emptyEnvelope));
}

/**
 * R29-03 (A2 Imp #1): Unified per-call serialized JSON cap guard ensuring EVERY retained
 * `StructuredToolReplay` satisfies `measureReplayPayloadBytes(payload) <= 32_768` without
 * dropping spec-compliant `<= 16 KiB` output, `get_goal.evidence`, or `task_result.artifacts`.
 */
function enforcePerCallReplayCap(payload: StructuredToolReplay): StructuredToolReplay {
  const curBytes = measureReplayPayloadBytes(payload);
  if (curBytes <= MAX_REPLAY_PAYLOAD_RETAINED_BYTES) {
    return payload;
  }
  const excess = curBytes - MAX_REPLAY_PAYLOAD_RETAINED_BYTES;
  switch (payload.kind) {
    case "untrusted_text": {
      const targetJsonBodyBytes = Math.max(0, jsonStringUtf8ByteLength(payload.rawBody) - excess - 16);
      const bounded = boundTextForReplayWindow(
        payload.rawBody,
        targetJsonBodyBytes,
        payload.omittedEscapedBytes,
      );
      return {
        ...payload,
        rawBody: bounded.text,
        omittedEscapedBytes: bounded.omittedEscapedBytes,
      };
    }

    case "untrusted_event": {
      const targetJsonBodyBytes = computeUntrustedTextJsonBodyBudget(
        payload.source,
        payload.id,
        payload.maxBytes,
      );
      const bounded = boundTextForReplayWindow(payload.rawEventText, targetJsonBodyBytes, 0);
      return {
        kind: "untrusted_text",
        rawBody: bounded.text,
        omittedEscapedBytes: bounded.omittedEscapedBytes,
        source: payload.source,
        id: payload.id,
        maxBytes: payload.maxBytes,
      };
    }

    case "get_goal": {
      const targetObjBytes = Math.max(0, jsonStringUtf8ByteLength(payload.rawObjective) - excess - 16);
      const boundedObj = boundTextForReplayWindow(
        payload.rawObjective,
        targetObjBytes,
        payload.omittedObjectiveEscapedBytes,
      );
      let next: StructuredToolReplay = {
        ...payload,
        rawObjective: boundedObj.text,
        omittedObjectiveEscapedBytes: boundedObj.omittedEscapedBytes,
      };
      if (measureReplayPayloadBytes(next) > MAX_REPLAY_PAYLOAD_RETAINED_BYTES) {
        const remainingForScope = Math.max(
          2,
          MAX_REPLAY_PAYLOAD_RETAINED_BYTES -
            measureReplayPayloadBytes({ ...next, rawAllowedScope: [] }),
        );
        next = {
          ...next,
          rawAllowedScope: boundStringArrayByBytes(payload.rawAllowedScope, remainingForScope),
        };
      }
      return next;
    }

    case "task_result": {
      if (payload.rawUntrustedBody === null) {
        return payload;
      }
      const targetBodyBytes = Math.max(
        0,
        jsonStringUtf8ByteLength(payload.rawUntrustedBody) - excess - 16,
      );
      const bounded = boundTextForReplayWindow(
        payload.rawUntrustedBody,
        targetBodyBytes,
        payload.omittedUntrustedEscapedBytes,
      );
      return {
        ...payload,
        rawUntrustedBody: bounded.text,
        omittedUntrustedEscapedBytes: bounded.omittedEscapedBytes,
      };
    }

    case "json":
      return payload;
  }
}

function checkExtraKeys(toolName: ReadOnlyToolName, rawArgs: unknown): string | null {
  if (!isPlainObject(rawArgs)) {
    return "invalid_arguments: /args type";
  }
  const extraPaths = findExtraKeyPaths(READ_ONLY_TOOL_SCHEMAS[toolName], rawArgs, "/args");
  if (extraPaths.length > 0) {
    return capText(
      `invalid_arguments: ${extraPaths.map((p) => `${p} additionalProperties`).join("; ")}`,
      MAX_TOOL_RESULT_BYTES,
    );
  }
  return null;
}

async function readFromGoalView<T>(
  fn: () => Promise<T>,
  toolName: ReadOnlyToolName,
  ctx: ReadOnlyToolContext,
  signal: AbortSignal,
): Promise<{ ok: true; value: T } | { ok: false; result: DetailedReadOnlyToolResult }> {
  try {
    const value = await raceAbort(fn, signal);
    return { ok: true, value };
  } catch (err) {
    if (err instanceof ReasoningAbortError || signal.aborted) {
      throw new ReasoningAbortError();
    }
    if (
      err instanceof ArtifactCorruptError ||
      (err instanceof Error && err.name === "ArtifactCorrupt")
    ) {
      ctx.logger.warn({ detail: { goal_id: ctx.goal_id, tool: toolName } }, "artifact_corrupt");
      return { ok: false, result: { ok: false, content: "artifact_corrupt" } };
    }
    // Any StoreUnavailable or storage error maps safely without leaking raw details (C5-RT-01a).
    return { ok: false, result: { ok: false, content: "store_unavailable" } };
  }
}

/**
 * Renders a structured read-only tool result using the latest active secret set, always:
 * 1. Redacting raw unescaped body text (including pre-HTML-escaped secrets) BEFORE HTML/JSON escaping;
 * 2. Reserving exact `<untrusted ...>...</untrusted>` tag bytes before truncating within `maxBytes`.
 */
export async function renderToolResultForReplayAsync(
  payload: StructuredToolReplay,
  known: readonly string[],
  opts: AsyncSanitizeOptions,
  precomputed?: PrecomputedSecretIndex,
): Promise<string> {
  const index = precomputed ?? precomputeSecretIndex(known);
  const { expandedKnown, precomputedSeeds } = index;

  switch (payload.kind) {
    case "untrusted_text": {
      const reRedacted = await redactFullChunkedAsync(payload.rawBody, known, opts, index);
      return wrapAlreadyRedactedUntrustedAsync(reRedacted, {
        ...opts,
        source: payload.source,
        id: payload.id,
        maxBytes: payload.maxBytes,
        extraOmittedEscapedBytes: payload.omittedEscapedBytes,
      });
    }

    case "untrusted_event": {
      const preSerialized = await redactEventTextPreSerializeStrictAsync(
        payload.rawEventText,
        known,
        opts,
        index,
      );
      if (!preSerialized.ok) {
        return "adapter_internal_error";
      }
      return wrapAlreadyRedactedUntrustedAsync(preSerialized.text, {
        ...opts,
        source: payload.source,
        id: payload.id,
        maxBytes: payload.maxBytes,
      });
    }

    case "get_goal": {
      const safeStructural = redactJsonValue(
        payload.structuralValue,
        expandedKnown,
        precomputedSeeds,
      );
      const structural = JSON.stringify(safeStructural);
      const structuralBytes = utf8ByteLength(structural);
      if (structuralBytes >= payload.maxBytes) {
        return capText(structural, payload.maxBytes);
      }
      const remaining = Math.max(0, payload.maxBytes - structuralBytes - 1);
      const safeScope = payload.rawAllowedScope.map(
        (entry) => redactSafe(entry, expandedKnown, precomputedSeeds).text,
      );
      const objectiveBody = await redactFullChunkedAsync(
        `objective: ${payload.rawObjective}\nallowed_scope: ${JSON.stringify(safeScope)}`,
        known,
        opts,
        index,
      );
      const objectiveBlock = await wrapAlreadyRedactedUntrustedAsync(objectiveBody, {
        ...opts,
        source: "objective",
        id: payload.goalId,
        maxBytes: Math.min(4096, remaining),
        extraOmittedEscapedBytes: payload.omittedObjectiveEscapedBytes,
      });
      return objectiveBlock.length > 0 ? `${structural}\n${objectiveBlock}` : structural;
    }

    case "task_result": {
      const redactedUntrusted =
        payload.rawUntrustedBody !== null
          ? await redactFullChunkedAsync(payload.rawUntrustedBody, known, opts, index)
          : null;
      const hasUntrusted = redactedUntrusted !== null;
      const untrustedReserve = hasUntrusted
        ? Math.min(
            4096,
            Math.max(
              512,
              utf8ByteLength(redactedUntrusted) + payload.omittedUntrustedEscapedBytes + 128,
            ),
          )
        : 0;
      const maxStructuralBytes = Math.max(
        256,
        payload.maxBytes - (hasUntrusted ? untrustedReserve + 1 : 0),
      );

      const safeTaskId = redactSafe(payload.taskId, expandedKnown, precomputedSeeds).text;
      const safeRole = redactJsonValue(payload.role, expandedKnown, precomputedSeeds);
      const safeStepId = redactJsonValue(payload.stepId, expandedKnown, precomputedSeeds);
      const safeState = redactJsonValue(payload.state, expandedKnown, precomputedSeeds);
      const safeFailure = redactJsonValue(payload.failure, expandedKnown, precomputedSeeds);
      const safeExitReason = redactJsonValue(payload.exitReason, expandedKnown, precomputedSeeds);
      const safeDiffArtifact = redactJsonValue(
        payload.diffArtifact,
        expandedKnown,
        precomputedSeeds,
      );
      const safeArgvArtifact = redactJsonValue(
        payload.argvArtifact,
        expandedKnown,
        precomputedSeeds,
      );
      const safeReviewOutcome = redactJsonValue(
        payload.reviewOutcome,
        expandedKnown,
        precomputedSeeds,
      );
      const safeArtifacts = payload.allArtifacts.map(
        (a) => redactSafe(a, expandedKnown, precomputedSeeds).text,
      );
      const totalArtifacts = Math.max(payload.totalArtifactsCount, safeArtifacts.length);

      const buildStructural = (artifacts: readonly string[], truncated: number): string =>
        JSON.stringify({
          task_id: safeTaskId,
          role: safeRole,
          step_id: safeStepId,
          state: safeState,
          failure: safeFailure,
          exit_reason: safeExitReason,
          diff_artifact: safeDiffArtifact,
          argv_artifact: safeArgvArtifact,
          worker_output_artifacts: artifacts,
          ...(truncated > 0 ? { worker_output_artifacts_truncated: truncated } : {}),
          review_outcome: safeReviewOutcome,
        });

      const baseTruncated = Math.max(0, totalArtifacts - safeArtifacts.length);
      let structural = buildStructural(safeArtifacts, baseTruncated);
      if (utf8ByteLength(structural) > maxStructuralBytes) {
        let lo = 0;
        let hi = safeArtifacts.length;
        while (lo < hi) {
          const mid = Math.ceil((lo + hi) / 2);
          const candidate = buildStructural(
            safeArtifacts.slice(0, mid),
            totalArtifacts - mid,
          );
          if (utf8ByteLength(candidate) <= maxStructuralBytes) {
            lo = mid;
          } else {
            hi = mid - 1;
          }
        }
        structural = buildStructural(safeArtifacts.slice(0, lo), totalArtifacts - lo);
        if (utf8ByteLength(structural) > maxStructuralBytes) {
          structural = capText(structural, maxStructuralBytes);
        }
      }

      if (!hasUntrusted) {
        return capText(structural, payload.maxBytes);
      }
      const structuralBytes = utf8ByteLength(structural);
      if (structuralBytes >= payload.maxBytes) {
        return capText(structural, payload.maxBytes);
      }
      const room = Math.max(0, payload.maxBytes - structuralBytes - 1);
      const wrapped = await wrapAlreadyRedactedUntrustedAsync(redactedUntrusted, {
        ...opts,
        source: "task_result",
        id: payload.taskId,
        maxBytes: room,
        extraOmittedEscapedBytes: payload.omittedUntrustedEscapedBytes,
      });
      return wrapped.length > 0 ? `${structural}\n${wrapped}` : structural;
    }

    case "json": {
      const safeVal = redactJsonValue(payload.value, expandedKnown, precomputedSeeds);
      return capText(JSON.stringify(safeVal), payload.maxBytes);
    }
  }
}

export async function executeReadOnlyToolDetailed(
  toolName: ReadOnlyToolName,
  rawArgs: unknown,
  ctx: ReadOnlyToolContext,
  signal: AbortSignal,
): Promise<DetailedReadOnlyToolResult> {
  if (signal.aborted) throw new ReasoningAbortError();

  const extraErr = checkExtraKeys(toolName, rawArgs);
  if (extraErr !== null) {
    return { ok: false, content: extraErr };
  }
  const args = rawArgs as Record<string, unknown>;
  const expandedKnown = expandKnownSecretsForLineEndings(ctx.known);
  const precomputedIndex = precomputeSecretIndex(ctx.known);
  const sanitizeOpts: AsyncSanitizeOptions = {
    signal,
    clock: ctx.clock,
    deadlineAt: ctx.deadlineAt,
    yieldTick: () =>
      new Promise<void>((resolve) => {
        if (typeof setImmediate === "function") setImmediate(resolve);
        else setTimeout(resolve, 0);
      }),
  };

  const runSanitizePhase = async (
    fn: () => Promise<DetailedReadOnlyToolResult>,
  ): Promise<DetailedReadOnlyToolResult> => {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof SanitizationClockError) {
        throw err;
      }
      if (err instanceof ReasoningAbortError || signal.aborted) {
        throw new ReasoningAbortError();
      }
      throw new ToolSanitizationError(err);
    }
  };

  switch (toolName) {
    case "get_goal": {
      const goalRead = await readFromGoalView(
        () => ctx.goalView.getGoal(ctx.goal_id, signal),
        toolName,
        ctx,
        signal,
      );
      if (!goalRead.ok) return goalRead.result;
      const goal = goalRead.value;
      // R51-01 (A2 #1): Fail closed before constructing any tool result / audit / replay
      // payload when GoalView returns a foreign goal_id or tenant_id (C5-TOOL-01, C5-GV-01, INV-R5).
      // Never backfill missing ownership from the returned view onto ctx — mismatch and missing
      // both yield store_unavailable with zero foreign bytes retained.
      const expectedTenantId =
        typeof ctx.tenant_id === "string" && ctx.tenant_id.length > 0 ? ctx.tenant_id : "default";
      const returnedGoalId = goal.goal_id ?? (goal as unknown as { id?: string }).id;
      const returnedTenantId = goal.tenant_id;
      if (
        typeof returnedGoalId !== "string" ||
        returnedGoalId.length === 0 ||
        returnedGoalId !== ctx.goal_id ||
        typeof returnedTenantId !== "string" ||
        returnedTenantId.length === 0 ||
        returnedTenantId !== expectedTenantId
      ) {
        return { ok: false, content: "store_unavailable" };
      }

      return runSanitizePhase(async () => {
        const goalId = returnedGoalId;
        const allowedScope =
          goal.allowed_scope ??
          (goal as unknown as { target?: { allowed_scope?: string[] } }).target?.allowed_scope ??
          [];
        const rawEvidence = Array.isArray(goal.evidence) ? goal.evidence : [];
        const boundedEvidence = boundStringArrayByBytes(
          rawEvidence.filter((e): e is string => typeof e === "string"),
          MAX_GOAL_EVIDENCE_RETAINED_BYTES,
        );
        const structuralValue: Record<string, unknown> = {
          goal_id: goalId,
          fixture:
            goal.fixture ??
            (goal as unknown as { target?: { fixture?: string } }).target?.fixture ??
            "",
          scenario:
            goal.scenario ??
            (goal as unknown as { target?: { scenario?: string | null } }).target?.scenario ??
            null,
          state: goal.state,
          budget: goal.budget,
          spent: goal.spent,
          evidence: boundedEvidence,
        };
        const boundedScope = boundStringArrayByBytes(
          [...allowedScope],
          MAX_GOAL_SCOPE_RETAINED_BYTES,
        );
        const goalEnvelopeBase: StructuredToolReplay = {
          kind: "get_goal",
          structuralValue,
          rawObjective: "",
          omittedObjectiveEscapedBytes: 999_999_999_999,
          rawAllowedScope: boundedScope,
          goalId,
          maxBytes: MAX_TOOL_RESULT_BYTES,
        };
        const maxObjJsonBytes = Math.min(
          MAX_GOAL_OBJECTIVE_RETAINED_BYTES,
          Math.max(0, MAX_REPLAY_PAYLOAD_RETAINED_BYTES - measureReplayPayloadBytes(goalEnvelopeBase)),
        );
        const boundedObjective = boundTextForReplayWindow(goal.objective ?? "", maxObjJsonBytes);
        const replayPayload = enforcePerCallReplayCap({
          kind: "get_goal",
          structuralValue,
          rawObjective: boundedObjective.text,
          omittedObjectiveEscapedBytes: boundedObjective.omittedEscapedBytes,
          rawAllowedScope: boundedScope,
          goalId,
          maxBytes: MAX_TOOL_RESULT_BYTES,
        });
        const content = await renderToolResultForReplayAsync(
          replayPayload,
          ctx.known,
          sanitizeOpts,
          precomputedIndex,
        );
        return { ok: true, content, replayPayload };
      });
    }

    case "list_tasks": {
      const tasksRead = await readFromGoalView(
        () => ctx.goalView.listTasks(ctx.goal_id, signal),
        toolName,
        ctx,
        signal,
      );
      if (!tasksRead.ok) return tasksRead.result;
      const tasks = tasksRead.value.filter((task) =>
        taskOwnershipOk(task, expectedTenantId(ctx.tenant_id), ctx.goal_id),
      );

      return runSanitizePhase(async () => {
        const boundedRows: Array<{
          task_id: string;
          role: unknown;
          step_id: unknown;
          state: unknown;
          failure: unknown;
        }> = [];
        let approxBytes = 32;
        for (let i = 0; i < tasks.length; i += 1) {
          const t = tasks[i]!;
          const row = {
            task_id: t.task_id ?? (t as unknown as { id?: string }).id ?? "",
            role: t.role,
            step_id: t.step_id ?? null,
            state: t.state,
            failure: t.failure ?? null,
          };
          const rowBytes = utf8ByteLength(JSON.stringify(row)) + 1;
          if (approxBytes + rowBytes > MAX_JSON_REPLAY_RETAINED_BYTES) {
            break;
          }
          boundedRows.push(row);
          approxBytes += rowBytes;
        }
        const replayPayload: StructuredToolReplay = {
          kind: "json",
          value: { total: tasks.length, tasks: boundedRows },
          maxBytes: MAX_TOOL_RESULT_BYTES,
        };
        const content = await renderToolResultForReplayAsync(
          replayPayload,
          ctx.known,
          sanitizeOpts,
          precomputedIndex,
        );
        return { ok: true, content, replayPayload };
      });
    }

    case "get_task_result": {
      const taskId = args["task_id"];
      if (typeof taskId !== "string" || !TASK_ID_RE.test(taskId)) {
        return { ok: false, content: "not_found" };
      }
      const taskRead = await readFromGoalView(
        () => ctx.goalView.getTaskResult(ctx.goal_id, taskId, signal),
        toolName,
        ctx,
        signal,
      );
      if (!taskRead.ok) return taskRead.result;
      const task = taskRead.value;
      if (task === null) {
        return { ok: false, content: "not_found" };
      }
      // R52-01: verify tenant, goal, and the requested task_id before any replay text is built.
      if (!taskOwnershipOk(task, expectedTenantId(ctx.tenant_id), ctx.goal_id, taskId)) {
        return { ok: false, content: "not_found" };
      }

      return runSanitizePhase(async () => {
        const taskRecord = task as unknown as Record<string, unknown>;
        const resolvedTaskId =
          task.task_id ?? (typeof taskRecord["id"] === "string" ? taskRecord["id"] : taskId);
        const nestedResult =
          taskRecord["result"] && typeof taskRecord["result"] === "object"
            ? (taskRecord["result"] as Record<string, unknown>)
            : null;
        const nestedReview =
          taskRecord["review"] && typeof taskRecord["review"] === "object"
            ? (taskRecord["review"] as Record<string, unknown>)
            : null;
        const untrustedParts: string[] = [];
        const rawChanged: unknown[] = Array.isArray(task.changed_files)
          ? (task.changed_files as unknown[])
          : Array.isArray(taskRecord["files"])
            ? (taskRecord["files"] as unknown[])
            : [];
        const filePaths = rawChanged
          .map((item) => {
            if (typeof item === "string") return item;
            if (item && typeof item === "object" && !Array.isArray(item)) {
              const p = (item as Record<string, unknown>)["path"];
              if (typeof p === "string") return p;
            }
            return null;
          })
          .filter((p): p is string => p !== null);
        if (filePaths.length > 0) {
          untrustedParts.push(`changed_files:\n${filePaths.join("\n")}`);
        }
        if (task.review_checks && task.review_checks.length > 0) {
          const checkLines = task.review_checks.map(
            (c) => `${c.id}: ${c.ok ? "ok" : "fail"} - ${c.detail}`,
          );
          untrustedParts.push(`review_checks:\n${checkLines.join("\n")}`);
        }
        if (task.summary) untrustedParts.push(`summary: ${task.summary}`);

        const rawArtifacts = Array.isArray(task.worker_output_artifacts)
          ? [...task.worker_output_artifacts]
          : [];
        const boundedArtifacts = boundStringArrayByBytes(
          rawArtifacts,
          MAX_TASK_ARTIFACTS_RETAINED_BYTES,
        );
        const exitReason =
          task.exit_reason ??
          (typeof nestedResult?.["exit_reason"] === "string"
            ? nestedResult["exit_reason"]
            : null);
        const reviewOutcome =
          task.review_outcome ??
          (typeof nestedReview?.["outcome"] === "string" ? nestedReview["outcome"] : null);
        const taskEnvelopeBase: StructuredToolReplay = {
          kind: "task_result",
          taskId: resolvedTaskId,
          role: task.role,
          stepId: task.step_id ?? null,
          state: task.state,
          failure: task.failure ?? null,
          exitReason,
          diffArtifact: task.diff_artifact ?? null,
          argvArtifact: task.argv_artifact ?? null,
          allArtifacts: boundedArtifacts,
          totalArtifactsCount: rawArtifacts.length,
          reviewOutcome,
          rawUntrustedBody: "",
          omittedUntrustedEscapedBytes: 999_999_999_999,
          maxBytes: MAX_TOOL_RESULT_BYTES,
        };
        const maxUntrustedJsonBytes = Math.max(
          0,
          MAX_REPLAY_PAYLOAD_RETAINED_BYTES - measureReplayPayloadBytes(taskEnvelopeBase),
        );
        const hasUntrusted = untrustedParts.length > 0;
        const boundedUntrusted = hasUntrusted
          ? boundTextForReplayWindow(untrustedParts.join("\n"), maxUntrustedJsonBytes)
          : null;

        const replayPayload = enforcePerCallReplayCap({
          kind: "task_result",
          taskId: resolvedTaskId,
          role: task.role,
          stepId: task.step_id ?? null,
          state: task.state,
          failure: task.failure ?? null,
          exitReason,
          diffArtifact: task.diff_artifact ?? null,
          argvArtifact: task.argv_artifact ?? null,
          allArtifacts: boundedArtifacts,
          totalArtifactsCount: rawArtifacts.length,
          reviewOutcome,
          rawUntrustedBody: boundedUntrusted !== null ? boundedUntrusted.text : null,
          omittedUntrustedEscapedBytes:
            boundedUntrusted !== null ? boundedUntrusted.omittedEscapedBytes : 0,
          maxBytes: MAX_TOOL_RESULT_BYTES,
        });
        const content = await renderToolResultForReplayAsync(
          replayPayload,
          ctx.known,
          sanitizeOpts,
          precomputedIndex,
        );
        return { ok: true, content, replayPayload };
      });
    }

    case "read_evidence": {
      const rawMax = args["max_lines"];
      let maxLines = DEFAULT_MAX_LINES;
      if (rawMax !== undefined) {
        if (
          typeof rawMax !== "number" ||
          !Number.isInteger(rawMax) ||
          rawMax < 1 ||
          rawMax > MAX_ALLOWED_LINES
        ) {
          return { ok: false, content: "max_lines invalid" };
        }
        maxLines = rawMax;
      }

      const rawPointer = args["pointer"];
      if (typeof rawPointer !== "string") {
        return { ok: false, content: "not_found" };
      }
      const match = POINTER_RE.exec(rawPointer);
      if (!match) {
        return { ok: false, content: "not_found" };
      }
      const basePointer = match[1]!;
      const startStr = match[2];
      const endStr = match[3];
      const hasRange = startStr !== undefined;

      if (basePointer.startsWith("event:")) {
        if (hasRange) {
          return { ok: false, content: "range invalid" };
        }
        const loadedRead = await readFromGoalView(
          () => ctx.goalView.readPointer(ctx.goal_id, basePointer, signal),
          toolName,
          ctx,
          signal,
        );
        if (!loadedRead.ok) return loadedRead.result;
        const loaded = loadedRead.value;
        if (loaded === null) {
          return { ok: false, content: "not_found" };
        }
        // R52-01: bind the pointer event_id against the JSON body before sanitization or wrapping.
        const expectedTenant = expectedTenantId(ctx.tenant_id);
        const pointedEventId = eventPointerId(basePointer);
        // R54-02 (A1 #2 + A2 #2): the requested event: pointer demands an event result —
        // reject a source/type mismatch and any cross-kind artifact identity fields.
        if (
          loaded.source !== "event" ||
          ("artifact_id" in loaded && loaded.artifact_id !== undefined) ||
          ("sha256" in loaded && loaded.sha256 !== undefined)
        ) {
          return { ok: false, content: "not_found" };
        }
        // R53-03 (A1 #2): accumulate the UTF-8 byte length and poll the abort signal BEFORE
        // joining or parsing, so an oversized event can never block the loop past a kill or
        // deadline. Fail closed with the fixed safe error code without materializing the body.
        const eventScan = scanEventLinesWithinBudget(
          loaded.lines,
          signal,
          MAX_STRUCTURAL_EVENT_BYTES,
        );
        if (eventScan.oversize) {
          throw new ToolSanitizationError("event_structural_oversize");
        }
        const rawEventText = loaded.lines.join("\n");
        // R53-03: ONE JSON.parse across ownership verification and structural redaction.
        let parsedEvent: unknown;
        let eventParseOk = true;
        try {
          parsedEvent = JSON.parse(rawEventText);
        } catch {
          eventParseOk = false;
        }
        const eventOwnership = eventParseOk
          ? classifyParsedEventOwnership(parsedEvent, expectedTenant, ctx.goal_id, pointedEventId)
          : "unparsed";
        if (
          eventOwnership === "reject" ||
          !sideChannelMatches(loaded, expectedTenant, ctx.goal_id, pointedEventId)
        ) {
          return { ok: false, content: "not_found" };
        }

        return runSanitizePhase(async () => {
          // R29-02 (A2 C2): Never skip JSON-decoded per-field redaction on > 24 KiB events.
          // Structurally redact all valid JSON events up to MAX_STRUCTURAL_EVENT_BYTES (2 MiB,
          // enforced by the pre-scan above); fail closed with a fixed safe error code if
          // unparseable so 0 raw/JSON-escaped secret bytes reach preview or outbound bodies.
          if (!eventParseOk) {
            throw new ToolSanitizationError("event_redact_failed");
          }
          const strict = await redactParsedEventPreSerializeStrictAsync(
            parsedEvent,
            ctx.known,
            sanitizeOpts,
            precomputedIndex,
          );

          if (eventScan.totalBytes <= MAX_REPLAY_BODY_WINDOW_BYTES) {
            const eventReplayPayload: StructuredToolReplay = {
              kind: "untrusted_event",
              rawEventText,
              source: "event",
              id: basePointer,
              maxBytes: MAX_TOOL_RESULT_BYTES,
            };
            if (measureReplayPayloadBytes(eventReplayPayload) <= MAX_REPLAY_PAYLOAD_RETAINED_BYTES) {
              const content = await wrapAlreadyRedactedUntrustedAsync(strict.text, {
                ...sanitizeOpts,
                source: "event",
                id: basePointer,
                maxBytes: MAX_TOOL_RESULT_BYTES,
              });
              return { ok: true, content, replayPayload: eventReplayPayload };
            }
          }

          // Large valid JSON event (> 24 KiB raw or > 32 KiB JSON-serialized, <= 2 MiB): structurally
          // redacted per decoded field above; wrap & retain a strictly bounded <= 32 KiB serialized
          // replay window (JSON-escaped secret variants in expandedKnown catch post-rotation secrets).
          const eventJsonBodyBudget = computeUntrustedTextJsonBodyBudget(
            "event",
            basePointer,
            MAX_TOOL_RESULT_BYTES,
          );
          const bounded = await wrapAndBoundUntrustedLinesAsync(strict.text.split("\n"), {
            ...sanitizeOpts,
            source: "event",
            id: basePointer,
            maxBytes: MAX_TOOL_RESULT_BYTES,
            maxRetainedJsonBodyBytes: eventJsonBodyBudget,
          });
          const replayPayload = enforcePerCallReplayCap({
            kind: "untrusted_text",
            rawBody: bounded.retainedBody,
            omittedEscapedBytes: bounded.omittedEscapedBytes,
            source: "event",
            id: basePointer,
            maxBytes: MAX_TOOL_RESULT_BYTES,
          });
          return { ok: true, content: bounded.wrapped, replayPayload };
        });
      }

      // Artifact pointer
      let startLine: number | undefined;
      let endLine: number | undefined;
      if (hasRange) {
        startLine = Number.parseInt(startStr, 10);
        endLine = endStr !== undefined ? Number.parseInt(endStr, 10) : startLine;
        if (startLine < 1 || endLine < startLine) {
          return { ok: false, content: "range invalid" };
        }
      }

      const loadedRead = await readFromGoalView(
        () => ctx.goalView.readPointer(ctx.goal_id, basePointer, signal),
        toolName,
        ctx,
        signal,
      );
      if (!loadedRead.ok) return loadedRead.result;
      const loaded = loadedRead.value;
      if (loaded === null) {
        return { ok: false, content: "not_found" };
      }
      // R52-01: artifact bytes stay unread by the model until tenant and goal match the turn.
      // R54-02 (A1 #2 + A2 #2): the requested artifact: pointer demands an artifact result —
      // a source=event impostor or a cross-kind event_id fails closed before any replay.
      if (
        loaded.source === "event" ||
        ("event_id" in loaded && loaded.event_id !== undefined) ||
        !artifactOwnershipOk(
          loaded,
          expectedTenantId(ctx.tenant_id),
          ctx.goal_id,
          artifactPointerSha(basePointer),
        )
      ) {
        return { ok: false, content: "not_found" };
      }

      return runSanitizePhase(async () => {
        // R4-03 / R6-01 / R9-04 / R10-01 / R10-02 / R11-05 / R28-03: Cooperatively yielding
        // stateful cross-window full-artifact scanner materializing ONLY the requested line slice,
        // then wrapping + bounding retained replay source to <= 24 KiB (<= 32 KiB total payload)
        // in ONE pass without allocating or retaining multi-MiB strings in turn heap.
        let startIdx = 0;
        let endIdxExcl = Math.min(loaded.lines.length, maxLines);
        if (startLine !== undefined && endLine !== undefined) {
          if (startLine > loaded.lines.length) {
            return { ok: false, content: "range invalid" };
          }
          const clampedEnd = Math.min(endLine, loaded.lines.length);
          const cappedEnd = Math.min(clampedEnd, startLine + maxLines - 1);
          startIdx = startLine - 1;
          endIdxExcl = cappedEnd;
        }

        const sliced = await redactLineRangeAsync(
          loaded.lines,
          expandedKnown,
          startIdx,
          endIdxExcl,
          sanitizeOpts,
        );
        const artJsonBodyBudget = computeUntrustedTextJsonBodyBudget(
          loaded.source,
          rawPointer,
          MAX_TOOL_RESULT_BYTES,
        );
        const bounded = await wrapAndBoundUntrustedLinesAsync(sliced, {
          ...sanitizeOpts,
          source: loaded.source,
          id: rawPointer,
          maxBytes: MAX_TOOL_RESULT_BYTES,
          maxRetainedJsonBodyBytes: artJsonBodyBudget,
          maxRetainedBodyBytes: MAX_REPLAY_PAYLOAD_RETAINED_BYTES,
          retainFullHtmlWhileWrapFits: true,
        });
        const replayPayload = enforcePerCallReplayCap({
          kind: "untrusted_text",
          rawBody: bounded.retainedBody,
          omittedEscapedBytes: bounded.omittedEscapedBytes,
          source: loaded.source,
          id: rawPointer,
          maxBytes: MAX_TOOL_RESULT_BYTES,
        });
        return { ok: true, content: bounded.wrapped, replayPayload };
      });
    }
  }
}

export async function executeReadOnlyTool(
  toolName: ReadOnlyToolName,
  rawArgs: unknown,
  ctx: ReadOnlyToolContext,
  signal: AbortSignal,
): Promise<ReadOnlyToolResult> {
  const res = await executeReadOnlyToolDetailed(toolName, rawArgs, ctx, signal);
  return { ok: res.ok, content: res.content };
}
