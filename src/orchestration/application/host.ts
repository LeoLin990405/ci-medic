// Composition of scheduler, dispatcher, and shutdown. The process exit stays with main.
// Upstream discovery (which module exports what) lives in the composition root; this module only
// receives ports and factories, so it imports nothing from infra, reasoning, execution or review.
import { EXECUTOR_KINDS, type ExecutorKind } from "../ports/command-executor.js";
import type { CommandFact, DisposeFacts, LifetimeScope } from "../ports/lifetime-scope.js";
import {
  EXECUTOR_WAKE_MS,
  armDeadline,
  claimEntry,
  createDispatcherLoops,
  deadlineCompletion,
  laneLimits,
  leaseTtlMs,
  planFailure,
  publicExecutorFailure,
  retryDelayMs,
  scaleDuration,
  scrubPublicFailure,
} from "./dispatcher.js";
import { assembleExecutors, bootFactories, type BootEnv, type BootResult, type ExecutorRegistryLike } from "./factories/boot.js";
import { createCommandExecutorRegistry } from "./factories/command-executor-registry.js";
import { createGoalScopeFactory } from "./factories/goal-scope-factory.js";
import { terminalConfirmed } from "./factories/scope-policy.js";
import { c1DraftFromFlat } from "./c1-event-draft.js";
import { createGuardSchedule } from "./guards.js";
import { buildLiveHostPorts, type LivePortHooks } from "./live-host-ports.js";
import {
  advanceWithRetry,
  backoffDelayMs,
  createSchedulerLoops,
  type KillPendingGoal,
  type SchedulerLoopDeps,
} from "./scheduler.js";
import { beginShutdown } from "./shutdown.js";
import { TIMED_OUT, withinDeadline } from "./deadline.js";
import { TxAbortController } from "./tx-abort.js";
import {
  bindClaimArtifacts,
  type ClaimedCommand,
  type ClaimSignal,
  type CommandExecutorLike,
  type ExecContext,
  type HostPorts,
  type LiveFacts,
  type OrchestrationHost,
  type PriorTrace,
  type UpstreamDomain,
  type WireDeps,
  type WireMachine,
  type WireStore,
} from "./host-ports.js";
import type { ExecutorFactoryEntry } from "./upstream.js";

export type {
  ClaimedCommand,
  ClaimSignal,
  CommandExecutorLike,
  ExecContext,
  HostPorts,
  LiveFacts,
  OrchestrationHost,
  PriorTrace,
  UpstreamDomain,
  WireDeps,
  WireMachine,
  WireStore,
} from "./host-ports.js";

export function bootHost(env: BootEnv, registry: ExecutorRegistryLike, faultsKind: "none" | "env" = "none"): BootResult {
  return bootFactories(env, registry, faultsKind);
}

export type ExecutorImplementation = "real" | "fake";

/** Deliberately invalid registrations for C4-DSP-02a; they exist only in the NODE_ENV=test harness. */
export const REGISTRY_MODES = ["unknown_push", "missing_run_review", "duplicate_start_worker"] as const;
export type RegistryMode = (typeof REGISTRY_MODES)[number];

export interface BootRegistryOptions {
  implementation: ExecutorImplementation;
  mode?: string;
}

export type BootRegistry =
  | { ok: true; exitCode: 0; ready: true; stderr: ""; registry: ExecutorRegistryLike }
  | { ok: false; exitCode: 78; ready: false; stderr: string };

/**
 * Build the executor registry from the factories C6 published (C4-DSP-02): exactly one
 * registration per executor kind and none for any other kind, each creating the implementation
 * the configuration selected. Unknown, duplicate or missing kinds refuse start-up (exit 78).
 */
export function createBootRegistry(entries: readonly ExecutorFactoryEntry[], options: BootRegistryOptions): BootRegistry {
  const registry = createCommandExecutorRegistry();
  const selected: ExecutorFactoryEntry[] = [];
  for (const entry of entries) {
    if (options.mode === "missing_run_review" && entry.kind === "run_review") continue;
    selected.push(entry);
    if (options.mode === "duplicate_start_worker" && entry.kind === "start_worker") selected.push(entry);
    if (options.mode === "unknown_push" && entry.kind === "start_worker") selected.push({ ...entry, kind: "push" });
  }
  const assembled = assembleExecutors(
    registry,
    selected.map((entry) => ({
      kind: entry.kind,
      registration: {
        validate: () => [],
        create: (config: unknown) => entry.factory.create(options.implementation, config),
        exampleConfig: () => entry.factory.exampleConfig(options.implementation),
      },
    })),
  );
  return assembled.ok ? { ok: true, exitCode: 0, ready: true, stderr: "", registry } : assembled;
}

/**
 * A port is inert when it lacks the executor surface (`execute`, `recover`, `cleanup`): C4 never
 * registers a placeholder of its own, and never serves one an upstream created.
 */
function isThenable(value: unknown): value is Promise<unknown> {
  return typeof value === "object" && value !== null && typeof (value as { then?: unknown }).then === "function";
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

const INVALID_COMPLETION = "invalid executor completion";

/**
 * A `Completion` without `kind` is valid only as an explicit `ok: true` or a bare draft batch.
 * `{}`, `undefined`, a string or a bare `Error`-free object are not results (C4-DSP-03).
 */
function isLegacyComplete(result: unknown): boolean {
  const record = recordOf(result);
  if (record === undefined) return false;
  if ("kind" in record || "error" in record) return false;
  if ("ok" in record) return record["ok"] === true && (record["drafts"] === undefined || Array.isArray(record["drafts"]));
  return Array.isArray(record["drafts"]);
}

type CommandSettlement =
  | { mode: "complete"; drafts: readonly unknown[] }
  | { mode: "retry"; error: string; delay_ms: number }
  | { mode: "dead"; error_code: string; error: string };

const COMMAND_ERRORS = new Set(["executor_failed", "sandbox_unavailable", "claims_exhausted", "worker_unconfirmed"]);

type CommandErrorCode = "executor_failed" | "sandbox_unavailable" | "claims_exhausted" | "worker_unconfirmed";

function commandErrorCode(code: string): CommandErrorCode {
  if (COMMAND_ERRORS.has(code)) return code as CommandErrorCode;
  return "executor_failed";
}

/** Event types whose C1 payload names the command the event belongs to with an `outbox_id` (C2-PORT-05). */
const OUTBOX_EVENT_TYPES: ReadonlySet<string> = new Set([
  "worker.started",
  "worker.progress",
  "worker.exited",
  "task.evidence",
  "review.started",
  "review.passed",
  "review.rejected",
]);

/** The idempotency key C1-CON-07 fixes for an event, from the command its payload names. */
function idemKeyOf(type: string, payload: Record<string, unknown>): string | undefined {
  const outbox = typeof payload["outbox_id"] === "string" ? payload["outbox_id"] : undefined;
  if (outbox === undefined) return undefined;
  if (type === "worker.exited") return `${outbox}:worker.exited`;
  if (type === "review.rejected") return `${outbox}:review.result`;
  if (type === "worker.progress") {
    return typeof payload["sample_seq"] === "number" ? `worker.progress:${outbox}:${String(payload["sample_seq"])}` : undefined;
  }
  return undefined;
}

/**
 * Complete one result draft of a claim (C1-CON-07, C2-PORT-05). What the executor wrote is kept
 * as it is: its payload, its envelope fields and its idempotency key, including the
 * cross-command `outbox_id` of the R22 `worker.exited{crashed}` or the R40
 * `review.rejected{checks_failed}` that a `stop_worker` claim writes for the exhausted
 * `start_worker` or `run_review` of the same Task. Only what is missing is filled: the Task
 * and the command of the claim, the C1 fields the host's own fallback drafts never carry, the
 * reviewed Tasks, mode, plan version and head of the `run_review` command, and the key C1 fixes.
 */
function settlementCausation(command: ClaimedCommand): string | null {
  const explicit = command.enqueued_event_id;
  if (typeof explicit === "string" && explicit.length > 0) return explicit;
  return null;
}

function legacySettlementDraft(command: ClaimedCommand, record: Record<string, unknown>, type: string): unknown {
  const taskId = typeof command.task_id === "string" ? command.task_id : undefined;
  const outboxId = typeof command.outbox_id === "string" ? command.outbox_id : undefined;
  const nested = recordOf(record["payload"]);
  const payload: Record<string, unknown> = nested ?? record;
  const issued = recordOf(command.payload) ?? {};
  const filled: Record<string, unknown> = {};
  const fill = (key: string, value: unknown): void => {
    if (payload[key] === undefined && value !== undefined) filled[key] = value;
  };
  fill("task_id", taskId);
  if (OUTBOX_EVENT_TYPES.has(type)) fill("outbox_id", outboxId);
  const completed = { ...payload, ...filled };
  const idemKey = typeof record["idem_key"] === "string" ? record["idem_key"] : idemKeyOf(type, completed);
  return {
    ...record,
    ...(nested !== undefined ? { payload: completed } : filled),
    ...(nested !== undefined && record["task_id"] === undefined && taskId !== undefined ? { task_id: taskId } : {}),
    ...(idemKey !== undefined ? { idem_key: idemKey } : {}),
  };
}

function settlementDraft(command: ClaimedCommand, draft: unknown, known: readonly string[]): unknown {
  const record = recordOf(draft);
  if (record === undefined || Array.isArray(draft)) return draft;
  const type = record["type"];
  if (typeof type !== "string") return draft;
  if (type !== "worker.exited" && type !== "review.rejected") {
    return legacySettlementDraft(command, record, type);
  }
  const taskId = typeof command.task_id === "string" ? command.task_id : undefined;
  const outboxId = typeof command.outbox_id === "string" ? command.outbox_id : undefined;
  const nested = recordOf(record["payload"]);
  const body: Record<string, unknown> = nested !== undefined ? { ...nested } : { ...record };
  delete body["type"];
  const issued = recordOf(command.payload) ?? {};
  const fill = (key: string, value: unknown): void => {
    if (body[key] === undefined && value !== undefined) body[key] = value;
  };
  fill("task_id", taskId);
  if (OUTBOX_EVENT_TYPES.has(type)) fill("outbox_id", outboxId);
  if (type === "worker.exited") {
    fill("exit_code", null);
    fill("signal", null);
    fill("reason", record["reason"] ?? body["reason"] ?? "crashed");
    fill("duration_ms", typeof record["duration_ms"] === "number" ? record["duration_ms"] : 0);
    fill("detail", typeof record["detail"] === "string" ? record["detail"] : typeof body["detail"] === "string" ? body["detail"] : "");
  }
  if (type === "review.rejected") {
    fill("target_task_ids", Array.isArray(issued["target_task_ids"])
      ? issued["target_task_ids"]
      : taskId !== undefined ? [taskId] : undefined);
    fill("mode", issued["mode"]);
    fill("plan_version", issued["plan_version"]);
    fill("head", typeof issued["head"] === "string" ? issued["head"] : "0".repeat(40));
  }
  const nestedPayload = recordOf(record["payload"]);
  const hasEnvelope = (record["v"] === 1 && typeof record["actor"] === "string" && nestedPayload !== undefined)
    || (nestedPayload !== undefined && record["causation_id"] !== undefined);
  if (hasEnvelope) return legacySettlementDraft(command, record, type);
  const flat: Record<string, unknown> = {
    type,
    ...body,
    ...(taskId !== undefined ? { task_id: taskId } : {}),
    v: 1,
    actor: type.startsWith("review.") ? "reviewer" : "host",
    ...(record["causation_id"] !== undefined
      ? { causation_id: record["causation_id"] }
      : settlementCausation(command) !== null
        ? { causation_id: settlementCausation(command) }
        : {}),
    ...(typeof record["idem_key"] === "string" ? { idem_key: record["idem_key"] } : idemKeyOf(type, { ...body, outbox_id: outboxId }) !== undefined
      ? { idem_key: idemKeyOf(type, { ...body, outbox_id: outboxId }) }
      : {}),
  };
  try {
    return c1DraftFromFlat(flat, known);
  } catch {
    return legacySettlementDraft(command, record, type);
  }
}

function textOf(value: unknown, fallback: string): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.message;
  return fallback;
}

function draftsOf(result: unknown): readonly unknown[] {
  if (typeof result !== "object" || result === null || !("drafts" in result)) return [];
  const drafts = (result as { drafts?: unknown }).drafts;
  return Array.isArray(drafts) ? drafts : [];
}

/**
 * R40-01: a retryable storage failure that reached the host through an executor port (for example
 * `getTaskContext`'s retryable `StoreUnavailable` propagated by the stop executor) is a temporary
 * condition, never a dead command. C2's error carries `{ code: "StoreUnavailable", retryable: true }`
 * either directly or nested under the `{ ok: false, error }` result the host receives.
 */
function retryableStoreFailure(value: unknown): { message: string } | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  if (record["code"] === "StoreUnavailable" && record["retryable"] === true) {
    return { message: typeof record["message"] === "string" ? record["message"] : "store unavailable" };
  }
  const nested = record["error"];
  if (nested !== undefined && nested !== value) return retryableStoreFailure(nested);
  return undefined;
}

function classifyCompletion(command: ClaimedCommand, result: unknown, known: readonly string[]): CommandSettlement {
  const storeFailure = retryableStoreFailure(result);
  if (storeFailure !== undefined) {
    return {
      mode: "retry",
      error: storeFailure.message,
      delay_ms: retryDelayMs(command.kind, Math.max(1, command.attempts), Math.random()),
    };
  }
  if (result instanceof Error) {
    if (result.name === "TransientExecutorError") {
      return {
        mode: "retry",
        error: result.message,
        delay_ms: retryDelayMs(command.kind, Math.max(1, command.attempts), Math.random()),
      };
    }
    if (result.name === "PermanentExecutorError") {
      const code = typeof (result as unknown as { code?: unknown }).code === "string"
        ? (result as unknown as { code: string }).code
        : "executor_failed";
      return {
        mode: "dead",
        error_code: commandErrorCode(code),
        error: scrubPublicFailure(result.message, known),
      };
    }
  }
  const record = recordOf(result);
  const kind = record?.["kind"];
  if (kind === "retry") {
    // R21-05: ordinary retry backoff is host-computed (C4-DSP-03 exponential + jitter); the
    // executor's delay_ms is never honoured (not 0, negative, or an arbitrary constant). The spec
    // exceptions — non-terminal stop_worker 200 ms (C4-DSP-07) and the C4-DSP-08 cleanup-unconfirmed
    // 5000 ms — are applied outside this classification (writeSettlement / finishSettle).
    return {
      mode: "retry",
      error: textOf(record?.["error"], "retry"),
      delay_ms: retryDelayMs(command.kind, Math.max(1, command.attempts), Math.random()),
    };
  }
  if (kind === "dead") {
    const code = record?.["error_code"];
    return {
      mode: "dead",
      error_code: commandErrorCode(typeof code === "string" ? code : "executor_failed"),
      error: scrubPublicFailure(textOf(record?.["error"], "executor failed"), known),
    };
  }
  if (kind === "complete" || kind === "done" || isLegacyComplete(result)) {
    return { mode: "complete", drafts: draftsOf(result) };
  }
  if (record !== undefined && (record["ok"] === false || record["error"] !== undefined)) {
    const dead = failurePayload(result, known);
    return { mode: "dead", error_code: dead.dead.error_code, error: dead.dead.error };
  }
  return { mode: "dead", error_code: "executor_failed", error: INVALID_COMPLETION };
}

function spawnedFailure(command: ClaimedCommand, gone: boolean): CommandSettlement {
  const kind = command.kind === "run_review" ? "run_review" : "start_worker";
  const plan = planFailure({ kind, begunSpawn: true, confirmedGone: gone, workerStarted: false });
  if (plan.action === "complete") return { mode: "complete", drafts: [plan.event] };
  if (plan.action === "retry") return { mode: "retry", error: plan.log, delay_ms: plan.retry_in_ms };
  return { mode: "retry", error: "command.cleanup_unconfirmed", delay_ms: 5_000 };
}

function deadlineSettlement(command: ClaimedCommand, plan: ReturnType<typeof deadlineCompletion>): CommandSettlement {
  if (plan.event === null && "retry_in_ms" in plan) {
    return { mode: "retry", error: "worker_unconfirmed", delay_ms: plan.retry_in_ms };
  }
  return { mode: "complete", drafts: plan.event === null ? [] : [plan.event] };
}

function isStaleWrite(settled: unknown): boolean {
  const record = recordOf(settled);
  return record !== undefined && (record["stale"] === true || (record["ok"] === false && record["reason"] === "stale_claim"));
}

function errorCodeOf(error: unknown): string {
  return typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : "";
}

function isTransientSettlement(error: unknown): boolean {
  const code = errorCodeOf(error);
  return code === "StoreUnavailable" || code === "TxClosed" || code === "ConnectionError";
}

/**
 * R19-04: every named failure of the frozen C2 port (C2-PORT-02), with the two connection-level
 * codes a settlement retry already covered. A settlement refused with any of them is never dropped.
 */
const STORE_REJECTIONS: ReadonlySet<string> = new Set([
  "LeaseLost",
  "IdempotencyConflict",
  "GoalNotFound",
  "GoalTerminal",
  "KillRequested",
  "EntryNotAllowed",
  "StaleClaim",
  "ProjectionMismatch",
  "InvalidEvent",
  "CursorRegression",
  "TooManyActiveGoals",
  "ArtifactCorrupt",
  "Aborted",
  "StoreUnavailable",
  "TxClosed",
  "ConnectionError",
]);

/**
 * R19-04: a settlement the store refused by one of its named errors. R18-05 kept only two of them
 * recoverable and waited for a stale_claim receipt to free the slot; every other one dropped the
 * claim and leaked it. All of them now take the same path: the claim stays recoverable under its
 * own key, and the refusal is followed by a re-check of the claim's persisted state.
 */
function isStoreRejection(error: unknown): boolean {
  return STORE_REJECTIONS.has(errorCodeOf(error));
}

/** R19-04: the per-claim recovery timer of a refused settlement — it backs off, and it is bounded by the claim's lease. */
const RECOVERY_BASE_MS = 200;
const RECOVERY_MAX_MS = 2_000;
/** The database clock may run ahead of the host clock by this much before a claim is taken as expired by its lease. */
const CLAIM_EXPIRY_SLACK_MS = 1_000;
/** R19-04: how long the re-check of a claim's persisted state may take before it counts as unanswered. */
const LIVENESS_CHECK_MS = 1_000;
/** R23-04: the bounded assertLive query timeout; a hung query on a dropped link is aborted here. */
const PROBE_QUERY_TIMEOUT_MS = 5_000;
/** R24-04: the bounded persisted-command lookup before disposal; an unanswered lookup fails closed. */
const PERSISTED_COMMAND_LOOKUP_MS = 1_000;
const SCOPE_DISPOSE_TIMEOUT_MS = 5_000;

async function settlementBackoff(attempt: number): Promise<void> {
  const ms = Math.min(200, 25 * (attempt + 1));
  const steps = Math.max(1, Math.ceil(ms / 25));
  for (let step = 0; step < steps; step += 1) {
    await new Promise<void>((resolve) => {
      const defer = (globalThis as { setImmediate?: (cb: () => void) => void }).setImmediate;
      if (typeof defer === "function") defer(resolve);
      else globalThis.setTimeout(resolve, 0);
    });
  }
}

/** Per-claim abort. Callers subscribe to the signal; abort lives on the controller. */
function claimController(): { abort(): void; signal: ClaimSignal } {
  const Factory = (globalThis as { AbortController?: new () => { abort(): void; signal: ClaimSignal } }).AbortController;
  if (typeof Factory === "function") return new Factory();
  const listeners: Array<() => void> = [];
  const signal: ClaimSignal & { aborted: boolean } = {
    aborted: false,
    addEventListener(_type, listener) {
      listeners.push(listener);
    },
  };
  return {
    signal,
    abort() {
      signal.aborted = true;
      for (const listener of listeners) listener();
    },
  };
}

function errorOf(result: unknown): Error {
  if (result instanceof Error) return result;
  const record = recordOf(result);
  if (record !== undefined && "error" in record) {
    const inner = record["error"];
    if (inner instanceof Error) return inner;
    if (typeof inner === "string") return new Error(inner);
  }
  return new Error("executor failed");
}

function failurePayload(result: unknown, known: readonly string[]): {
  dead: { error_code: CommandErrorCode; error: string };
} {
  const error = errorOf(result);
  const published = publicExecutorFailure(
    error.stack === undefined ? { message: error.message } : { message: error.message, stack: error.stack },
    known,
  );
  return { dead: { error_code: commandErrorCode(published.error_code), error: published.last_error } };
}

export function createOrchestrationHost(ports: HostPorts): OrchestrationHost {
  let closed = false;
  const schedulerEnabled = ports.testRoles === undefined || ports.testRoles.includes("scheduler");
  const dispatcherEnabled = ports.testRoles === undefined || ports.testRoles.includes("dispatcher");
  const intents = new Set<string>();
  const settledIds = new Set<string>();
  /**
   * R21-03: claim keys whose local execution slot was already reclaimed. Slot reclamation is
   * separate from settlement completion: a liveness probe may free the slot while the store receipt
   * is still in flight, and the late receipt must not free it a second time.
   */
  const slotReleasedIds = new Set<string>();
  /**
   * R21-03: claim keys with a claimIsOver query already in flight — at most one probe per key.
   * R24-04: the value is a per-probe instance token, so a timed-out probe that settles late clears
   * the marker only when it still owns it — never a newer probe's marker (A1 Imp #2).
   */
  const probingClaims = new Map<string, symbol>();
  const deadlineFired = new Set<string>();
  const armed: Array<{ command: ClaimedCommand; deadline: ReturnType<typeof armDeadline>; draining: boolean }> = [];
  const claimKey = (command: ClaimedCommand): string => `${command.outbox_id ?? ""}:${command.claim_token ?? ""}`;
  /** R21-03: free this host's execution slot for a claim at most once, whoever reclaims it first. */
  const releaseSlotOnce = (command: ClaimedCommand): void => {
    const key = claimKey(command);
    if (slotReleasedIds.has(key)) return;
    slotReleasedIds.add(key);
    ports.releaseClaim?.(command);
  };
  const noteSettlement = (line: string): void => {
    ports.onExecutorError?.(line);
  };
  const ladder = createGuardSchedule({
    detect(reason) {
      void Promise.resolve(ports.detectRunaway?.(reason)).then(
        (hit) => {
          if (!hit) return;
          ports.commitGuard?.(hit);
          if (hit.abortReason !== undefined || hit.blockNewTurns === true) ports.abortInference?.();
        },
        (err) => {
          noteSettlement(scrubPublicFailure(err instanceof Error ? err.message : "guard failed", ports.knownSecrets ?? []));
        },
      );
    },
  });
  const cancelArmed = (command: ClaimedCommand): void => {
    if (command.outbox_id === undefined || command.claim_token === undefined) return;
    const index = armed.findIndex(
      (row) => row.command.outbox_id === command.outbox_id && row.command.claim_token === command.claim_token,
    );
    if (index < 0) return;
    const row = armed[index];
    if (row === undefined) return;
    armed.splice(index, 1);
    row.deadline.cancel();
  };
  const cleanups = new Map<string, Promise<boolean>>();
  const scopesByClaim = new Map<string, LifetimeScope>();
  const scopesByGoal = new Map<string, LifetimeScope>();
  const activeByGoal = new Map<string, Set<string>>();
  /** Latest settlement per command outbox on this host (C4-DSP-09). */
  const commandHistoryByGoal = new Map<string, Map<string, CommandFact>>();
  /**
   * R22-03: per-outbox claim generation. A re-claim of the same outbox raises the generation; a
   * late receipt from an older claim token is ignored once a newer claim was claimed or settled,
   * and `done` is terminal (C4-DSP-09a, C2-CMD-07).
   */
  const claimSeqByOutbox = new Map<string, number>();
  const claimGenByKey = new Map<string, number>();
  const goalScopes = createGoalScopeFactory({
    // R27-04: `scope.disposed{goal_id}` is a structured event of the host (C4-DSP-09a). With the
    // composition root's logger it is emitted as the event name carrying `goal_id`; a host built
    // without that sink keeps the legacy line observable instead.
    log(message, fields) {
      if (ports.onScopeEvent !== undefined) ports.onScopeEvent(message, { goal_id: fields.goal_id });
      else ports.onExecutorError?.(`${message} ${fields.goal_id}`);
    },
  });
  const rememberCommand = (
    goalId: string,
    outboxId: string,
    fact: CommandFact,
    meta?: { task_id?: string; kind?: ExecutorKind; rearm_count?: number | undefined },
    key?: string,
  ): void => {
    const bucket = commandHistoryByGoal.get(goalId) ?? new Map<string, CommandFact>();
    const existing = bucket.get(outboxId);
    const gen = key !== undefined ? claimGenByKey.get(key) : undefined;
    const rearmCount = meta?.rearm_count ?? 0;
    // R22-03: `done` is terminal for stale/duplicate receipts of the same or an older claim.
    // R23-03: a REARMED outbox (a newer claim generation or a newer rearm_count) is a new command
    // lifecycle: its running/pending/dead status overwrites the old done, so the terminal Goal
    // scope is not disposed while the rearmed stop_worker is still unconfirmed (C4-DSP-09).
    if (existing?.status === "done" && fact.status !== "done") {
      const newerGen = gen !== undefined && gen > (existing.gen ?? 0);
      const newerRearm = rearmCount > (existing.rearm_count ?? 0);
      if (!newerGen && !newerRearm) return;
    }
    // R22-03: a late write from an older claim generation is ignored once a newer claim exists.
    const latest = claimSeqByOutbox.get(outboxId) ?? 0;
    if (gen !== undefined && gen < latest) return;
    bucket.set(outboxId, {
      ...fact,
      ...(gen !== undefined ? { gen } : {}),
      rearm_count: rearmCount,
      ...(meta?.task_id !== undefined ? { task_id: meta.task_id } : {}),
      ...(meta?.kind !== undefined ? { kind: meta.kind } : {}),
    });
    commandHistoryByGoal.set(goalId, bucket);
  };
  /** R22-03: drop superseded older-generation claims of an outbox once a newer claim settles it. */
  const evictSupersededClaims = (goalId: string, outboxId: string, settledGen: number | undefined): void => {
    if (settledGen === undefined) return;
    const track = activeByGoal.get(goalId);
    if (track === undefined) return;
    for (const key of [...track]) {
      const gen = claimGenByKey.get(key);
      if (gen !== undefined && gen < settledGen && key.split(":")[0] === outboxId) track.delete(key);
    }
  };
  const tryDisposeGoalScope = async (goalId: string): Promise<void> => {
    try {
      const scope = scopesByGoal.get(goalId);
      if (scope === undefined) return;
      if ((activeByGoal.get(goalId)?.size ?? 0) > 0) return;
      const history = commandHistoryByGoal.get(goalId);
      if (history === undefined || history.size === 0) return;
      let terminal = await Promise.resolve(ports.readGoalTerminal?.(goalId));
      if ((activeByGoal.get(goalId)?.size ?? 0) > 0) return;
      if (terminal === undefined) return;
      // R24-04 / R25-04: the local receipt can be a stale `done` while C2 already rearmed the same
      // command to pending (rearm_count + 1) and the new claim has not reached this host. Verify
      // every stop key's persisted state/rearm in TWO passes: a command read done in pass 1 can be
      // rearmed by another host while pass 2 is still querying. Dispose only when both passes match
      // identically and every row stays terminal and un-rearmed; an unanswered or incomplete lookup
      // fails closed (C4-DSP-08/09, C2-CMD-08a[rearm, kill-coexists]).
      if (ports.readPersistedCommand !== undefined) {
        const readPersisted = ports.readPersistedCommand;
        // C2 rearm (done -> pending, rearm_count + 1) applies only to the stop keys (C2-CMD-08a);
        // start_worker/run_review repeats are duplicates, never rearms.
        const stopKeys = [...history].filter(([, localFact]) => localFact.kind === "stop_worker");
        /** One persisted stop key, bounded; `undefined` when it cannot be confirmed or a claim became active. */
        const readKey = async (outboxId: string): Promise<{ state: string; rearm_count: number } | undefined> => {
          const persisted = await withinDeadline(
            scaleDuration(PERSISTED_COMMAND_LOOKUP_MS, ports.timeScale),
            Promise.resolve(readPersisted(outboxId)).then((row) => row, () => undefined),
          );
          if ((activeByGoal.get(goalId)?.size ?? 0) > 0) return undefined;
          if (persisted === TIMED_OUT || persisted === undefined) return undefined;
          const state = typeof persisted.state === "string" ? persisted.state : undefined;
          const rearm = typeof persisted.rearm_count === "number" ? persisted.rearm_count : undefined;
          if (state === undefined || rearm === undefined) return undefined;
          return { state, rearm_count: rearm };
        };
        const pass = async (): Promise<Map<string, { state: string; rearm_count: number }> | undefined> => {
          const rows = new Map<string, { state: string; rearm_count: number }>();
          for (const [outboxId] of stopKeys) {
            const row = await readKey(outboxId);
            if (row === undefined) return undefined;
            rows.set(outboxId, row);
          }
          return rows;
        };
        const holdRearmed = (outboxId: string, row: { state: string; rearm_count: number }, localFact: CommandFact): void => {
          const status = row.state === "pending" || row.state === "running" || row.state === "done" || row.state === "dead"
            ? row.state
            : localFact.status;
          rememberCommand(goalId, outboxId, { status }, {
            rearm_count: row.rearm_count,
            ...(localFact.task_id !== undefined ? { task_id: localFact.task_id } : {}),
            ...(localFact.kind !== undefined ? { kind: localFact.kind as ExecutorKind } : {}),
          });
        };
        const first = await pass();
        if (first === undefined) return;
        for (const [outboxId, localFact] of stopKeys) {
          const row = first.get(outboxId);
          if (row === undefined) return;
          if ((row.state !== "done" && row.state !== "dead") || row.rearm_count > (localFact.rearm_count ?? 0)) {
            holdRearmed(outboxId, row, localFact);
            return;
          }
        }
        const second = await pass();
        if (second === undefined) return;
        for (const [outboxId, localFact] of stopKeys) {
          const before = first.get(outboxId);
          const row = second.get(outboxId);
          if (before === undefined || row === undefined) return;
          if (row.state !== before.state || row.rearm_count !== before.rearm_count
            || (row.state !== "done" && row.state !== "dead") || row.rearm_count > (localFact.rearm_count ?? 0)) {
            holdRearmed(outboxId, row, localFact);
            return;
          }
        }
        // R25-04: re-verify the Goal's terminal state and active claims after the second pass.
        const terminalAgain = await Promise.resolve(ports.readGoalTerminal?.(goalId));
        if ((activeByGoal.get(goalId)?.size ?? 0) > 0) return;
        if (terminalAgain === undefined) return;
        terminal = terminalAgain;
        // R26-03: a cross-host rearm may land after the second command pass but before disposal.
        // Re-read persisted stop keys once more; without a C2 atomic dispose-vs-rearm fence
        // (Q-C4-C2-REARM-DISPOSE-FENCE) this is the host's fail-closed last check.
        const beforeDispose = await pass();
        if (beforeDispose === undefined) return;
        for (const [outboxId, localFact] of stopKeys) {
          const row = beforeDispose.get(outboxId);
          if (row === undefined) return;
          if ((row.state !== "done" && row.state !== "dead") || row.rearm_count > (localFact.rearm_count ?? 0)) {
            holdRearmed(outboxId, row, localFact);
            return;
          }
        }
        // R29-03 (Q-C4-C2-REARM-DISPOSE-FENCE, STOPWAIT): a stop key — single or multi — has an
        // irreducible post-read-rearm window: another host can rearm after this host's last persisted
        // read and before `scope.dispose()`, and no local sequence of reads can close it. The
        // unsanctioned `readCommandSnapshot` port is not in the frozen C2 contract and a
        // single-transaction snapshot still only proves state at read time. Until C2/Owner publishes
        // an atomic dispose-vs-rearm CAS fence, a stop scope is retained fail-closed — never disposed
        // on local reads (A1 #3 / A2 #4, C4-DSP-08/09, C2-CMD-08a).
        if (stopKeys.length > 0) return;
      }
      const facts: DisposeFacts = { terminal, commands: [...history.values()] };
      if (!terminalConfirmed(facts)) return;
      const executorDisposal = scope.disposeExecutorResources(facts);
      if (executorDisposal !== undefined) {
        const settled = executorDisposal.then(() => true, () => false);
        const result = await withinDeadline(SCOPE_DISPOSE_TIMEOUT_MS, settled);
        if (result === TIMED_OUT) throw new Error("executor scope disposal timed out");
        if (!result) throw new Error("executor scope disposal failed");
        if ((activeByGoal.get(goalId)?.size ?? 0) > 0) return;
      }
      if (!scope.dispose(facts).disposed) return;
      scopesByGoal.delete(goalId);
      commandHistoryByGoal.delete(goalId);
      for (const [key, mapped] of scopesByClaim) {
        if (mapped === scope) scopesByClaim.delete(key);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "dispose failed";
      ports.onExecutorError?.(scrubPublicFailure(message, ports.knownSecrets ?? []));
    }
  };
  /** Each claim's self-checks, as its executor subscribed them through `ctx.onWake` (C6 U7). */
  const claimWakeups = new Map<string, Set<() => void>>();
  /** Each running claim's context, so a later cleanup of the same claim hands C6 the same object. */
  const claimContexts = new Map<string, ExecContext>();
  /** R19-04: when this host claimed a command, by claim key — a refused settlement recovers for no longer than the claim's own lease. */
  const claimedAt = new Map<string, number>();
  const nowMs = (): number => ports.nowMs?.() ?? Date.now();
  const forgetClaim = (key: string): void => {
    claimWakeups.delete(key);
    claimContexts.delete(key);
    claimedAt.delete(key);
    claimGenByKey.delete(key);
  };
  const wakeClaims = (): void => {
    for (const listeners of [...claimWakeups.values()]) {
      for (const listener of [...listeners]) {
        try {
          listener();
        } catch {
          // One claim's self-check must not skip the others.
        }
      }
    }
  };
  const confirmedGone = (command: ClaimedCommand): Promise<boolean> => {
    const key = claimKey(command);
    const existing = cleanups.get(key);
    if (existing !== undefined) return existing;
    const pending = (async () => {
      let gone = false;
      try {
        const marked = ports.confirmGone ? ports.confirmGone(command) === true : false;
        if (!ports.cleanup) gone = ports.confirmGone ? marked : true;
        else gone = (await Promise.resolve(ports.cleanup(command, claimContexts.get(key)))).confirmed_gone === true || marked;
      } catch {
        gone = false;
      }
      // Only a confirmation is final for a claim. "Not confirmed" is forgotten here, so the
      // next check of the same claim asks the executor again (C4-DSP-08); checks that overlap
      // share this one probe.
      if (!gone) cleanups.delete(key);
      return gone;
    })();
    cleanups.set(key, pending);
    return pending;
  };
  /**
   * R20-04: claims whose settlement receipt is in flight (possibly hung), by claim key. The
   * execution deadline is cancelled before the first write, so an independent bounded liveness probe
   * (`probeSettlingClaims`) re-checks these while a receipt is outstanding.
   */
  const settlingClaims = new Map<string, ClaimedCommand>();
  /**
   * R22-03: claims waiting on `confirmedGone` / `ports.cleanup` (possibly hung), by claim key. The
   * liveness probe re-checks these alongside `settlingClaims`; once C2 expires the claim it reclaims
   * ONLY the local execution slot, preserving the unconfirmed process tracking and Goal scope
   * (C4-DSP-08) until the process is confirmed gone.
   */
  const cleaningClaims = new Map<string, ClaimedCommand>();
  const writeSettlement = async (command: ClaimedCommand, settlement: CommandSettlement): Promise<void> => {
    if (closed) return;
    if (command.outbox_id === undefined || command.claim_token === undefined) return;
    const key = claimKey(command);
    if (settledIds.has(key)) return;
    cancelArmed(command);
    const known = ports.knownSecrets ?? [];
    // R20-05: the retry cadence is fixed by command kind before failCommand. A non-terminal
    // stop_worker retry — including an executor delay_ms and the unconfirmed-cleanup retry — is
    // always 200 ms (C4-DSP-03/07, C4-KILL-02); the 5000 ms spawn-anomaly cadence (C4-DSP-08)
    // belongs only to start_worker/run_review. Terminal worker_unconfirmed handling is unchanged.
    const retryInMs = command.kind === "stop_worker" ? 200 : settlement.mode === "retry" ? settlement.delay_ms : 0;
    const failure = settlement.mode === "retry"
      ? { retry_in_ms: retryInMs, error: scrubPublicFailure(settlement.error, known) }
      : settlement.mode === "dead"
        ? { dead: { error_code: commandErrorCode(settlement.error_code), error: settlement.error } }
        : undefined;
    const drafts = settlement.mode === "complete"
      ? settlement.drafts.map((draft) => settlementDraft(command, draft, known))
      : undefined;
    let deferredToPending = false;
    try {
      try {
        ports.hitFault?.("disp.before_complete");
      } catch (fault) {
        noteSettlement(scrubPublicFailure(fault instanceof Error ? fault.message : "fault.kill", known));
        return;
      }
      const writeOutboxId = command.outbox_id;
      const writeClaimToken = command.claim_token;
      const writeOnce = async (): Promise<unknown> => (drafts !== undefined
        ? await Promise.resolve(ports.completeCommand?.(writeOutboxId, writeClaimToken, drafts))
        : await Promise.resolve(ports.failCommand?.(writeOutboxId, writeClaimToken, failure)));
      let written: unknown;
      let settled = false;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          // R20-04: the receipt is in flight; the liveness probe may reclaim the local execution slot
          // if C2 expires the claim while this write hangs.
          settlingClaims.set(key, command);
          written = await writeOnce();
          settlingClaims.delete(key);
          settled = true;
          break;
        } catch (error) {
          settlingClaims.delete(key);
          if (closed || attempt >= 2 || !isTransientSettlement(error)) throw error;
          await settlementBackoff(attempt);
          // R20-03: SIGTERM may have closed the gate during the backoff. Re-check immediately before
          // the next completeCommand/failCommand; an unconfirmed claim is left in `running`.
          if (closed) return;
        }
      }
      if (!settled) return;
      // R20-04: a liveness probe already ended this claim while the receipt hung; the late receipt
      // adds no bookkeeping and must not re-release a slot already reclaimed.
      if (settledIds.has(key)) return;
      if (isStaleWrite(written)) {
        // R17-02: a reaped claim is over too — the same bookkeeping as every claim the store no
        // longer honours (R19-04): Goal bookkeeping released, the execution slot freed, and the
        // scope left to C4-DSP-08.
        claimOver(command);
        return;
      }
      settledIds.add(key);
      const goalId = command.goal_id ?? command.goalId;
      const outboxId = command.outbox_id;
      const track = goalId !== undefined ? activeByGoal.get(goalId) : undefined;
      track?.delete(key);
      if (goalId === undefined || outboxId === undefined) return;
      const receiptDead = recordOf(written)?.["state"] === "dead";
      const cmdTaskId = command.task_id ?? textOf(recordOf(command.payload)?.["task_id"], "");
      if (settlement.mode === "complete") {
        rememberCommand(goalId, outboxId, { status: "done" }, { task_id: cmdTaskId, kind: command.kind, rearm_count: command.rearm_count }, key);
        if (command.kind === "stop_worker" && cmdTaskId.length > 0) {
          const bucket = commandHistoryByGoal.get(goalId);
          if (bucket !== undefined) {
            for (const [id, fact] of bucket) {
              if (fact.status === "dead" && fact.confirmed_gone !== true && fact.task_id === cmdTaskId) {
                bucket.set(id, { ...fact, confirmed_gone: true });
              }
            }
          }
        }
      } else if (settlement.mode === "retry" && receiptDead) {
        const gone = await confirmedGone(command);
        rememberCommand(goalId, outboxId, {
          status: "dead",
          error_code: commandErrorCode(settlement.error),
          confirmed_gone: gone,
        }, { task_id: cmdTaskId, kind: command.kind, rearm_count: command.rearm_count }, key);
      } else if (settlement.mode === "retry") {
        rememberCommand(goalId, outboxId, { status: "pending" }, { task_id: cmdTaskId, kind: command.kind, rearm_count: command.rearm_count }, key);
      } else {
        const gone = await confirmedGone(command);
        rememberCommand(goalId, outboxId, {
          status: "dead",
          error_code: commandErrorCode(settlement.error_code),
          confirmed_gone: gone,
        }, { task_id: cmdTaskId, kind: command.kind, rearm_count: command.rearm_count }, key);
      }
      // R22-03: a terminal settlement of a newer claim evicts the superseded older-generation
      // claims of the same outbox so the terminal Goal's scope disposes exactly once.
      if (settlement.mode !== "retry" || receiptDead) {
        evictSupersededClaims(goalId, outboxId, claimGenByKey.get(key));
      }
      await tryDisposeGoalScope(goalId);
    } catch (error) {
      // R17-02 / R18-05 / R19-04: a settlement the store refused is never dropped while its claim
      // may still be valid, whatever the named error is. It stays recoverable under the same claim
      // key; the context and the Goal bookkeeping stay until a receipt resolves or the host closes.
      // R19-04: the refusal is followed at once by a re-check of the claim's persisted state. A
      // claim the store no longer honours — expired, reaped or re-claimed — is over: this host's
      // execution slot recovers now instead of waiting for a stale_claim receipt, while the Goal
      // scope stays held until the process is confirmed gone (C4-DSP-08).
      if (!closed && isStoreRejection(error)) {
        if (errorCodeOf(error) === "StaleClaim" || (await claimIsOver(command))) {
          claimOver(command);
        } else {
          deferSettlement(command, settlement);
          deferredToPending = true;
        }
      }
      const message = error instanceof Error ? error.message : "settlement failed";
      noteSettlement(scrubPublicFailure(message, known));
    } finally {
      // The claim is over: no further wake reaches its executor and its context is not kept.
      // A deferred settlement keeps its context so the retry can confirm cleanup with it.
      if (!deferredToPending) forgetClaim(key);
    }
  };
  /**
   * R17-02 / R18-05 / R19-04: settlements the store refused, by claim key, each with its own
   * recovery. R19-04: the recovery is per claim — one bounded timer and at most one pass at a
   * time for each — never a queue of a lane, so no claim's slow or hung write holds up another's.
   */
  interface DeferredSettlement {
    command: ClaimedCommand;
    settlement: CommandSettlement;
    /** When this host claimed the command: the recovery lasts no longer than the claim's lease. */
    claimedAtMs: number;
    passes: number;
    /** The claim's own recovery timer; at most one per claim, and none while a pass runs. */
    timer: (() => void) | undefined;
    /** A recovery pass is running: its write may be answered at any time, or never. */
    busy: boolean;
    /** R20-03: the backoff deadline after a refused pass; ticks/doorbells may not jump ahead of it. */
    nextRetryAtMs: number | undefined;
  }
  const pendingSettlements = new Map<string, DeferredSettlement>();
  /**
   * R19-04: the persisted state of the claim after the store refused a settlement. The store is
   * asked whether it still honours the claim (C2 `assertCommandLive`): it answers `live: false`
   * once the claim expired, whether or not another holder re-claimed it. `false` when the store
   * says the claim is still valid, when it cannot be asked, or when it does not answer in time.
   */
  const claimIsOver = async (command: ClaimedCommand): Promise<boolean> => {
    if (ports.assertLive === undefined) return false;
    const over = await withinDeadline(
      scaleDuration(LIVENESS_CHECK_MS, ports.timeScale),
      Promise.resolve(ports.assertLive(command)).then((facts) => facts?.live === false, () => false),
    );
    return over === true;
  };
  /**
   * R17-02 / R19-04: the claim is over without a result this host wrote — reaped, expired or
   * superseded. Its Goal bookkeeping is released and the terminal Goal's scope disposal is
   * attempted; the scope itself stays held until every traced process is confirmed gone
   * (C4-DSP-08). R19-04: when no store receipt freed the execution slot, because the write was
   * refused rather than answered, the ports free it here.
   */
  const claimOver = (command: ClaimedCommand): void => {
    const key = claimKey(command);
    settledIds.add(key);
    settlingClaims.delete(key);
    cleaningClaims.delete(key);
    cancelArmed(command);
    const entry = pendingSettlements.get(key);
    if (entry !== undefined) {
      entry.timer?.();
      pendingSettlements.delete(key);
    }
    const goalId = command.goal_id ?? command.goalId;
    if (goalId !== undefined) {
      activeByGoal.get(goalId)?.delete(key);
      // The disposal reads the terminal state synchronously up to its first await; the note
      // follows immediately, and the independent dispose continuation must not delay it.
      void tryDisposeGoalScope(goalId).catch(() => undefined);
    }
    releaseSlotOnce(command);
    noteSettlement("command.stale_completion");
  };
  /** R19-04: keep a refused settlement recoverable under its own claim key and start its own recovery. */
  const deferSettlement = (command: ClaimedCommand, settlement: CommandSettlement): void => {
    const key = claimKey(command);
    const existing = pendingSettlements.get(key);
    if (existing !== undefined) {
      existing.settlement = settlement;
      return;
    }
    const claimed = typeof command.claimed_at === "string" ? Date.parse(command.claimed_at) : Number.NaN;
    pendingSettlements.set(key, {
      command,
      settlement,
      claimedAtMs: claimedAt.get(key) ?? (Number.isFinite(claimed) ? claimed : nowMs()),
      passes: 0,
      timer: undefined,
      busy: false,
      nextRetryAtMs: undefined,
    });
    armRecovery(key);
  };
  const scheduleRecovery = (delayMs: number, fire: () => void): (() => void) => {
    const schedule = ports.scheduleTimer;
    if (schedule !== undefined) return schedule(delayMs, fire);
    const timer = globalThis.setTimeout(fire, delayMs);
    (timer as { unref?: () => void }).unref?.();
    return () => globalThis.clearTimeout(timer);
  };
  /**
   * R19-04: the claim's own recovery timer. It backs off from one pass to the next and it is
   * bounded: once the claim's lease has passed, the store no longer honours the claim and the
   * next write is answered `stale_claim` — the doorbell and the tick still retry it.
   */
  const armRecovery = (key: string): void => {
    const entry = pendingSettlements.get(key);
    if (entry === undefined || closed || entry.busy || entry.timer !== undefined) return;
    if (nowMs() - entry.claimedAtMs >= leaseTtlMs(entry.command.kind, ports.timeScale) + CLAIM_EXPIRY_SLACK_MS) return;
    entry.passes += 1;
    const delayMs = scaleDuration(Math.min(RECOVERY_MAX_MS, RECOVERY_BASE_MS * 2 ** (entry.passes - 1)), ports.timeScale);
    // R20-03: after a recovery pass has run, the next attempt is bounded by its backoff deadline;
    // active ticks and doorbells may not jump ahead of it. The first pass may go at once (the store
    // may have recovered), and the claim's own timer always fires at its scheduled deadline.
    entry.nextRetryAtMs = entry.passes > 1 ? nowMs() + delayMs : undefined;
    entry.timer = scheduleRecovery(delayMs, () => {
      // The pass that consumes a timer cancels it, whether the timer fired or a doorbell woke the
      // claim first: one timer per claim, never one left armed behind a running pass.
      void recoverClaim(key, true);
    });
  };
  /**
   * R19-04: one recovery pass of one claim. The claim's state is re-checked through the write
   * itself: a claim the store no longer honours is answered `stale_claim`, and any other refusal
   * re-checks the state again (writeSettlement). The pass is independent of every other claim —
   * one that never returns holds nothing but its own claim.
   */
  const recoverClaim = async (key: string, viaTimer = false): Promise<void> => {
    const entry = pendingSettlements.get(key);
    if (entry === undefined || closed || entry.busy) return;
    // R20-03: a tick/doorbell-driven pass respects the claim's backoff deadline; the claim's own
    // timer (viaTimer) IS the scheduled deadline and always runs.
    if (!viaTimer && entry.nextRetryAtMs !== undefined && nowMs() < entry.nextRetryAtMs) return;
    entry.busy = true;
    entry.timer?.();
    entry.timer = undefined;
    try {
      if (settledIds.has(key)) {
        pendingSettlements.delete(key);
        return;
      }
      await writeSettlement(entry.command, entry.settlement);
      // A receipt ended the claim: nothing is left to recover for it.
      if (settledIds.has(key)) pendingSettlements.delete(key);
    } catch (error) {
      const message = error instanceof Error ? error.message : "settlement failed";
      noteSettlement(scrubPublicFailure(message, ports.knownSecrets ?? []));
    } finally {
      entry.busy = false;
      if (pendingSettlements.get(key) === entry) armRecovery(key);
    }
  };
  /**
   * R18-05 / R19-04: every deferred settlement is retried at once, each on its own — the doorbell,
   * the tick and a freed slot all wake them. A hung normal settlement never blocks stop_worker
   * (C4-DSP-01), and a hung stop settlement never blocks another stop settlement.
   */
  const flushPendingSettlements = async (): Promise<void> => {
    if (closed || pendingSettlements.size === 0) return;
    await Promise.allSettled([...pendingSettlements.keys()].map((key) => recoverClaim(key)));
  };
  /**
   * R20-04 / R21-03: an independent bounded claim-liveness probe while a settlement receipt is in
   * flight. C2 `assertLive` answers `live: false` both when a claim expired AND when an in-flight
   * completeCommand/failCommand already committed `done`/`dead` before its receipt returned. So the
   * probe reclaims ONLY the local execution slot (`releaseSlotOnce`) and drops the settling entry —
   * it does NOT mark the claim settled and does NOT abort the in-flight writeSettlement: a late
   * committed receipt still records its terminal command and disposes the Goal scope (C4-DSP-09).
   * The unconfirmed process, Worker bulkhead and Goal scope stay held until confirmed gone
   * (C4-DSP-08). At most one claimIsOver query is in flight per claim key (`probingClaims`).
   */
  const probeSettlingClaims = async (): Promise<void> => {
    if (closed || (settlingClaims.size === 0 && cleaningClaims.size === 0)) return;
    const entries = [...settlingClaims.entries(), ...cleaningClaims.entries()];
    await Promise.allSettled(entries.map(async ([key, command]) => {
      if (settledIds.has(key)) {
        settlingClaims.delete(key);
        cleaningClaims.delete(key);
        return;
      }
      if (probingClaims.has(key)) return;
      // R24-04: the dedup marker is a per-probe instance token. A timed-out probe that settles late
      // clears the marker only when it still owns it — never a newer probe's marker (A1 Imp #2).
      const probeToken = Symbol("probe");
      probingClaims.set(key, probeToken);
      const clearOwnMarker = (): void => {
        if (probingClaims.get(key) === probeToken) probingClaims.delete(key);
      };
      // R23-04: the query owns a bounded timeout. A permanently hung assertLive on a dropped link
      // is aborted and its dedup marker cleared at the timeout, so a later tick probes fresh
      // instead of blocking every future probe of this claim forever.
      const probeController = new TxAbortController();
      const queryTimer = globalThis.setTimeout(() => {
        probeController.abort();
        clearOwnMarker();
      }, scaleDuration(PROBE_QUERY_TIMEOUT_MS, ports.timeScale)) as ReturnType<typeof setTimeout>;
      (queryTimer as { unref?: () => void }).unref?.();
      // R22-03: within the query window the dedup marker holds — a hung query never stacks a
      // second probe per tick. R23-04: a LATE live:false answer (after the bounded LIVENESS wait
      // deadline) still reclaims the local execution slot idempotently; the unconfirmed process,
      // Worker bulkhead and Goal scope stay held until confirmed gone (C4-DSP-08).
      const underlying = Promise.resolve(ports.assertLive?.(command, { signal: probeController.signal })).then(
        (facts) => facts?.live === false,
        () => false,
      );
      void underlying.then(
        (isOver) => {
          globalThis.clearTimeout(queryTimer);
          clearOwnMarker();
          if (isOver && !settledIds.has(key)) {
            releaseSlotOnce(command);
            settlingClaims.delete(key);
            cleaningClaims.delete(key);
          }
        },
        () => {
          globalThis.clearTimeout(queryTimer);
          clearOwnMarker();
        },
      );
      const over = await withinDeadline(scaleDuration(LIVENESS_CHECK_MS, ports.timeScale), underlying);
      if (over === true) {
        releaseSlotOnce(command);
        settlingClaims.delete(key);
        cleaningClaims.delete(key);
      }
    }));
  };
  const finishSettle = async (command: ClaimedCommand, result: unknown): Promise<void> => {
    const key = claimKey(command);
    if (settledIds.has(key)) return;
    if (deadlineFired.has(key)) return;
    // R22-03: a hung cleanup must not hold the execution slot forever; the probe reclaims it once
    // C2 expires the claim. The entry stays until confirmedGone settles (or the probe drops it).
    cleaningClaims.set(key, command);
    let gone: boolean;
    try {
      gone = await confirmedGone(command);
    } finally {
      cleaningClaims.delete(key);
    }
    if (settledIds.has(key)) return;
    if (deadlineFired.has(key)) {
      if (!gone) return;
      const plan = deadlineCompletion(command.kind);
      ports.onDeadline?.(command, plan);
      await writeSettlement(command, deadlineSettlement(command, plan));
      return;
    }
    let settlement = classifyCompletion(command, result, ports.knownSecrets ?? []);
    const hadSpawnIntent = intents.has(key)
      || Boolean(command.spawn_intent_at)
      || (command.attempts > 1 && recordOf(result)?.started === true);
    if (hadSpawnIntent && settlement.mode === "dead" && command.kind !== "stop_worker") {
      settlement = spawnedFailure(command, gone);
    } else if (settlement.mode === "complete" && !gone) {
      settlement = { mode: "retry", error: "command.cleanup_unconfirmed", delay_ms: 5_000 };
    }
    await writeSettlement(command, settlement);
  };
  const settleDeadlines = (): void => {
    for (let index = armed.length - 1; index >= 0; index -= 1) {
      const row = armed[index];
      if (row === undefined) continue;
      const key = claimKey(row.command);
      if (settledIds.has(key)) {
        armed.splice(index, 1);
        row.deadline.cancel();
        continue;
      }
      const done = row.deadline.completion();
      if (!("pending" in done)) {
        armed.splice(index, 1);
        ports.onDeadline?.(row.command, done);
        void writeSettlement(row.command, deadlineSettlement(row.command, done));
        continue;
      }
      if (!row.deadline.signal.aborted || row.draining || !ports.cleanup) continue;
      row.draining = true;
      const command = row.command;
      void (async () => {
        const drainKey = claimKey(command);
        cleaningClaims.set(drainKey, command);
        let gone: boolean;
        try {
          gone = await confirmedGone(command);
        } finally {
          cleaningClaims.delete(drainKey);
        }
        if (!gone) {
          row.draining = false;
          return;
        }
        if (settledIds.has(claimKey(command))) return;
        const plan = deadlineCompletion(command.kind);
        ports.onDeadline?.(command, plan);
        await writeSettlement(command, deadlineSettlement(command, plan));
      })();
    }
  };
  const track = (command: ClaimedCommand, outcome: unknown): void => {
    const settleResult = (result: unknown): void => {
      void finishSettle(command, result).catch((settleError: unknown) => {
        const message = settleError instanceof Error ? settleError.message : "settlement failed";
        noteSettlement(scrubPublicFailure(message, ports.knownSecrets ?? []));
      });
    };
    if (!isThenable(outcome)) {
      settleResult(outcome);
      return;
    }
    void outcome.then(
      (result) => {
        settleResult(result);
      },
      (error: unknown) => {
        const normalized = error instanceof Error
          && (error.name === "TransientExecutorError" || error.name === "PermanentExecutorError")
          ? error
          : { ok: false, error };
        settleResult(normalized);
      },
    );
  };
  const buildClaimContext = (command: ClaimedCommand, signal: ClaimSignal): ExecContext => {
    const goalId = command.goal_id ?? command.goalId ?? "";
    const scope = scopesByGoal.get(goalId) ?? goalScopes.create(goalId);
    const key = claimKey(command);
    scopesByClaim.set(key, scope);
    scopesByGoal.set(goalId, scope);
    const outboxId = command.outbox_id;
    if (outboxId !== undefined) {
      // R22-03: each claim of an outbox raises its generation; the key carries it for receipts.
      const gen = (claimSeqByOutbox.get(outboxId) ?? 0) + 1;
      claimSeqByOutbox.set(outboxId, gen);
      claimGenByKey.set(key, gen);
      rememberCommand(goalId, outboxId, { status: "running" }, { rearm_count: command.rearm_count }, key);
    }
    const track = activeByGoal.get(goalId) ?? new Set<string>();
    track.add(key);
    activeByGoal.set(goalId, track);
    const holder = ports.holder ?? "local";
    const selfChecks = new Set<() => void>();
    claimWakeups.set(key, selfChecks);
    const logLine = (line: string): void => {
      ports.onExecutorError?.(scrubPublicFailure(line, ports.knownSecrets ?? []));
    };
    const boundArtifacts: NonNullable<ExecContext["artifacts"]> = (() => {
      const fromHost = ports.bindClaimArtifacts?.(goalId);
      if (fromHost !== undefined) return fromHost;
      if (ports.executorArtifacts !== undefined) return ports.executorArtifacts;
      return bindClaimArtifacts(undefined, goalId);
    })();
    const ctx: ExecContext = {
      holder,
      host_id: holder,
      signal,
      scope,
      artifacts: boundArtifacts,
      logger: ports.executorLogger ?? { info: logLine, warn: logLine, error: logLine },
      telemetry: ports.executorTelemetry ?? { event: () => {} },
      async assertLive(opts) {
        if (!ports.assertLive) return { live: false, kill_requested: false, goal_terminal: false, stop_requested: false };
        return ports.assertLive(command, opts);
      },
      async beginSpawn() {
        if (!ports.beginSpawn) return { ok: false as const, reason: "not_live" };
        const result = await Promise.resolve(ports.beginSpawn(command));
        if (typeof result === "object" && result !== null && (result as { ok?: unknown }).ok === true) {
          const already = (result as { already?: unknown }).already === true;
          if (!already) {
            try {
              ports.hitFault?.("disp.after_begin_spawn");
            } catch (fault) {
              throw fault;
            }
            intents.add(key);
          }
        }
        return result;
      },
      appendProgress(drafts) {
        if (!ports.appendProgress) throw Object.assign(new Error("FenceRequired"), { code: "FenceRequired" });
        const rows = Array.isArray(drafts) ? drafts : [drafts];
        if (rows.some((row) => recordOf(row)?.["type"] === "worker.started")) {
          try {
            ports.hitFault?.("disp.after_spawn");
          } catch (fault) {
            throw fault;
          }
        }
        return ports.appendProgress(command, drafts);
      },
      hit(point: string) {
        ports.hitFault?.(point);
      },
      onWake(cb) {
        selfChecks.add(cb);
        return () => {
          selfChecks.delete(cb);
        };
      },
      getGoalSnapshot() {
        return Promise.resolve(ports.getGoalSnapshot?.(goalId));
      },
      getTaskContext(taskId: string) {
        return Promise.resolve(ports.getTaskContext?.(taskId, signal) ?? null);
      },
      pause(point) {
        if (point === "disp.after_os_spawn") ports.hitFault?.("disp.after_os_spawn");
        return Promise.resolve(ports.pause?.(point));
      },
      nowMs() {
        return ports.nowMs?.() ?? Date.now();
      },
    };
    claimContexts.set(key, ctx);
    return ctx;
  };
  const pump = (lane: "normal" | "stop") => {
    if (closed) return;
    // R17-02: drive the recoverable settlements before claiming, so a restored store frees slots.
    if (pendingSettlements.size > 0) void flushPendingSettlements();
    const running = ports.runningCount?.(lane) ?? 0;
    if (running >= laneLimits(ports.maxWorkers ?? 2)[lane]) return;
    const claimed = ports.claim(lane);
    if (!claimed || closed) return;
    claimedAt.set(claimKey(claimed), nowMs());
    const runClaimed = (): void => {
    const schedule = ports.scheduleTimer;
    const confirm = ports.confirmGone;
    const key = claimKey(claimed);
    let outcome: unknown;
    try {
      const controller = claimController();
      const ctx = buildClaimContext(claimed, controller.signal);
      const deadline = schedule && confirm
        ? armDeadline(claimed.kind, {
            schedule(delayMs, fire) {
              return schedule(delayMs, () => {
                deadlineFired.add(key);
                controller.abort();
                fire();
              });
            },
            confirmGone: () => confirm(claimed) === true,
            ...(ports.timeScale !== undefined ? { timeScale: ports.timeScale } : {}),
          })
        : undefined;
      if (deadline) armed.push({ command: claimed, deadline, draining: false });
      outcome = claimEntry(claimed.attempts) === "execute" ? ports.execute(claimed, ctx) : ports.recover(claimed, ctx);
    } catch (error) {
      const message = error instanceof Error ? error.message : "executor failed";
      ports.onExecutorError?.(scrubPublicFailure(message, ports.knownSecrets ?? []));
      outcome = Promise.reject(error);
    }
    track(claimed, outcome);
    };
    const ready = ports.awaitClaimReady?.(claimed);
    if (ready !== undefined && isThenable(ready)) {
      void (async () => {
        if (closed) return;
        try {
          await ready;
        } catch (error) {
          const message = error instanceof Error ? error.message : "claim hook failed";
          ports.onExecutorError?.(scrubPublicFailure(message, ports.knownSecrets ?? []));
          return;
        }
        if (closed) return;
        runClaimed();
      })();
      return;
    }
    runClaimed();
  };
  const dispatcher = createDispatcherLoops({
    pollNormal() {
      pump("normal");
    },
    pollStop() {
      pump("stop");
    },
    // Every executor wake (`commands_ready` and each 250 ms) is also every claim's: the
    // self-checks its executor subscribed run here (C6 U7, C4-DSP-06).
    onWake() {
      ports.executorWake?.();
      wakeClaims();
    },
    wakeIntervalMs: scaleDuration(EXECUTOR_WAKE_MS, ports.timeScale),
  });
  const killDeps: SchedulerLoopDeps = {
    holder: ports.holder ?? "local",
    ...(ports.timeScale !== undefined ? { timeScale: ports.timeScale } : {}),
    listGoalsToAdvance: () => ports.listGoalsToAdvance(),
    writeHeartbeat: () => ports.writeHeartbeat(),
    schedulerHealthy: () => ports.schedulerHealthy?.() ?? true,
    listKillPending: () => ports.listKillPending(),
    ...(ports.resolveKillGoal !== undefined ? { resolveKillGoal: (goal: KillPendingGoal) => ports.resolveKillGoal?.(goal) } : {}),
    heldLeaseEpoch: (goalId) => ports.heldLeaseEpoch?.(goalId),
    tryLock: (goalId) => ports.tryLock?.(goalId) ?? true,
    takeOverForKill: (goalId, killId, taker) => ports.takeOverForKill(goalId, killId, taker),
    advance: (goalId, epoch, killId) => ports.advance(goalId, epoch, killId),
    listIncompleteKills: (input) => ports.listIncompleteKills(input),
    resumeKill: (killId, opts) => ports.resumeKill(killId, opts),
    // R27-03: the port's `resumeKill` is already THE one bounded write (per-kill_id dedup, cap,
    // cooldown, C2 budget, native signal). The sweep calls it directly and never wraps it again.
    resumeKillBounded: true,
    advanceGoal: (goalId) => {
      const result = ports.advanceGoal(goalId);
      if (isThenable(result)) {
        void Promise.resolve(result).then(
          async () => {
            ladder.afterCommit();
            await tryDisposeGoalScope(goalId);
          },
          (error: unknown) => {
            const message = error instanceof Error ? error.message : "advance failed";
            ports.onExecutorError?.(scrubPublicFailure(message, ports.knownSecrets ?? []));
          },
        ).catch((error: unknown) => {
          const message = error instanceof Error ? error.message : "advance failed";
          ports.onExecutorError?.(scrubPublicFailure(message, ports.knownSecrets ?? []));
        });
        return;
      }
      ladder.afterCommit();
    },
    renewLease: (goalId) => ports.renewLease(goalId),
    renewAllHeldLeases: () => ports.renewAllHeldLeases?.(),
  };
  const scheduler = createSchedulerLoops(killDeps);
  const closeClaims = () => {
    closed = true;
    dispatcher.stop();
    ports.stopClaiming?.();
    // R17-02: a closing host does not keep retrying deferred settlements; clean their bookkeeping.
    for (const [key, entry] of pendingSettlements) {
      // R19-04: no recovery timer of this host outlives it.
      entry.timer?.();
      entry.timer = undefined;
      const goalId = entry.command.goal_id ?? entry.command.goalId;
      if (goalId !== undefined) activeByGoal.get(goalId)?.delete(key);
      forgetClaim(key);
    }
    pendingSettlements.clear();
  };
  return {
    doorbell() {
      if (closed) return;
      if (dispatcherEnabled) {
        if (pendingSettlements.size > 0) void flushPendingSettlements();
        dispatcher.doorbell();
        settleDeadlines();
      }
      if (schedulerEnabled) scheduler.wake();
    },
    tick(nowMs: number) {
      if (closed) return;
      if (dispatcherEnabled) {
        if (pendingSettlements.size > 0) void flushPendingSettlements();
        void probeSettlingClaims();
        try {
          dispatcher.tick(nowMs);
        } catch (error) {
          const message = error instanceof Error ? error.message : "dispatcher failed";
          ports.onExecutorError?.(scrubPublicFailure(message, ports.knownSecrets ?? []));
        }
      }
      if (schedulerEnabled) {
        try {
          scheduler.tick(nowMs);
        } catch (error) {
          const message = error instanceof Error ? error.message : "scheduler failed";
          ports.onExecutorError?.(scrubPublicFailure(message, ports.knownSecrets ?? []));
        }
        void Promise.resolve(ports.refreshGuardClock?.()).catch(() => undefined);
        ladder.tick(nowMs);
      }
      if (dispatcherEnabled) settleDeadlines();
      return ports.waitAdvances?.();
    },
    noteTool(goalId?: string, committedSeq?: number) {
      // R37-04: a tool commit evaluates ONLY the Goal that committed it; another Goal's hung
      // guard read can never delay this callback or suppress this Goal's escalation.
      // R39-02: the committed seq makes the coordinator wait for an evaluation that covers it.
      return Promise.resolve(ports.detectRunaway?.("tool", goalId, committedSeq)).then((hit) => {
        if (!hit) return;
        ports.commitGuard?.(hit);
        if (hit.abortReason !== undefined || hit.blockNewTurns === true) ports.abortInference?.();
      });
    },
    closeClaims,
    shutdown(deps) {
      const countUnresolved = ports.unresolvedLeaseOperations;
      const pending = beginShutdown({
        runningCommands: ports.runningCommands?.() ?? [],
        stopClaiming() {
          closeClaims();
        },
        abortTurns(reason: "shutdown") {
          ports.abortTurns?.(reason);
        },
        pause(point) {
          return ports.pause?.(point) ?? Promise.resolve();
        },
        waitTransactions(budgetMs) {
          return ports.waitTransactions?.(budgetMs) ?? Promise.resolve("done");
        },
        releaseLeases() {
          return ports.releaseLeases?.();
        },
        // R19-02: a drain that ran out of time is a clean exit only when no lease operation is outstanding.
        ...(countUnresolved !== undefined ? { unresolvedLeaseOperations: () => countUnresolved.call(ports) } : {}),
        ...(deps?.secondSignal ? { secondSignal: deps.secondSignal } : {}),
        ...(deps?.signals ? { signals: deps.signals } : {}),
        ...(deps?.onArmed ? { onArmed: deps.onArmed } : {}),
        ...(ports.knownSecrets ? { knownSecrets: ports.knownSecrets } : {}),
      });
      for (const row of armed) row.deadline.cancel();
      armed.length = 0;
      return pending;
    },
    bindControlledShutdown(notify: () => void) {
      ports.attachControlledShutdown?.(notify);
    },
  };
}

/** Host poll interval. A test scale multiplies the 100 ms base; it does not divide it. */
export function readTimeScale(nodeEnv: string, env: Record<string, string | undefined>): number | undefined {
  if (nodeEnv !== "test") return undefined;
  const raw = env["CIMEDIC_TEST_TIME_SCALE"];
  if (raw === undefined) return undefined;
  const scale = Number(raw);
  if (!Number.isFinite(scale) || scale <= 0) return undefined;
  return scale;
}

export function hostTickIntervalMs(nodeEnv: string, env: Record<string, string | undefined>): number {
  return scaleDuration(100, readTimeScale(nodeEnv, env));
}

/** Redact a startup or executor failure before it reaches stderr. */
export function publishStartupFailure(error: unknown, known: readonly string[]): string {
  const message = error instanceof Error ? error.message : "startup failed";
  return scrubPublicFailure(message, known);
}

/** An exit already chosen inside the startup `try`. Absent when the error is not an exit. */
export function explicitExitCode(error: unknown): number | undefined {
  const record = recordOf(error);
  const code = record?.["exitCode"];
  return typeof code === "number" ? code : undefined;
}

export type StartupSettlement =
  | { action: "rethrow" }
  | { action: "exit"; code: number; line: string };

/** A `process.exit` marker keeps its code. Any other error, including one that already carries `exitCode`, is one scrubbed line. */
export function settleStartupError(error: unknown, known: readonly string[]): StartupSettlement {
  const chosen = explicitExitCode(error);
  const marker = error instanceof Error && error.message === "process exit";
  if (marker && chosen !== undefined) return { action: "rethrow" };
  return { action: "exit", code: chosen ?? 78, line: publishStartupFailure(error, known) };
}

/** Keep scheduling the next tick when the current one throws. The error text is already scrubbed. */
export function startHostTicker(deps: {
  intervalMs: number;
  setTimer(fn: () => void, ms: number): number;
  clearTimer(handle: number): void;
  tick(): void;
  onError(line: string): void;
  knownSecrets?: readonly string[];
}): () => void {
  let stopped = false;
  let timer = 0;
  const loop = (): void => {
    if (stopped) return;
    try {
      deps.tick();
    } catch (error) {
      deps.onError(publishStartupFailure(error, deps.knownSecrets ?? []));
    } finally {
      if (!stopped) timer = deps.setTimer(loop, deps.intervalMs);
    }
  };
  timer = deps.setTimer(loop, deps.intervalMs);
  return () => {
    stopped = true;
    deps.clearTimer(timer);
  };
}

export interface SignalSource {
  once(event: "SIGINT" | "SIGTERM", listener: () => void): void;
  /** R35-01: a persistent listener. `.once` is consumed by the first signal during an internal drain. */
  on?(event: "SIGINT" | "SIGTERM", listener: () => void): void;
  off?(event: "SIGINT" | "SIGTERM", listener: () => void): void;
}

/** Stay up until the first signal, then shut down. A bad registry exits 78 before the wait. */
export async function serveUntilSignal(deps: {
  nodeEnv: string;
  signals: SignalSource;
  registry?: ExecutorRegistryLike;
  faultsKind?: "none" | "env";
  testFault?: string;
  testPauseDir?: string;
  host?: OrchestrationHost;
  schedule?(tick: (nowMs: number) => void): () => void;
  releaseLeases?(): void | PromiseLike<void>;
  knownSecrets?: readonly string[];
  log?(line: string): void;
}): Promise<number> {
  if (deps.registry) {
    const booted = bootHost(
      {
        nodeEnv: deps.nodeEnv,
        ...(deps.testFault !== undefined ? { testFault: deps.testFault } : {}),
        ...(deps.testPauseDir !== undefined ? { testPauseDir: deps.testPauseDir } : {}),
      },
      deps.registry,
      deps.faultsKind ?? "none",
    );
    if (!booted.ok) return booted.exitCode;
  }
  const code = await new Promise<number>((resolve) => {
    let stopping = false;
    let externalSignals = 0;
    let settled = false;
    let stopTicks: (() => void) | undefined;
    let onTerm: () => void = () => undefined;
    let onInt: () => void = () => undefined;
    const finish = (exitCode: number): void => {
      if (settled) return;
      settled = true;
      deps.signals.off?.("SIGTERM", onTerm);
      deps.signals.off?.("SIGINT", onInt);
      resolve(exitCode);
    };
    /**
     * R33-02 / R34-04: external signals and an internal fatal stop share one drain. The ticker
     * stops before dispose. A fatal stop exits non-zero even when the drain itself was clean.
     * External deliveries are counted on their own: the first one during an internal drain joins
     * that drain, and the second exits 130 without releasing leases a second time.
     * The shutdown callback is bound before the ticker starts, so a synchronous first tick can
     * already reach this pipeline.
     */
    const beginStop = (fatal: boolean, external = false): void => {
      if (external) {
        externalSignals += 1;
        if (externalSignals >= 2) {
          finish(130);
          return;
        }
      }
      if (stopping) return;
      stopping = true;
      stopTicks?.();
      let shutdown: Promise<{ exitCode: number }>;
      try {
        deps.host?.closeClaims();
        shutdown = Promise.resolve(
          deps.host
            ? deps.host.shutdown(fatal ? {} : { signals: deps.signals })
            : beginShutdown({
                runningCommands: [],
                stopClaiming() {},
                abortTurns() {},
                pause() {
                  return Promise.resolve();
                },
                waitTransactions() {
                  return Promise.resolve("done");
                },
                releaseLeases() {},
                ...(fatal ? {} : { signals: deps.signals }),
              }),
        );
      } catch (error) {
        shutdown = Promise.reject(error);
      }
      void shutdown.then(
        (result) => {
          finish(fatal && result.exitCode === 0 ? 1 : result.exitCode);
        },
        async () => {
          try {
            await Promise.resolve(deps.releaseLeases?.());
          } catch (error) {
            const message = error instanceof Error ? error.message : "lease release failed";
            deps.log?.(`lease.release.failed ${scrubPublicFailure(message, deps.knownSecrets ?? [])}`);
          }
          finish(1);
        },
      );
    };
    deps.host?.bindControlledShutdown?.(() => beginStop(true));
    stopTicks = deps.host && deps.schedule ? deps.schedule((nowMs) => deps.host?.tick(nowMs)) : undefined;
    if (stopping) stopTicks?.();
    // R35-01: one shared persistent pair. The first external signal during an internal drain must
    // not consume the listener, or the second identical signal hits Node's default termination.
    onTerm = () => beginStop(false, true);
    onInt = () => beginStop(false, true);
    if (typeof deps.signals.on === "function") {
      deps.signals.on("SIGTERM", onTerm);
      deps.signals.on("SIGINT", onInt);
    } else {
      deps.signals.once("SIGTERM", onTerm);
      deps.signals.once("SIGINT", onInt);
    }
  });
  return code;
}

/** Port boundary used until C2's store is linked. The host built on it is not served. */
export function unreadyPorts(holder: string): HostPorts {
  return {
    claim() {
      return undefined;
    },
    renewLease() {},
    advanceGoal() {},
    execute() {},
    recover() {},
    listGoalsToAdvance() {
      return [];
    },
    writeHeartbeat() {},
    listKillPending() {
      return [];
    },
    tryLock() {
      return true;
    },
    takeOverForKill() {},
    advance() {},
    listIncompleteKills() {
      return [];
    },
    resumeKill() {},
    holder,
    storeReady: false,
  };
}

/** Assemble the real loops, then refuse to serve when the upstream store is still a stub. */
export function createLiveHost(ports: HostPorts): OrchestrationHost {
  const host = createOrchestrationHost(ports);
  if (ports.storeReady !== true) throw new Error("NotImplemented: EventStoreFactory");
  return host;
}

function assertWire(deps: WireDeps): void {
  const store = deps.store;
  if (
    typeof store?.claimCommands !== "function" ||
    typeof store.completeCommand !== "function" ||
    typeof store.failCommand !== "function" ||
    typeof store.withGoalTx !== "function" ||
    typeof store.withEmergencyTx !== "function" ||
    typeof store.subscribe !== "function" ||
    typeof store.recordHeartbeat !== "function"
  ) {
    throw new Error("NotImplemented: EventStoreFactory");
  }
  if (typeof deps.executors?.get !== "function") throw new Error("NotImplemented: CommandExecutor");
  if (
    typeof deps.machine?.rehydrate !== "function" ||
    typeof deps.machine.step !== "function" ||
    typeof deps.machine.emergencyStop !== "function"
  ) {
    throw new Error("NotImplemented: step");
  }
  if (typeof deps.policy?.check !== "function") throw new Error("NotImplemented: Policy");
  if (typeof deps.runtime?.runTurn !== "function") throw new Error("NotImplemented: AgentRuntime");
  if (typeof deps.contextBuilder?.build !== "function") throw new Error("NotImplemented: ContextBuilder");
  if (typeof deps.faults?.hit !== "function" || typeof deps.faults.pause !== "function") {
    throw new Error("NotImplemented: FaultsFactory");
  }
}

function notImplementedMessage(error: unknown, fallback: string): string | undefined {
  const message = error instanceof Error ? error.message : fallback;
  return message.startsWith("NotImplemented") ? message : undefined;
}

/** `EventStoreFactory.create(kind, config)`. A zero-arg call is not a store. */
function resolveStoreCreate(factory: unknown): ((kind: string, config: unknown) => unknown) | undefined {
  const owner = factory;
  const create = typeof owner === "function" || (typeof owner === "object" && owner !== null)
    ? (owner as { create?: unknown }).create
    : undefined;
  if (typeof create !== "function") return undefined;
  return (kind, config) => (create as (kind: string, config: unknown) => unknown).call(owner, kind, config);
}

function isEventStore(value: unknown): value is WireStore {
  if (typeof value !== "object" || value === null) return false;
  const store = value as Record<string, unknown>;
  return (
    typeof store["claimCommands"] === "function" &&
    typeof store["completeCommand"] === "function" &&
    typeof store["failCommand"] === "function" &&
    typeof store["withGoalTx"] === "function" &&
    typeof store["withEmergencyTx"] === "function" &&
    typeof store["subscribe"] === "function" &&
    typeof store["recordHeartbeat"] === "function" &&
    // R18-05: the kill/resume surface is required at startup, not discovered missing mid-kill.
    typeof store["listKillPending"] === "function" &&
    typeof store["takeOverForKill"] === "function" &&
    typeof store["resumeKill"] === "function" &&
    // R19-H1: ... and the listing the resume scan reads (C4-KILL-04): without it the host would
    // start with a resume path that answers an empty list forever.
    typeof store["listIncompleteKills"] === "function"
  );
}

/** The object a factory returned: `create()` yields `{ port, dispose }` or the port itself. */
function createdPort(created: unknown): object | undefined {
  const holder = recordOf(created);
  // R22-04: C5's CreatedRuntime exposes `runtime` (not `port`); unwrap either, falling back to the
  // created object itself when it is the port.
  const port = recordOf(holder?.["port"]) ?? recordOf(holder?.["runtime"]);
  if (port !== undefined) return port;
  return typeof created === "object" && created !== null ? created : undefined;
}

/**
 * C1-ARCH-02 lifecycle of one created port: `create()` did no IO, `start()` opens the resource,
 * `dispose()` releases it. Both are optional and both are awaited by the composition root.
 */
function lifecycleOf(created: unknown, port: object): { start?: Promise<unknown>; dispose?: () => unknown } {
  const holder = recordOf(created);
  const own = holder !== undefined && holder !== port && typeof holder["dispose"] === "function"
    ? (holder["dispose"] as () => unknown).bind(holder)
    : undefined;
  const portDispose = typeof (port as { dispose?: unknown }).dispose === "function"
    ? (port as { dispose: () => unknown }).dispose.bind(port)
    : undefined;
  // R22-04: C5's CreatedRuntime carries start()/dispose() on the holder, not on the unwrapped
  // runtime port; prefer the holder's own lifecycle, falling back to the port's.
  const holderStart = holder !== undefined && holder !== port && typeof holder["start"] === "function"
    ? (holder["start"] as () => unknown).bind(holder)
    : undefined;
  const portStart = typeof (port as { start?: unknown }).start === "function"
    ? (port as { start: () => unknown }).start.bind(port)
    : undefined;
  const start = holderStart ?? portStart;
  return {
    ...(start !== undefined ? { start: Promise.resolve().then(() => start()) } : {}),
    ...((own ?? portDispose) !== undefined ? { dispose: (own ?? portDispose) as () => unknown } : {}),
  };
}

function executorPort(created: unknown): CommandExecutorLike | undefined {
  const port = createdPort(created);
  if (port === undefined) return undefined;
  const candidate = port as Partial<CommandExecutorLike>;
  if (typeof candidate.execute !== "function" || typeof candidate.recover !== "function" || typeof candidate.cleanup !== "function") {
    return undefined;
  }
  return candidate as CommandExecutorLike;
}

interface LoadedExecutors {
  ok: true;
  executors: WireDeps["executors"];
  starts: Promise<unknown>[];
  disposers: Array<() => unknown>;
}

interface LoadedExecutorsFailure {
  ok: false;
  detail: string;
  exitCode?: number;
  /** R37-05: every executor created before the failing entry, so the caller can dispose them. */
  starts: Promise<unknown>[];
  disposers: Array<() => unknown>;
}

/** Create the three executors through the registry (C4-DSP-02); an inert port is a refusal. */
function loadExecutors(registry: { create(kind: string, config: unknown): unknown }, config: unknown):
  | LoadedExecutors
  | LoadedExecutorsFailure {
  const map = new Map<string, CommandExecutorLike>();
  const starts: Promise<unknown>[] = [];
  const disposers: Array<() => unknown> = [];
  const fail = (detail: string, exitCode?: number): LoadedExecutorsFailure => ({
    ok: false,
    detail,
    ...(exitCode !== undefined ? { exitCode } : {}),
    starts,
    disposers,
  });
  for (const kind of EXECUTOR_KINDS) {
    let created: unknown;
    try {
      created = registry.create(kind, config);
    } catch (error) {
      const stub = notImplementedMessage(error, "startup failed");
      if (stub !== undefined) return fail(stub);
      // R37-05: a later executor that throws must not leak the earlier handles/promises. Return
      // them to the caller, which registers them for bounded cleanup before refusing startup.
      const message = error instanceof Error ? error.message : "startup failed";
      return fail(message, explicitExitCode(error) ?? 78);
    }
    let port: CommandExecutorLike | undefined;
    if (typeof created !== "object" || created === null) return fail("NotImplemented: CommandExecutor");
    try {
      // R39-05: register the created handle BEFORE validating its port, so a disposable executor
      // whose `execute`/`recover`/`cleanup` is missing still disposes on the refusal.
      const lifePort = createdPort(created) ?? (created as object);
      const life = lifecycleOf(created, lifePort);
      if (life.start !== undefined) starts.push(life.start);
      if (life.dispose !== undefined) disposers.unshift(life.dispose);
      port = executorPort(created);
      if (port === undefined) return fail("NotImplemented: CommandExecutor");
    } catch (error) {
      // R38-02: a created executor's own accessor/lifecycle throw still returns the earlier
      // handles so the caller's cleanup disposes them before refusing startup.
      const stub = notImplementedMessage(error, "startup failed");
      if (stub !== undefined) return fail(stub);
      return fail(error instanceof Error ? error.message : "startup failed", explicitExitCode(error) ?? 78);
    }
    map.set(kind, port);
  }
  return { ok: true, executors: { get: (kind) => map.get(kind) }, starts, disposers };
}

/** One composition root for a real store, machine, runtime, executors, and the Faults instance. */
export function wireOrchestrationHost(
  deps: WireDeps,
  lifecycle?: LivePortHooks,
  options?: { bindDoorbell?: boolean },
): OrchestrationHost {
  assertWire(deps);
  const hooks: LivePortHooks = lifecycle ?? { wake: () => undefined as void, unsubs: [] };
  const toolHook: { fire?: (goalId?: string, committedSeq?: number) => void | Promise<void> } = {};
  // R39-02: AWAIT the hook. Returning it from an `async` arrow is not enough to make the type
  // contract honest; the tool commit must not resolve until the guard evaluation finishes.
  const wired: WireDeps = {
    ...deps,
    afterToolCommitted: async (goalId, committedSeq) => {
      await Promise.resolve(toolHook.fire?.(goalId, committedSeq));
    },
  };
  const host = createOrchestrationHost(buildLiveHostPorts(wired, hooks));
  toolHook.fire = (goalId, committedSeq) => host.noteTool(goalId, committedSeq);
  hooks.wake = () => {
    host.doorbell();
  };
  // R35-04: the served host binds doorbells only after startup checks. Direct callers keep the
  // immediate subscription.
  if (options?.bindDoorbell !== false) {
    for (const channel of ["goal_events", "commands_ready"] as const) {
      const stop = deps.store.subscribe?.(channel, () => {
        host.doorbell();
      });
      if (typeof stop === "function") hooks.unsubs.push(stop);
    }
  }
  return host;
}

export interface RuntimeSelection {
  /** The `AgentRuntimeFactory` kind the configuration selects (`pi`, `scripted`, or `fake` in tests). */
  kind: string;
  config?: unknown;
}

export interface ExecutorSelection {
  implementation: ExecutorImplementation;
  config?: unknown;
  mode?: string;
}

/** R23-06: the logger surface C5 runtimes/providers expect (C5-FAC-01). */
export interface C5Logger {
  debug(obj: unknown, msg?: string): void;
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
  child(bindings: unknown): C5Logger;
  flush(): Promise<void>;
}

/** R37-05: bounded cleanup of whatever startup already opened before refusing/aborting. */
const STARTUP_CLEANUP_MS = 5_000;

export type WireLiveResult =
  | {
    ok: true;
    host: OrchestrationHost;
    store: WireStore;
    started: Promise<void>;
    cleanup(): Promise<void>;
    /** R38-01: close claims/doorbells synchronously; late readiness never flushes a doorbell. */
    abortStartup(): void;
  }
  | { ok: false; detail: string; exitCode?: number; cleanup?(): Promise<void> };

/**
 * Build the served host from the ports the composition root injected.
 * Start-up order is fail-closed: the store, then the executors, then the state machine, the
 * runtime and the context builder. A `NotImplemented` stub refuses with exit 11 at the caller;
 * a registry violation refuses with exit 78. Nothing is created for a kind that is not
 * configured, and nothing is hard-coded to `fake`.
 */
export function wireLiveHost(input: {
  domain: UpstreamDomain;
  /** A registry-like that already creates the three executors (unit composition). */
  registry?: { create(kind: string, config: unknown): unknown };
  /** The C6 factories as the composition root found them on the public entries. */
  executorFactories?: readonly ExecutorFactoryEntry[];
  /** Which executor implementation the configuration selects. */
  executor?: ExecutorSelection;
  /** Which runtime adapter the configuration selects. */
  runtime?: RuntimeSelection;
  faults: { hit(point: string): void; pause(point: string): Promise<void> };
  holder: string;
  maxWorkers?: number;
  schedulerConcurrency?: number;
  testRoles?: readonly ("scheduler" | "dispatcher")[];
  storeKind?: string;
  storeConfig?: unknown;
  timeScale?: number;
  /** C4 test plan only: delay the local abort while keeping persisted and runtime deadlines intact. */
  testInprocessTurnTimeoutFactor?: number;
  knownSecrets?: readonly string[];
  onExecutorError?(line: string): void;
  executorArtifacts?: ExecContext["artifacts"];
  executorLogger?: ExecContext["logger"];
  executorTelemetry?: ExecContext["telemetry"];
  testPauseDir?: string;
  nowMs?: () => number;
  /** R23-06: the real C5 secret provider (`.get(name)` / `.allValues()`) from the composition root. */
  secretProvider?: { get(name: string): string | undefined; allValues(): string[] };
  /** R23-06: a full C5-compatible logger (`.debug/.info/.warn/.error/.child/.flush`). */
  logger?: C5Logger;
  /** R24-06: an optional monotonic clock for the C5 runtime config; defaults to `performance.now`. */
  clock?: { now(): number };
  /** R25-05: the composition root's validated NODE_ENV=test decision; gates the test-only base_url. */
  allowTestLlmBaseUrl?: boolean;
}): WireLiveResult {
  const known = input.knownSecrets ?? [];
  const hide = (detail: string, exitCode?: number): WireLiveResult => ({
    ok: false,
    detail: scrubPublicFailure(detail, known),
    ...(exitCode !== undefined ? { exitCode } : {}),
  });
  const note = (error: unknown): void => {
    input.onExecutorError?.(scrubPublicFailure(error instanceof Error ? error.message : "startup failed", known));
  };
  // R36-04: every startup promise is settled at creation. A rejection that lands while a
  // doorbell subscription is still pending must not become an unhandled rejection.
  type SettledStart = { ok: true; value: unknown } | { ok: false; error: unknown };
  const trackedStarts: Array<Promise<SettledStart>> = [];
  /**
   * R37-05: the shared fail-fast gate. The VERY FIRST rejected start or subscription settles this
   * promise, so `started` rejects at once even when a sibling promise never settles.
   */
  let signalFailure: (error: unknown) => void = () => undefined;
  const earlyFailure = new Promise<unknown>((resolve) => { signalFailure = resolve; });
  const trackStart = (pending: Promise<unknown>): void => {
    trackedStarts.push(Promise.resolve(pending).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => {
        signalFailure(error);
        return { ok: false as const, error };
      },
    ));
  };
  const disposers: Array<() => unknown> = [];
  /**
   * R39-05 / C1-ARCH-02: register a created handle for disposal as soon as it exists, before any
   * port validation. A validation throw on a disposable handle must still clean it up.
   */
  const registerCreated = (created: unknown): void => {
    if (typeof created !== "object" || created === null) return;
    const lifePort = createdPort(created) ?? (created as object);
    const life = lifecycleOf(created, lifePort);
    if (life.start !== undefined) trackStart(life.start);
    if (life.dispose !== undefined) disposers.unshift(life.dispose);
  };
  /** R37-05: the opened store disposes with the started ports; bounded and idempotent. */
  const startupDisposers: Array<() => unknown> = [];
  const startupStops: Array<() => void> = [];
  /** R37-05: the live hooks once built, so startup cleanup never leaves a disposed port armed. */
  let liveHooks: LivePortHooks | undefined;
  let cleanup: () => Promise<void> = () => Promise.resolve();
  let cleanupPromise: Promise<void> | undefined;
  const abort = (
    detail: string,
    exitCode?: number,
    loaded?: { starts: Promise<unknown>[]; disposers: Array<() => unknown> },
  ): WireLiveResult => {
    if (loaded !== undefined) {
      for (const pending of loaded.starts) trackStart(pending);
      disposers.push(...loaded.disposers);
    }
    const pending = cleanup();
    const hidden = hide(detail, exitCode);
    return { ...hidden, cleanup: () => pending };
  };

  // 1. The store (C2-FACT-01): `create()` does no IO, `start()` opens the connections.
  const createStore = resolveStoreCreate(input.domain.EventStoreFactory);
  if (createStore === undefined) return hide("NotImplemented: EventStoreFactory");
  let createdStore: unknown;
  try {
    createdStore = createStore(input.storeKind ?? "fake", input.storeConfig ?? {});
  } catch (error) {
    const stub = notImplementedMessage(error, "startup failed");
    if (stub !== undefined) return hide(stub);
    throw error;
  }
  // R38-02: the store is registered for disposal as soon as it exists. A later refusal, a
  // missing executor, or ANY post-creation throw still calls `store.dispose()`.
  if (typeof createdStore === "object" && createdStore !== null && typeof (createdStore as { dispose?: unknown }).dispose === "function") {
    const store = createdStore as { dispose: () => unknown };
    startupDisposers.push(() => store.dispose());
  }
  // R37-05: one idempotent, bounded cleanup for every refusal and for a caller-aborted startup.
  cleanup = (): Promise<void> => {
    if (cleanupPromise !== undefined) return cleanupPromise;
    cleanupPromise = (async () => {
      for (const stop of startupStops.splice(0)) {
        try {
          stop();
        } catch {
          // A late unsubscribe must not hide the startup failure.
        }
      }
      const pending = [...startupDisposers.splice(0), ...disposers.splice(0)];
      if (liveHooks?.dispose !== undefined) {
        for (const dispose of pending) {
          const index = liveHooks.dispose.indexOf(dispose);
          if (index >= 0) liveHooks.dispose.splice(index, 1);
        }
      }
      // R38-02: every registered disposer starts CONCURRENTLY. A hung `store.dispose()` must not
      // stop the runtime or an executor from disposing; the bounded window only limits waiting.
      const work = Promise.allSettled(pending.map((dispose) => Promise.resolve().then(dispose)));
      const done = await withinDeadline(scaleDuration(STARTUP_CLEANUP_MS, input.timeScale), work);
      if (done === TIMED_OUT) {
        note(new Error("startup cleanup timed out"));
      } else {
        for (const result of done) {
          if (result.status === "rejected") note(result.reason);
        }
      }
    })();
    return cleanupPromise;
  };
  if (!isEventStore(createdStore)) return abort("NotImplemented: EventStoreFactory");
  try {
    if (typeof createdStore.start === "function") {
      const opening = createdStore.start();
      if (isThenable(opening)) trackStart(Promise.resolve(opening));
    }
  } catch (error) {
    const stub = notImplementedMessage(error, "startup failed");
    const message = error instanceof Error ? error.message : "startup failed";
    return abort(stub ?? message, explicitExitCode(error) ?? 78);
  }

  try {
  // 2. The executors (C4-DSP-02, C6): exactly one registration per kind, never inert.
  let executors: WireDeps["executors"];
  if (input.registry !== undefined) {
    const loaded = loadExecutors(input.registry, input.executor?.config);
    if (!loaded.ok) return abort(loaded.detail, loaded.exitCode, loaded);
    executors = loaded.executors;
    for (const pending of loaded.starts) trackStart(pending);
    disposers.push(...loaded.disposers);
  } else {
    const selection = input.executor;
    const entries = input.executorFactories ?? [];
    if (entries.length === 0) return abort("NotImplemented: CommandExecutor");
    if (selection === undefined) return abort("NotImplemented: CommandExecutor");
    if (selection.mode !== undefined && !(REGISTRY_MODES as readonly string[]).includes(selection.mode)) {
      return abort("unknown test registry mode", 78);
    }
    const built = createBootRegistry(entries, {
      implementation: selection.implementation,
      ...(selection.mode !== undefined ? { mode: selection.mode } : {}),
    });
    if (!built.ok) return abort(built.stderr, 78);
    const missing = EXECUTOR_KINDS.find((kind) => !built.registry.kinds().includes(kind));
    if (missing !== undefined) return abort(`missing executor ${missing}`, 78);
    const loaded = loadExecutors(built.registry, selection.config);
    if (!loaded.ok) return abort(loaded.detail, loaded.exitCode, loaded);
    executors = loaded.executors;
    for (const pending of loaded.starts) trackStart(pending);
    disposers.push(...loaded.disposers);
  }

  // 3. The state machine (C3-SM-01, C3-SM-04) and Policy: `projection(state)` is how C4 writes rows.
  const rehydrate = input.domain.Goal?.rehydrate;
  const step = input.domain.step;
  const emergencyStop = input.domain.emergencyStop;
  const projection = input.domain.projection;
  if (typeof rehydrate !== "function" || typeof step !== "function" || typeof emergencyStop !== "function") {
    return abort("NotImplemented: step");
  }
  if (typeof projection !== "function") return abort("NotImplemented: projection");
  const policyCheck = input.domain.Policy?.check ?? input.domain.check;
  if (typeof policyCheck !== "function") return abort("NotImplemented: Policy");

  // R23-06: the C5 shared deps (C5-GV-01, C5-FAC-01). The real secret provider and a full C5
  // logger come from the composition root; a constructible ContextBuilder or a pi/scripted
  // runtime requires the store-backed GoalView and PromptStore factories (fail closed if absent).
  const tenantId = textOf(recordOf(input.storeConfig)?.["tenant_id"], "default");
  const secrets = input.secretProvider ?? { get: (_name: string) => undefined, allValues: () => [...known] };
  const fallbackLogger: C5Logger = {
    debug: (obj, msg) => input.onExecutorError?.(typeof obj === "string" ? obj : (msg ?? "")),
    info: (obj, msg) => input.onExecutorError?.(typeof obj === "string" ? obj : (msg ?? "")),
    warn: (obj, msg) => input.onExecutorError?.(typeof obj === "string" ? obj : (msg ?? "")),
    error: (obj, msg) => input.onExecutorError?.(typeof obj === "string" ? obj : (msg ?? "")),
    child: () => fallbackLogger,
    flush: () => Promise.resolve(),
  };
  const logger = input.logger ?? fallbackLogger;
  const contextExport = input.domain.ContextBuilder;
  const runtimeKind = input.runtime?.kind;
  const needsC5Factories = typeof contextExport === "function" || runtimeKind === "pi" || runtimeKind === "scripted";
  let goalView: unknown;
  let prompts: unknown;
  if (needsC5Factories) {
    if (typeof input.domain.createStoreGoalView !== "function") return abort("NotImplemented: createStoreGoalView");
    if (typeof input.domain.createPromptStore !== "function") return abort("NotImplemented: createPromptStore");
    // C5-GV-01: a SINGLE object {events, artifacts, tenant_id, secrets}.
    goalView = input.domain.createStoreGoalView({ events: createdStore, artifacts: createdStore, tenant_id: tenantId, secrets });
    registerCreated(goalView);
    prompts = input.domain.createPromptStore(input.storeConfig ?? {});
    registerCreated(prompts);
    const promptLoad = recordOf(prompts)?.["load"];
    if (typeof promptLoad === "function") {
      const loaded = (promptLoad as () => unknown).call(prompts);
      // A PromptStartupError carries exitCode 78; the caller propagates it cleanly.
      if (isThenable(loaded)) trackStart(Promise.resolve(loaded));
    }
  }

  // 4. The runtime (C5-FAC-01): a ready port, or the factory asked for the configured kind.
  let runTurn: WireDeps["runtime"]["runTurn"] | undefined = input.domain.AgentRuntime?.runTurn;
  const readyRuntime = input.domain.AgentRuntime;
  if (typeof runTurn === "function") {
    if (readyRuntime !== undefined) {
      const life = lifecycleOf(undefined, readyRuntime);
      if (life.start !== undefined) trackStart(life.start);
      if (life.dispose !== undefined) disposers.unshift(life.dispose);
    }
  } else {
    const owner = input.domain.AgentRuntimeFactory;
    const create = typeof owner === "object" && owner !== null ? owner.create : undefined;
    if (typeof create !== "function") return abort("NotImplemented: AgentRuntime");
    const runtime = input.runtime;
    if (runtime === undefined) return abort("NotImplemented: AgentRuntime");
    // R23-06: pi/scripted runtimes take the frozen C5 config (provider, goalView, secrets, logger,
    // promptStore; scripted also turnIndex / trusted_lock). fake takes its harness config as-is.
    let createConfig: unknown = runtime.config ?? {};
    if (runtime.kind === "pi" || runtime.kind === "scripted") {
      const cfgRecord = recordOf(createConfig) ?? {};
      let provider = cfgRecord["provider"];
      if (provider === undefined) {
        const providerFactory = input.domain.LLMProviderFactory;
        const providerCreate = typeof providerFactory === "object" && providerFactory !== null ? providerFactory.create : undefined;
        if (typeof providerCreate !== "function") return abort("NotImplemented: LLMProviderFactory");
        const llmKind = runtime.kind === "scripted" ? "scripted" : textOf(cfgRecord["llm_provider"], "anthropic");
        // R24-06 / R25-05: the recording base_url is test-only (C5-LLM-02d, C1-CFG-01). The validated
        // test-env decision is injected by the composition root (main.ts reads NODE_ENV); the
        // application layer reads no environment and carries no rule exemption (C1-ARCH-01a env).
        const baseUrl = cfgRecord["test_llm_base_url"] ?? cfgRecord["base_url"];
        const testEnv = input.allowTestLlmBaseUrl === true;
        const providerConfig = runtime.kind === "scripted" ? {} : {
          model: cfgRecord["llm_model"] ?? cfgRecord["model"],
          ...(testEnv && baseUrl !== undefined ? { base_url: baseUrl } : {}),
        };
        let createdProvider: unknown;
        try {
          createdProvider = providerCreate.call(providerFactory, llmKind, providerConfig);
        } catch (error) {
          const stub = notImplementedMessage(error, "startup failed");
          if (stub !== undefined) return abort(stub);
          throw error;
        }
        const providerHolder = recordOf(createdProvider);
        provider = providerHolder?.["provider"] ?? createdProvider;
        const providerLife = lifecycleOf(createdProvider, (provider ?? createdProvider) as object);
        if (providerLife.start !== undefined) trackStart(providerLife.start);
        if (providerLife.dispose !== undefined) disposers.unshift(providerLife.dispose);
      }
      const enriched: Record<string, unknown> = { ...cfgRecord, provider, goalView, secrets, logger, promptStore: prompts };
      // R24-06: the host-shared breaker registry (C5-LLM-02d) — one per process. The pi runtime
      // requires it (fail closed when neither config nor factory supplies it); scripted takes it too
      // whenever it is provided/expected.
      let breakers = cfgRecord["breakers"];
      if (breakers === undefined && typeof input.domain.createBreakerRegistry === "function") {
        breakers = input.domain.createBreakerRegistry();
      }
      // R25-05: scripted inherits pi's mandatory config (C5 design §7, C5-FAC-01, C5-LLM-02d) —
      // BOTH runtimes fail closed without the host-shared breaker registry.
      if (breakers === undefined) return abort("NotImplemented: createBreakerRegistry");
      if (breakers !== undefined) enriched["breakers"] = breakers;
      // R24-06: a monotonic clock for the runtime (C5-FAC-01); default to the host monotonic clock.
      enriched["clock"] = cfgRecord["clock"] ?? input.clock ?? {
        now: () => (globalThis as unknown as { performance: { now(): number } }).performance.now(),
      };
      if (runtime.kind === "scripted") {
        if (typeof input.domain.createStoreTurnIndex !== "function") return abort("NotImplemented: createStoreTurnIndex");
        enriched["turnIndex"] = input.domain.createStoreTurnIndex({ events: createdStore, tenant_id: tenantId });
        // R24-06: trusted_lock is MANDATORY for scripted (C5-FAC-01); a missing reader fails startup.
        if (cfgRecord["trusted_lock"] === undefined) {
          if (typeof input.domain.createFileTrustedLockReader !== "function") return abort("NotImplemented: createFileTrustedLockReader");
          let reader: unknown;
          try {
            // C5 API seam: the reader takes (fixturesRoot, repoRoot?), not the store config record.
            reader = input.domain.createFileTrustedLockReader(textOf(cfgRecord["fixtures_root"], "fixtures"));
          } catch (error) {
            const stub = notImplementedMessage(error, "startup failed");
            if (stub !== undefined) return abort(stub);
            throw error;
          }
          if (reader === undefined) return abort("NotImplemented: createFileTrustedLockReader");
          enriched["trusted_lock"] = reader;
        }
      }
      // C5-SCR-02a: the single-read startup handoff rides a NON-ENUMERABLE symbol that the spread
      // above drops; carry every symbol property over so the scripted runtime still sees the token.
      for (const sym of Object.getOwnPropertySymbols(cfgRecord)) {
        const descriptor = Object.getOwnPropertyDescriptor(cfgRecord, sym);
        if (descriptor !== undefined) Object.defineProperty(enriched, sym, descriptor);
      }
      createConfig = enriched;
    }
    let createdRuntime: unknown;
    try {
      createdRuntime = create.call(owner, runtime.kind, createConfig);
    } catch (error) {
      const stub = notImplementedMessage(error, "startup failed");
      if (stub !== undefined) return abort(stub);
      throw error;
    }
    const port = createdPort(createdRuntime);
    // R38-02: register the created runtime BEFORE validating its port, so a missing runTurn or a
    // lifecycle accessor throw still enters cleanup.
    const lifePort = port ?? (typeof createdRuntime === "object" && createdRuntime !== null ? createdRuntime as object : undefined);
    if (lifePort === undefined) return abort("NotImplemented: AgentRuntime");
    const life = lifecycleOf(createdRuntime, lifePort);
    if (life.start !== undefined) trackStart(life.start);
    if (life.dispose !== undefined) disposers.unshift(life.dispose);
    if (port === undefined || typeof (port as { runTurn?: unknown }).runTurn !== "function") {
      return abort("NotImplemented: AgentRuntime");
    }
    runTurn = (port as { runTurn: WireDeps["runtime"]["runTurn"] }).runTurn.bind(port);
  }

  // 5. The context builder (C5): a prebuilt `{ build }` object OR a constructible class taking
  // { goalView, secrets, prompts, logger }. A class is bound to the configured tenant and a
  // store-backed GoalView that preserves the real goal.tenant_id (R22-04, C1-ARCH-02, C5-FAC-01).
  let build: (args: unknown, signal?: unknown) => unknown;
  if (typeof contextExport === "function") {
    // R23-06: goalView / prompts / secrets / logger were built above (needsC5Factories is true for
    // a constructible builder); the class is bound to the configured tenant (C5-CTX-01/02/03).
    let instance: unknown;
    try {
      instance = new (contextExport as new (deps: Record<string, unknown>) => unknown)({ goalView, secrets, prompts, logger, tenantId });
      registerCreated(instance);
    } catch (error) {
      const stub = notImplementedMessage(error, "startup failed");
      if (stub !== undefined) return abort(stub);
      throw error;
    }
    const instanceBuild = recordOf(instance)?.["build"];
    if (typeof instanceBuild !== "function") return abort("NotImplemented: ContextBuilder");
    build = (args, signal) => (instanceBuild as (a: unknown, s?: unknown) => unknown).call(instance, args, signal);
  } else {
    const objectBuild = recordOf(contextExport)?.["build"];
    if (typeof objectBuild !== "function") return abort("NotImplemented: ContextBuilder");
    build = (args, signal) => (objectBuild as (a: unknown, s?: unknown) => unknown).call(contextExport, args, signal);
  }

  // R36-05: the formal host never starts without C3's runaway guard or tool table.
  // A missing port must not become a no-op guard or C4's static table (which puts `replan` on small recover).
  const detectRunawayPort = input.domain.detectRunaway;
  const allowedToolsPort = input.domain.allowedTools;
  if (typeof detectRunawayPort !== "function") return abort("NotImplemented: detectRunaway");
  if (typeof allowedToolsPort !== "function") return abort("NotImplemented: allowedTools");

    const hooks: LivePortHooks = { wake: () => undefined as void, unsubs: [], dispose: [] };
    liveHooks = hooks;
    const host = wireOrchestrationHost(
      {
        store: createdStore,
        executors,
        faults: input.faults,
        ...(input.testPauseDir !== undefined && input.testPauseDir.length > 0
          ? { faultsPauseDir: input.testPauseDir }
          : {}),
        machine: {
          rehydrate,
          step,
          emergencyStop,
          projection,
          detectRunaway: detectRunawayPort,
        },
        policy: { check: policyCheck },
        runtime: { runTurn },
        contextBuilder: { build },
        allowedTools: (state: unknown) => {
          const listed = allowedToolsPort(state);
          return Array.isArray(listed) ? listed : [];
        },
        holder: input.holder,
        ...(input.maxWorkers !== undefined ? { maxWorkers: input.maxWorkers } : {}),
        ...(input.schedulerConcurrency !== undefined ? { schedulerConcurrency: input.schedulerConcurrency } : {}),
        ...(input.testRoles !== undefined ? { testRoles: input.testRoles } : {}),
        ...(input.timeScale !== undefined ? { timeScale: input.timeScale } : {}),
        ...(input.testInprocessTurnTimeoutFactor !== undefined
          ? { testInprocessTurnTimeoutFactor: input.testInprocessTurnTimeoutFactor }
          : {}),
        ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
        ...(input.knownSecrets !== undefined ? { knownSecrets: input.knownSecrets } : {}),
        ...(input.onExecutorError !== undefined ? { onExecutorError: input.onExecutorError } : {}),
        // R27-04: with the injected logger the host's structured events (scope.disposed{goal_id}) are
        // logged as `logger.info(fields, event)` — never as an `executor.error` detail.
        ...(input.logger !== undefined
          ? { onScopeEvent: (event: string, fields: Record<string, unknown>) => { logger.info(fields, event); } }
          : {}),
        ...(input.executorArtifacts !== undefined ? { executorArtifacts: input.executorArtifacts } : {}),
        ...(input.executorLogger !== undefined ? { executorLogger: input.executorLogger } : {}),
        ...(input.executorTelemetry !== undefined ? { executorTelemetry: input.executorTelemetry } : {}),
        scheduleTimer(delayMs, fire) {
          const timer = setTimeout(fire, delayMs);
          return () => {
            clearTimeout(timer);
          };
        },
      },
      hooks,
      { bindDoorbell: false },
    );
    // The store disposes first (it released every lease); the ports it fed dispose after it.
    hooks.dispose?.push(...disposers);
    // R35-04 / R36-04 / R37-05: both doorbells are registered before the prompt/store checks
    // settle, and a notification that arrives during those checks is ignored. The first rejection
    // settles `started` at once through `earlyFailure` — no sibling is awaited. Doorbells open
    // only after every start AND both subscriptions succeeded.
    let doorbellOpen = false;
    let pendingDoorbell = false;
    let startupFailed = false;
    const rememberStop = (stop: () => void): void => {
      if (startupFailed) {
        try {
          stop();
        } catch {
          // A late unsubscribe must not hide the startup rejection.
        }
        return;
      }
      startupStops.push(stop);
      hooks.unsubs.push(stop);
    };
    const subSettled: Array<Promise<SettledStart>> = (["goal_events", "commands_ready"] as const).map((channel) => {
      let value: unknown;
      try {
        value = createdStore.subscribe?.(channel, () => {
          if (!doorbellOpen) {
            pendingDoorbell = true;
            return;
          }
          host.doorbell();
        });
      } catch (error) {
        signalFailure(error);
        return Promise.resolve({ ok: false as const, error });
      }
      return Promise.resolve(value).then(
        (stop) => {
          if (typeof stop === "function") rememberStop(stop as () => void);
          return { ok: true as const, value: stop };
        },
        (error: unknown) => {
          signalFailure(error);
          return { ok: false as const, error };
        },
      );
    });
    const started = new Promise<void>((resolve, reject) => {
      let failed = false;
      const fail = (error: unknown): void => {
        if (failed) return;
        failed = true;
        startupFailed = true;
        doorbellOpen = false;
        pendingDoorbell = false;
        // R37-05: bounded, idempotent cleanup starts now; `started` rejects immediately so a hung
        // sibling start can never mask the first failure.
        void cleanup();
        reject(error);
      };
      const open = (): void => {
        if (failed || startupFailed) return;
        doorbellOpen = true;
        if (pendingDoorbell) {
          pendingDoorbell = false;
          host.doorbell();
        }
        resolve();
      };
      // R37-05: the shared gate, not a per-group `Promise.all`, is what fails the startup.
      void earlyFailure.then((error) => fail(error));
      void Promise.all([...trackedStarts, ...subSettled]).then((results) => {
        if (failed || results.some((row) => !row.ok)) return;
        open();
      });
    });
    // R38-01: the composition root shares one lifecycle state. On the first startup signal it
    // calls this SYNCHRONOUSLY: claim admission and both doorbells close before the first await, a
    // late readiness can no longer flush a buffered doorbell, and a subscription that resolves
    // afterwards is stopped at once. `started` never opens after this point.
    const abortStartup = (): void => {
      startupFailed = true;
      doorbellOpen = false;
      pendingDoorbell = false;
      try {
        host.closeClaims();
      } catch (error) {
        note(error);
      }
      for (const stop of startupStops.splice(0)) {
        try {
          stop();
        } catch {
          // A late unsubscribe must not hide the startup abort.
        }
      }
    };
    return { ok: true, host, store: createdStore, started, cleanup, abortStartup };
  } catch (error) {
    const stub = notImplementedMessage(error, "startup failed");
    if (stub !== undefined) return abort(stub);
    // R38-02: an unexpected post-creation throw is still a refusal with bounded cleanup, never a
    // leaked store/runtime/executor. The message is scrubbed by `hide` through `abort`.
    const message = error instanceof Error ? error.message : "startup failed";
    return abort(message, explicitExitCode(error) ?? 78);
  }
}
