// start_worker CommandExecutor (C6-TR-01..07, 09, 10, 11; C6-SBX-01..03; design D-1, D-7, D-9, D-11).
// Strict hexagonal application service: imports ONLY from ../domain/*, ../ports/*, and shared-kernel/index.js.
import { redact } from "../../shared-kernel/index.js";
import { classifyExitReason, type WorkerExitReason } from "../domain/exit-classification.js";
import { EXECUTION_IDEM_KEYS } from "../domain/idempotency.js";
import { evaluateReleaseEvidence } from "../domain/release-evidence.js";
import { DEFAULT_L0_CONFIG, type L0LimitsConfig } from "../domain/l0-config.js";
import { deriveRequiredSandbox, isKnownMockMode } from "../domain/sandbox-policy.js";
import {
  StaleClaimError,
  type ClaimedCommand,
  type CommandExecutor,
  type Completion,
  type EventDraft,
  type ExecContext,
  type GoalSnapshot,
  type PriorTrace,
} from "../ports/executor-context.js";
import type { ProcessControl } from "../ports/process-control.js";
import type { FixtureSource } from "../ports/fixture-source.js";
import {
  createActiveHandleRegistry,
  type ActiveHandleRegistry,
  type ExecutionRuntimePort,
  type PendingOutputL0Violation,
  type PendingOutputRecord,
  type TranslatedLineLike,
} from "../ports/runtime.js";
import type { Sandbox } from "../ports/sandbox.js";
import type { Vcs } from "../ports/vcs.js";
import type { StartedWorker, WorkerExitInfo, WorkerRunner } from "../ports/worker-runner.js";
import { stopAndConfirmGroupB } from "./stop-group-b.js";

export const START_WORKER_HARD_DEADLINE_MS = 690_000;
const LOCAL_DEADLINE_BUFFER_MS = 30_000;
const DEFAULT_PREP_BUDGET_MS = 60_000;
const DEFAULT_WAKE_POLL_MS = 250;
const DEFAULT_PROGRESS_INTERVAL_MS = 30_000;
const DEFAULT_POST_EXIT_FLUSH_TIMEOUT_MS = 600;

async function waitWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<{ readonly timedOut: false; readonly value: T } | { readonly timedOut: true }> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise.then((value) => ({ timedOut: false as const, value })),
      new Promise<{ readonly timedOut: true }>((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true }), Math.max(1, timeoutMs));
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface StartWorkerPayload {
  readonly task_id?: string;
  readonly attempt?: number;
  readonly executor?: "claude-code" | "codex" | "mock";
  readonly sandbox?: "container" | "worktree";
  readonly workspace_ref?: string;
  readonly mode?: string;
  readonly base?: { readonly kind: "fixture" | "integration"; readonly commit: string };
  readonly objective?: string;
  readonly scope_globs?: readonly string[];
  readonly acceptance?: { readonly command_id: string; readonly argv_sha256: string };
  readonly evidence?: readonly string[];
  readonly mock_output?: string | null;
}

export interface TrustCheckResult {
  readonly ok: boolean;
  readonly reason?: string;
}

export type BaseCommitKind = "fixture" | "integration";

export interface StartWorkerExecutorDeps {
  readonly sandbox: Sandbox;
  readonly runner: WorkerRunner;
  readonly vcs: Vcs;
  readonly processControl: ProcessControl;
  readonly runtime: ExecutionRuntimePort;
  readonly activeHandles?: ActiveHandleRegistry;
  readonly verifyManifest?: (
    goal: GoalSnapshot,
    baseCommit: string,
    baseKind?: BaseCommitKind,
  ) => Promise<TrustCheckResult>;
  readonly verifyTrust?: (
    goal: GoalSnapshot,
    baseCommit: string,
    treeDir?: string,
    baseKind?: BaseCommitKind,
  ) => Promise<TrustCheckResult>;
  readonly resolveMockMode?: (goal: GoalSnapshot, cmd: ClaimedCommand<StartWorkerPayload>) => Promise<string | null>;
  readonly fixtureSource?: FixtureSource;
  /**
   * Stage-3 seam (R51). When omitted, `patch` / `slow_progress` stay on the pre-spawn hold.
   * When injected, the host applies verified fixture diffs into the prepared workspace.
   */
  readonly applyFixturePatches?: (input: {
    readonly workspaceDir: string;
    readonly fixture: string;
    readonly scenario: string;
    readonly signal: { readonly aborted: boolean };
    readonly timeoutMs: number;
  }) => Promise<void>;
  readonly knownSecrets?: readonly string[];
  readonly l0Config?: Partial<L0LimitsConfig>;
  readonly chaosProbe?: boolean;
  readonly hardDeadlineMs?: number;
  readonly prepBudgetMs?: number;
  readonly wakePollMs?: number;
  readonly progressIntervalMs?: number;
  readonly testPauseDir?: string;
  readonly testTimeScale?: number;
}

const SIGNAL_NAME_RE = /^SIG[A-Z0-9]{1,10}$/;

function normalizeSignalName(signal: string | null | undefined): string | null {
  if (!signal) return null;
  return SIGNAL_NAME_RE.test(signal) ? signal : null;
}

function makeWorkerExitedDraft(
  cmd: ClaimedCommand<StartWorkerPayload>,
  reason: WorkerExitReason,
  exitCode: number | null,
  detail: string,
  opts?: { readonly signal?: string | null; readonly durationMs?: number },
): EventDraft {
  const durationMs = Math.max(0, Math.round(opts?.durationMs ?? 0));
  return {
    type: "worker.exited",
    v: 1,
    actor: "host",
    task_id: cmd.task_id,
    causation_id: cmd.enqueued_event_id,
    idem_key: EXECUTION_IDEM_KEYS.workerExited(cmd.outbox_id),
    payload: {
      task_id: cmd.task_id,
      outbox_id: cmd.outbox_id,
      exit_code: exitCode,
      signal: normalizeSignalName(opts?.signal),
      reason,
      duration_ms: durationMs,
      detail,
    },
  };
}

function makeGuardEscalatedDraft(
  cmd: ClaimedCommand<StartWorkerPayload>,
  detector: string,
  observed: number,
  threshold: number,
): EventDraft {
  const obsInt = Math.max(0, Math.ceil(Number.isFinite(observed) ? observed : 0));
  const thrInt = Math.max(1, Math.round(Number.isFinite(threshold) ? threshold : 1));
  return {
    type: "guard.escalated",
    v: 1,
    actor: "host",
    task_id: cmd.task_id,
    causation_id: cmd.enqueued_event_id,
    idem_key: EXECUTION_IDEM_KEYS.guardEscalated(cmd.outbox_id, detector),
    payload: {
      level: "terminate",
      detector,
      task_id: cmd.task_id,
      turn_id: null,
      observed: obsInt,
      threshold: thrInt,
      detail: `l0 limit exceeded: ${detector} (${obsInt} > ${thrInt})`,
    },
  };
}

function isStaleClaimErr(err: unknown): boolean {
  return err instanceof StaleClaimError || (err as { code?: string }).code === "StaleClaim";
}

function toWorkerOutputDrafts(
  cmd: ClaimedCommand<StartWorkerPayload>,
  workerKind: string,
  lines: readonly TranslatedLineLike[],
): EventDraft[] {
  return lines.map((line) => ({
    type: "worker.output",
    v: 1,
    actor: `worker:${workerKind}`,
    task_id: cmd.task_id,
    causation_id: cmd.enqueued_event_id,
    idem_key: EXECUTION_IDEM_KEYS.workerOutput(cmd.outbox_id, line.lineNo),
    payload: {
      task_id: cmd.task_id,
      line_no: line.lineNo,
      stream: line.stream,
      text: line.text,
      truncated: line.truncated,
      tool_signature: line.toolSignature,
    },
  }));
}

function isTransientStoreError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  return msg.includes("timeout") || msg.includes("econn") || msg.includes("unavailable") || msg.includes("connection");
}

/** Drop absolute paths and known secrets from a patch-apply failure before it becomes a public error. */
function scrubDiagnostic(text: string, secrets: readonly string[]): string {
  const redacted = redact(text, secrets).text.replace(/\/[A-Za-z0-9._+-]+(?:\/[A-Za-z0-9._+-]+)+/g, "<path>");
  return redacted.length > 400 ? `${redacted.slice(0, 400)}…` : redacted;
}

export function createStartWorkerExecutor(
  deps: StartWorkerExecutorDeps,
): CommandExecutor<StartWorkerPayload> {
  const hardDeadlineMs = deps.hardDeadlineMs ?? START_WORKER_HARD_DEADLINE_MS;
  const prepBudgetMs = deps.prepBudgetMs ?? DEFAULT_PREP_BUDGET_MS;
  const wakePollMs = deps.wakePollMs ?? DEFAULT_WAKE_POLL_MS;
  const progressIntervalMs = deps.progressIntervalMs ?? DEFAULT_PROGRESS_INTERVAL_MS;
  const activeHandles = deps.activeHandles ?? createActiveHandleRegistry();
  const knownSecrets = deps.knownSecrets ?? [];
  // R8-03 / R13-04 (Auditor 1 #5 / Auditor 2 C3, #4): Same-process handoff fallback & monotonic generation
  // tracking when BOTH local checkpoint persistence (ENOSPC/EIO) and store progress append fail before recover().
  const pendingHandoffByOutbox = new Map<string, PendingOutputRecord>();
  const checkpointGenByOutbox = new Map<string, number>();

  function allocateCheckpointGen(outboxId: string, floorGen = 0): number {
    const prev = checkpointGenByOutbox.get(outboxId) ?? 0;
    const next = Math.max(prev, floorGen) + 1;
    checkpointGenByOutbox.set(outboxId, next);
    return next;
  }

  async function execute(
    cmd: ClaimedCommand<StartWorkerPayload>,
    ctx: ExecContext,
  ): Promise<Completion> {
    // R24-03: a previous attempt already released this command and then lost the exit audit.
    // Refuse before beginSpawn / release so restart cannot replay it.
    if (deps.runtime.readLifecycleAuditMissing?.(cmd.outbox_id)) {
      return { kind: "retry", error: "lifecycle_exit_audit_incomplete" };
    }

    // C6-TR-02a [a]: kill or terminal already visible on claim -> cancelled, zero spawn
    if (cmd.goal_kill_requested || cmd.goal_terminal) {
      return {
        kind: "complete",
        drafts: [makeWorkerExitedDraft(cmd, "cancelled", null, "cancelled before spawn")],
      };
    }

    const prepStartMs = await ctx.nowMs();
    let goal: GoalSnapshot;
    try {
      goal = await ctx.getGoalSnapshot();
    } catch (err) {
      return { kind: "retry", error: `getGoalSnapshot failed: ${err instanceof Error ? err.message : String(err)}` };
    }

    // C6-SBX-01, C6-SBX-02 [a, b], C6-SBX-03a: sandbox level & trust verification before beginSpawn
    if (goal.sandbox_kind !== "worktree") {
      return {
        kind: "dead",
        error_code: "sandbox_unavailable",
        error: `sandbox_kind ${goal.sandbox_kind} is unavailable in C6`,
      };
    }

    const baseKind: BaseCommitKind = cmd.payload.base?.kind ?? "fixture";
    const baseCommit = cmd.payload.base?.commit ?? goal.target.base_commit;
    if (!deps.verifyTrust) {
      return {
        kind: "dead",
        error_code: "sandbox_unavailable",
        error: "sandbox unavailable: missing trust verifier",
      };
    }

    // Fast-fail manifest/lock/refs verification BEFORE exporting tree or registering spawn intent (R2-5 / R3-6)
    // Uses goal.target.base_commit for fixture binding while allowing Step-2 base.kind === "integration" commits.
    if (deps.verifyManifest) {
      const manifestRes = await deps.verifyManifest(goal, baseCommit, baseKind);
      const manifestDerived = deriveRequiredSandbox(
        { origin: goal.target.origin, workCopyVerified: manifestRes.ok },
        goal.flags_snapshot,
      );
      if (!manifestRes.ok || manifestDerived !== "worktree") {
        return {
          kind: "dead",
          error_code: "sandbox_unavailable",
          error: `sandbox unavailable: ${manifestRes.reason ?? manifestDerived}`,
        };
      }
    }

    // C6-MOCK-01c / C1-CON-07: resolve mock mode from verified fixture scenario (never silently default to noop)
    let resolvedMode: string | null = null;
    if (deps.resolveMockMode) {
      try {
        resolvedMode = await deps.resolveMockMode(goal, cmd);
      } catch (err) {
        return {
          kind: "dead",
          error_code: "executor_failed",
          error: `failed to resolve mock mode: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
    const mode = resolvedMode ?? cmd.payload.mode ?? null;
    if (!mode) {
      return {
        kind: "dead",
        error_code: "executor_failed",
        error: "unable to resolve mock mode from verified fixture scenario",
      };
    }
    if (!isKnownMockMode(mode)) {
      return {
        kind: "dead",
        error_code: "executor_failed",
        error: `unknown mock mode: ${mode}`,
      };
    }
    // R3-6 (A1 #6 / A2 C9 / R51): Reject mock modes that require C7a applyFixturePatches BEFORE beginSpawn
    // so mock-worker never prints HOLD(R51), exits 2, and produces false empty task.evidence!
    // Standalone C6 keeps this exact hold when the composition root did not inject the seam.
    const heldPatchMode = goal.worker_kind === "mock" && (mode === "patch" || mode === "slow_progress");
    if (heldPatchMode && deps.applyFixturePatches === undefined) {
      return {
        kind: "dead",
        error_code: "sandbox_unavailable",
        error: `sandbox unavailable: mock mode '${mode}' held pending C7a applyFixturePatches (R51)`,
      };
    }

    // Prepare workspace via Sandbox port (registered on Goal lifetime scope, C6-INT-03)
    const integrationRepoDir = deps.runtime.integrationRepoDirForGoal(cmd.goal_id);
    // R19-05 (A1 #4 / C6-INT-01, C6-TR-01, D-11): on the FIRST task run of a Goal the per-Goal integration
    // repository does not exist yet. Verify the fixture base through the injected FixtureSource and
    // initialize `<dataDir>/repos/<goalId>.git` STRICTLY BEFORE sandbox preparation, so the workspace
    // export never depends on an externally pre-built repository.
    if (deps.fixtureSource && deps.runtime.hasIntegrationRepo && !deps.runtime.hasIntegrationRepo(cmd.goal_id, baseCommit)) {
      const fixtureName = goal.target.origin === "fixture" ? goal.target.fixture : null;
      const scenarioId = goal.target.origin === "fixture" ? goal.target.scenario : null;
      if (fixtureName && scenarioId) {
        let materialized: Awaited<ReturnType<FixtureSource["materializeBase"]>> | null = null;
        try {
          materialized = await deps.fixtureSource.materializeBase(fixtureName, scenarioId);
          await deps.vcs.initIntegrationRepo(integrationRepoDir, materialized.path, baseCommit);
        } catch (err) {
          return {
            kind: "dead",
            error_code: "executor_failed",
            error: `failed to initialize integration repository from fixture base: ${
              err instanceof Error ? err.message : String(err)
            }`,
          };
        } finally {
          if (materialized) {
            await materialized.dispose().catch(() => undefined);
          }
        }
      }
    }
    const prepared = await deps.sandbox.prepare({
      goalId: cmd.goal_id,
      taskId: cmd.task_id,
      outboxId: cmd.outbox_id,
      baseCommit,
      integrationRepoDir,
    });
    ctx.scope.register({
      dispose: async (opts) => {
        const retainWorkspace = opts?.retainWorkspace === true || opts?.endedBy === "kill_switch" || opts?.unconfirmed === true;
        await prepared.dispose({ retainWorkspace });
      },
    });

    // Verify exported work copy tree + manifest/refs STRICTLY BEFORE beginSpawn() (zero intent, zero launcher on drift! R2-5 / R3-6)
    const trustRes = await deps.verifyTrust(goal, baseCommit, prepared.workspace.treeDir, baseKind);
    const derived = deriveRequiredSandbox(
      { origin: goal.target.origin, workCopyVerified: trustRes.ok },
      goal.flags_snapshot,
    );
    if (!trustRes.ok || derived !== "worktree") {
      await prepared.dispose({ retainWorkspace: false });
      return {
        kind: "dead",
        error_code: "sandbox_unavailable",
        error: `sandbox unavailable: ${trustRes.reason ?? derived}`,
      };
    }

    // Stage-3: materialize verified fixture patches into the trusted base workspace, then launch a
    // clean exit. mock-worker.js still HOLDs patch/slow_progress, so the snapshot path (not the
    // worker script) is what commits the diff for run_review.
    let launchMode = mode;
    if (heldPatchMode && deps.applyFixturePatches) {
      const fixtureName = goal.target.origin === "fixture" ? goal.target.fixture : "";
      const scenarioId = goal.target.origin === "fixture" ? (goal.target.scenario ?? "") : "";
      if (fixtureName.length === 0 || scenarioId.length === 0) {
        await prepared.dispose({ retainWorkspace: false });
        return {
          kind: "dead",
          error_code: "sandbox_unavailable",
          error: "sandbox unavailable: applyFixturePatches requires a fixture scenario",
        };
      }
      if (ctx.signal.aborted) {
        await prepared.dispose({ retainWorkspace: false });
        return {
          kind: "dead",
          error_code: "sandbox_unavailable",
          error: "sandbox unavailable: applyFixturePatches aborted",
        };
      }
      const elapsedMs = (await ctx.nowMs()) - prepStartMs;
      const timeoutMs = Math.max(1, prepBudgetMs - elapsedMs);
      try {
        await deps.applyFixturePatches({
          workspaceDir: prepared.workspace.treeDir,
          fixture: fixtureName,
          scenario: scenarioId,
          signal: ctx.signal,
          timeoutMs,
        });
      } catch (err) {
        await prepared.dispose({ retainWorkspace: false });
        const raw = err instanceof Error ? err.message : String(err);
        return {
          kind: "dead",
          error_code: "sandbox_unavailable",
          error: `sandbox unavailable: applyFixturePatches failed: ${scrubDiagnostic(raw, knownSecrets)}`,
        };
      }
      if (ctx.signal.aborted) {
        await prepared.dispose({ retainWorkspace: false });
        return {
          kind: "dead",
          error_code: "sandbox_unavailable",
          error: "sandbox unavailable: applyFixturePatches aborted",
        };
      }
      launchMode = "noop";
    }

    // Fetch mock_output artifact before beginSpawn if present (C6-MOCK-01, C2-ART-02 evidence_pointer)
    let mockOutputFile: string | null = null;
    if (cmd.payload.mock_output) {
      const ptrMatch = /^artifact:([0-9a-f]{64})(?:#L[0-9]{1,7}(?:-L[0-9]{1,7})?)?$/.exec(cmd.payload.mock_output);
      if (!ptrMatch || !ptrMatch[1]) {
        return {
          kind: "dead",
          error_code: "executor_failed",
          error: "invalid mock_output evidence pointer",
        };
      }
      try {
        const bytes = await ctx.artifacts.getArtifact(cmd.goal_id, ptrMatch[1]);
        mockOutputFile = deps.runtime.writeReadOnlyMockOutput(prepared.workspace.metaDir, bytes);
      } catch (err) {
        if (isTransientStoreError(err)) {
          return { kind: "retry", error: `artifact store outage: ${err instanceof Error ? err.message : String(err)}` };
        }
        return {
          kind: "dead",
          error_code: "executor_failed",
          error: `missing or corrupt mock_output artifact`,
        };
      }
    }

    // C6-TR-07b [d]: check preparation budget BEFORE beginSpawn
    const prepElapsedMs = (await ctx.nowMs()) - prepStartMs;
    if (prepElapsedMs > prepBudgetMs) {
      return { kind: "retry", error: `preparation exceeded budget (${prepElapsedMs}ms > ${prepBudgetMs}ms)` };
    }

    // Frozen R52: read guard_output_bytes_max from goal.limits_snapshot (default 4194304) and pass to
    // reservation, launcher, and translator so pre-allocated ENOSPC slots match the Goal's actual output quota.
    const guardOutputBytesMax =
      goal.limits_snapshot["guard_output_bytes_max"] ??
      deps.l0Config?.outputBytes ??
      DEFAULT_L0_CONFIG.outputBytes;
    const effectiveL0Config: Partial<L0LimitsConfig> = {
      ...(deps.l0Config ?? {}),
      outputBytes: guardOutputBytesMax,
    };

    // R8-03 / R9-06 / R11-04 (A1 #5 / A2 #3, #6): Pre-allocate separated durable terminal/batches/stream/dirty
    // slots FAIL-CLOSED BEFORE beginSpawn sized to guardOutputBytesMax. If reservation fails (e.g. ENOSPC),
    // abort with retry BEFORE beginSpawn so zero workers launch without durable recovery credentials!
    try {
      deps.runtime.reservePendingOutput?.(prepared.workspace.metaDir, {
        maxOutputBytes: guardOutputBytesMax,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      ctx.logger.error(
        { outbox_id: cmd.outbox_id, task_id: cmd.task_id, error: msg },
        "pending_output_reservation_failed",
      );
      return {
        kind: "retry",
        error: `pending_output_reservation_failed: ${msg}`,
      };
    }

    // Stage 1: beginSpawn (Goal row lock in C2)
    await ctx.pause("disp.before_begin_spawn");
    const intentRes = await ctx.beginSpawn();
    if (!intentRes.ok) {
      if (intentRes.reason === "not_live") {
        return { kind: "abandoned" };
      }
      return {
        kind: "complete",
        drafts: [makeWorkerExitedDraft(cmd, "cancelled", null, `refused by beginSpawn: ${intentRes.reason}`)],
      };
    }

    await ctx.pause("disp.after_begin_spawn");

    // Stage 2: start launcher (waiting for release)
    const translator = deps.runtime.createTranslator({
      knownSecrets,
      maxLines: deps.l0Config?.outputLines ?? DEFAULT_L0_CONFIG.outputLines,
      maxOutputBytes: guardOutputBytesMax,
    });

    let staleClaimDetected = false;
    let outputLimitTriggered: { observed: number; threshold: number } | null = null;
    let hadOutput = false;
    // R4-9 (A2-C9 / C6-TR-01a / C6-OUT-01):
    // Buffer worker.output strictly until worker.started has been persisted, flush in FIFO line_no order,
    // retain unconfirmed batches verbatim (original idem_key / line_no) on transient non-StaleClaim errors,
    // and return { kind: "retry" } if any captured output remains unpersisted at exit.
    let workerStartedCommitted = false;
    const pendingOutputBatches: EventDraft[][] = [];
    let outputFlushInFlight: Promise<void> | null = null;
    let flushDetached = false;

    async function flushPendingOutputs(opts?: {
      readonly maxRetries?: number;
      readonly perCallTimeoutMs?: number;
    }): Promise<boolean> {
      if (!workerStartedCommitted || staleClaimDetected || flushDetached) return false;
      const maxRetries = Math.max(0, opts?.maxRetries ?? 0);
      const perCallTimeoutMs = opts?.perCallTimeoutMs;
      let retries = 0;
      while (pendingOutputBatches.length > 0 && !staleClaimDetected && !flushDetached) {
        const batch = pendingOutputBatches[0];
        if (!batch || batch.length === 0) {
          pendingOutputBatches.shift();
          continue;
        }
        try {
          if (perCallTimeoutMs !== undefined) {
            const waited = await waitWithTimeout(ctx.appendProgress(batch), perCallTimeoutMs);
            if (waited.timedOut) {
              flushDetached = true;
              ctx.logger.warn(
                { outbox_id: cmd.outbox_id, task_id: cmd.task_id, timeout_ms: perCallTimeoutMs },
                "append_progress_timed_out",
              );
              return false;
            }
          } else {
            await ctx.appendProgress(batch);
          }
          if (flushDetached) return false;
          pendingOutputBatches.shift();
          retries = 0;
        } catch (err) {
          if (flushDetached) return false;
          if (isStaleClaimErr(err)) {
            staleClaimDetected = true;
            return false;
          }
          ctx.logger.warn(
            {
              outbox_id: cmd.outbox_id,
              task_id: cmd.task_id,
              types: batch.map((d) => d.type),
              error: err instanceof Error ? err.message : String(err),
            },
            "append_progress_failed",
          );
          if (retries < maxRetries) {
            retries += 1;
            await new Promise<void>((r) => setTimeout(r, 25));
            continue;
          }
          return false;
        }
      }
      return pendingOutputBatches.length === 0;
    }

    function triggerOutputFlush(): void {
      if (
        !workerStartedCommitted ||
        staleClaimDetected ||
        flushDetached ||
        outputFlushInFlight ||
        pendingOutputBatches.length === 0
      ) {
        return;
      }
      outputFlushInFlight = flushPendingOutputs({ maxRetries: 0 })
        .then(() => undefined)
        .finally(() => {
          outputFlushInFlight = null;
        });
    }

    function enqueueProgressWrite(drafts: EventDraft[], opts?: { readonly deferFlush?: boolean }): void {
      if (drafts.length === 0 || staleClaimDetected) return;
      pendingOutputBatches.push(drafts);
      if (workerStartedCommitted && !opts?.deferFlush) {
        triggerOutputFlush();
      }
    }

    let startedWorker: StartedWorker;
    try {
      startedWorker = await deps.runner.start({
        goalId: cmd.goal_id,
        taskId: cmd.task_id,
        outboxId: cmd.outbox_id,
        workspaceDir: prepared.workspace.treeDir,
        metaDir: prepared.workspace.metaDir,
        mode: launchMode,
        workerTimeoutMs: goal.limits_snapshot["worker_timeout_ms"] ?? 600_000,
        l0Config: effectiveL0Config,
        ...(deps.chaosProbe !== undefined ? { chaosProbe: deps.chaosProbe } : {}),
        mockOutputFile,
        ...(deps.testPauseDir !== undefined ? { testPauseDir: deps.testPauseDir } : {}),
        ...(deps.testTimeScale !== undefined ? { testTimeScale: deps.testTimeScale } : {}),
        onOutput: (chunk) => {
          const translated = translator.push(chunk.stream, chunk.chunk);
          if (translated.lines.length > 0) {
            hadOutput = true;
            enqueueProgressWrite(toWorkerOutputDrafts(cmd, goal.worker_kind, translated.lines));
          }
          if (translated.limitExceeded && !outputLimitTriggered) {
            outputLimitTriggered = {
              observed: translated.observed ?? 0,
              threshold: translated.threshold ?? DEFAULT_L0_CONFIG.outputLines,
            };
            // R7-01 / R10-05 (A1 #4 / A2 #6): Persist L0 output breach checkpoint immediately on detection,
            // marking artifactExpected=true & streamMissingReason until final post-exit flush completes so
            // a mid-run crash NEVER lets recover() skip worker_output and emit [guard.escalated, worker.exited]!
            if (deps.runtime.savePendingOutput && !staleClaimDetected) {
              try {
                const cls = classifyExitReason({ l0Exceeded: "output" });
                deps.runtime.savePendingOutput(prepared.workspace.metaDir, {
                  batches: pendingOutputBatches.map((batch) => [...batch]),
                  artifactStored: false,
                  artifactExpected: true,
                  streamMissingReason: "l0_output_stream_pending_final_flush",
                  l0Violation: {
                    resource: "output",
                    observed: outputLimitTriggered.observed,
                    threshold: outputLimitTriggered.threshold,
                  },
                  exitReason: cls.reason,
                  exitDetail: cls.detail,
                  exitCode: null,
                  signal: null,
                });
              } catch (err) {
                ctx.logger.error(
                  {
                    outbox_id: cmd.outbox_id,
                    task_id: cmd.task_id,
                    error: err instanceof Error ? err.message : String(err),
                  },
                  "pending_output_checkpoint_failed",
                );
              }
            }
          }
        },
      });
    } catch (err) {
      const code = (err as { code?: string }).code;
      const isHandshake = code === "LAUNCHER_HANDSHAKE_TIMEOUT";
      const cls = classifyExitReason(
        isHandshake
          ? { handshakeTimeout: true }
          : { spawnFailed: true, spawnErrorDetail: err instanceof Error ? err.message : String(err) },
      );
      return {
        kind: "complete",
        drafts: [makeWorkerExitedDraft(cmd, cls.reason, null, cls.detail)],
      };
    }

    ctx.scope.register({
      dispose: async () => {
        await startedWorker.dispose();
      },
    });

    // H-18 closed pause point right after OS spawn (ready handshake), before pre-release liveness check
    await ctx.pause("disp.after_os_spawn");

    // 1. Re-verify trust binding (manifest, argv, tree, sandbox) BEFORE the final locked liveness check (R2-4 / Auditor2 C4 / R3-6)
    const preReleaseTrust = await deps.verifyTrust(goal, baseCommit, prepared.workspace.treeDir, baseKind);
    const preReleaseDerived = deriveRequiredSandbox(
      { origin: goal.target.origin, workCopyVerified: preReleaseTrust.ok },
      goal.flags_snapshot,
    );
    if (!preReleaseTrust.ok || preReleaseDerived !== "worktree") {
      await startedWorker.handle.stop(0);
      await startedWorker.dispose();
      return {
        kind: "complete",
        drafts: [makeWorkerExitedDraft(cmd, "crashed", null, "snapshot verification failed")],
      };
    }

    // R5-02 (A1 #3 / R47 / design D-1): Prepare clock offset, exit promise, active handle, and abort
    // supervision STRICTLY BEFORE locked assertLive({ lock: true }) so ZERO normal awaits run between
    // the locked liveness check and writeReleaseAuth() / release()!
    const preCheckCtxNowMs = await ctx.nowMs();
    const preCheckWallMs = Date.now();
    const clockOffsetMs = preCheckCtxNowMs - preCheckWallMs;
    const syncNowMs = (): number => Date.now() + clockOffsetMs;
    let startedAtMs = preCheckCtxNowMs;
    let localStartedWallMs = preCheckWallMs;
    const claimedAtMs = Date.parse(cmd.claimed_at);
    const localDeadlineMs = claimedAtMs + hardDeadlineMs - LOCAL_DEADLINE_BUFFER_MS;

    const exitPromise = startedWorker.handle.wait();
    activeHandles.set(cmd.task_id, cmd.outbox_id, startedWorker.handle);

    let killObservedBeforeEmpty = false;
    let stoppedByWallclock = false;
    let wallclockDetail: string | undefined;
    let stoppedByNormalStop = false;
    let stopIssued = false;
    let hardKillIssued = false;
    let finishedRunning = false;
    let releaseInitiated = false;

    // R4-2 / R7-03 (A1-#2 / A2-C2, C3): Bounded self-stop escalation when control pipe breaks or launcher
    // stops responding (e.g. SIGSTOP) — triggers independent OS confirmPriorGone() DIRECTLY inside the
    // deadline timer so a hung appendProgress(worker.started) or control await can NEVER delay OS group kill!
    let selfStopTimer: ReturnType<typeof setTimeout> | null = null;
    let selfStopDeadlineAtMs: number | null = null;
    let directEscalationPromise: Promise<boolean> | null = null;
    let resolveStopEscalation: ((info: WorkerExitInfo) => void) | null = null;
    const stopEscalationPromise = new Promise<WorkerExitInfo>((resolve) => {
      resolveStopEscalation = resolve;
    });

    function startDirectOsEscalation(): Promise<boolean> {
      if (!directEscalationPromise) {
        directEscalationPromise = confirmPriorGone(cmd, ctx, ctx.host_id, {
          graceMs: 0,
          directSigkill: true,
          deadlineMs: Date.now() + 2500,
        }).catch(() => false);
      }
      return directEscalationPromise;
    }

    function armSelfStopEscalation(delayMs: number, reason: string): void {
      if (finishedRunning) return;
      const target = Date.now() + Math.max(0, delayMs);
      if (selfStopDeadlineAtMs !== null && target >= selfStopDeadlineAtMs) return;
      selfStopDeadlineAtMs = target;
      if (selfStopTimer) clearTimeout(selfStopTimer);
      selfStopTimer = setTimeout(() => {
        selfStopTimer = null;
        // Fire independent OS recovery IMMEDIATELY without waiting for pending store awaits to settle!
        void startDirectOsEscalation();
        resolveStopEscalation?.({
          exitCode: null,
          signal: null,
          groupEmptyConfirmed: false,
          launcherExitedAbnormally: true,
          refusedReason: reason,
        });
      }, Math.max(0, delayMs));
    }

    async function safeStopHandle(graceMs: number): Promise<boolean> {
      // R5-01 (A2 C2): Arm bounded self-stop escalation BEFORE awaiting handle.stop() so even a hung stop()
      // cannot delay independent OS recovery.
      const waitCap = graceMs <= 0 ? 600 : graceMs + (graceMs <= 2000 ? 700 : 1200);
      armSelfStopEscalation(waitCap, "stop_wait_timeout");
      let sent = true;
      try {
        const waited = await waitWithTimeout(Promise.resolve(startedWorker.handle.stop(graceMs)), 250);
        if (waited.timedOut || waited.value === false) {
          sent = false;
        }
      } catch (err) {
        sent = false;
        ctx.logger.warn(
          { outbox_id: cmd.outbox_id, grace_ms: graceMs, error: err instanceof Error ? err.message : String(err) },
          "worker_handle_stop_failed",
        );
      }
      if (!sent) {
        armSelfStopEscalation(50, "stop_channel_failed");
      }
      return sent;
    }

    async function safeShortenGraceHandle(graceMs: number): Promise<boolean> {
      const waitCap = graceMs <= 0 ? 600 : graceMs + 700;
      armSelfStopEscalation(waitCap, "shorten_grace_timeout");
      let sent = true;
      try {
        const waited = await waitWithTimeout(Promise.resolve(startedWorker.handle.shortenGrace(graceMs)), 250);
        if (waited.timedOut || waited.value === false) {
          sent = false;
        }
      } catch (err) {
        sent = false;
        ctx.logger.warn(
          { outbox_id: cmd.outbox_id, grace_ms: graceMs, error: err instanceof Error ? err.message : String(err) },
          "worker_handle_shorten_grace_failed",
        );
      }
      if (!sent) {
        armSelfStopEscalation(50, "shorten_grace_channel_failed");
      }
      return sent;
    }

    async function handleControlCheck(): Promise<void> {
      if (finishedRunning) return;
      if (workerStartedCommitted && pendingOutputBatches.length > 0 && !staleClaimDetected) {
        triggerOutputFlush();
      }
      // Hard deadline ALWAYS takes top priority — even when staleClaimDetected, store outage, or grace stop is in flight (R2-4 / R3-2)
      if (ctx.signal.aborted) {
        stoppedByWallclock = true;
        wallclockDetail = "executor hard deadline";
        if (!hardKillIssued) {
          hardKillIssued = true;
          stopIssued = true;
          await safeStopHandle(0);
        }
        return;
      }
      if (outputLimitTriggered && !hardKillIssued) {
        hardKillIssued = true;
        stopIssued = true;
        await safeStopHandle(0);
        return;
      }
      if (staleClaimDetected) {
        if (!stopIssued) {
          stopIssued = true;
          await safeStopHandle(2000);
        }
        return;
      }

      // Catch transient nowMs() failure and fall back to local monotonic wall delta so self-stop still works during store outage (R3-2)
      let now: number;
      try {
        now = await ctx.nowMs();
      } catch (err) {
        ctx.logger.warn(
          { outbox_id: cmd.outbox_id, error: err instanceof Error ? err.message : String(err) },
          "control_check_now_failed",
        );
        now = startedAtMs + Math.max(0, Date.now() - localStartedWallMs);
      }
      if (Number.isFinite(localDeadlineMs) && now >= localDeadlineMs && !stopIssued) {
        stoppedByWallclock = true;
        wallclockDetail = "executor local deadline";
        stopIssued = true;
        await safeStopHandle(2000);
        return;
      }

      // Catch transient assertLive() store failure so polling/wake NEVER produces unhandled rejections or aborts self-stop (R3-2)
      let snap: Awaited<ReturnType<ExecContext["assertLive"]>>;
      try {
        snap = await ctx.assertLive();
      } catch (err) {
        ctx.logger.warn(
          { outbox_id: cmd.outbox_id, error: err instanceof Error ? err.message : String(err) },
          "control_check_assert_live_failed",
        );
        return;
      }
      if (!snap.live) {
        staleClaimDetected = true;
        if (!stopIssued) {
          stopIssued = true;
          await safeStopHandle(2000);
        }
        return;
      }
      if (snap.kill_requested) {
        killObservedBeforeEmpty = true;
        if (!stopIssued) {
          stopIssued = true;
          await safeStopHandle(2000);
        } else if (!hardKillIssued) {
          await safeShortenGraceHandle(2000);
        }
      } else if ((snap.stop_requested || snap.goal_terminal) && !stopIssued) {
        stoppedByNormalStop = true;
        stopIssued = true;
        await safeStopHandle(5000);
      }
    }

    function triggerControlCheck(): void {
      void handleControlCheck().catch((err) => {
        ctx.logger.warn(
          { outbox_id: cmd.outbox_id, error: err instanceof Error ? err.message : String(err) },
          "control_check_unexpected_error",
        );
      });
    }

    const onAbort = (): void => {
      if (releaseInitiated) {
        triggerControlCheck();
      }
    };
    ctx.signal.addEventListener("abort", onAbort);

    let unsubWake: (() => void) | null = null;
    let wakeTimer: ReturnType<typeof setInterval> | null = null;
    let progressTimer: ReturnType<typeof setInterval> | null = null;
    let exitInfo: WorkerExitInfo;
    let releaseErr: unknown = null;

    try {
      // Check abort / local deadline before entering locked liveness check
      if (ctx.signal.aborted || (Number.isFinite(localDeadlineMs) && syncNowMs() >= localDeadlineMs)) {
        const reasonDetail = ctx.signal.aborted ? "executor hard deadline" : "executor local deadline";
        await startedWorker.handle.stop(0);
        await startedWorker.dispose();
        return {
          kind: "complete",
          drafts: [makeWorkerExitedDraft(cmd, "timeout", null, reasonDetail)],
        };
      }

      // 2. Final locked liveness check strictly AFTER trust verification & immediately BEFORE release auth (design D-1, R47, A1-#1 / A2-C5, R7-05)
      const liveBeforeRelease = await ctx.assertLive({ lock: true });
      if (!liveBeforeRelease.live) {
        await startedWorker.handle.stop(0);
        await startedWorker.dispose();
        ctx.logger.warn({ outbox_id: cmd.outbox_id }, "stale_claim");
        return { kind: "abandoned" };
      }
      const preGoBudgetExhausted =
        liveBeforeRelease.budgetExhausted === true || liveBeforeRelease.budget_exhausted === true;
      if (
        liveBeforeRelease.kill_requested ||
        liveBeforeRelease.stop_requested ||
        liveBeforeRelease.goal_terminal ||
        preGoBudgetExhausted
      ) {
        await startedWorker.handle.stop(0);
        await startedWorker.dispose();
        return {
          kind: "complete",
          drafts: [
            makeWorkerExitedDraft(
              cmd,
              "cancelled",
              null,
              preGoBudgetExhausted ? "budget exhausted before release" : "cancelled before release",
            ),
          ],
        };
      }

      // Only spec-defined pause point permitted between locked assertLive and release()
      await ctx.pause("disp.between_recheck_and_release");

      // R5-02: Synchronous final abort & deadline check with ZERO await gap before writeReleaseAuth & release()!
      if (ctx.signal.aborted || (Number.isFinite(localDeadlineMs) && syncNowMs() >= localDeadlineMs)) {
        const reasonDetail = ctx.signal.aborted ? "executor hard deadline" : "executor local deadline";
        await startedWorker.handle.stop(0);
        await startedWorker.dispose();
        return {
          kind: "complete",
          drafts: [makeWorkerExitedDraft(cmd, "timeout", null, reasonDetail)],
        };
      }

      // R11-04 / R12-06 (A1 C7, A2 #3, #6): Verify ALL pre-allocated checkpoint recovery slots (format, gen=0,
      // digests, and quota capacity) are STILL intact on disk immediately BEFORE authorizing release!
      if (
        deps.runtime.verifyPendingOutputReserved &&
        !deps.runtime.verifyPendingOutputReserved(prepared.workspace.metaDir, {
          maxOutputBytes: guardOutputBytesMax,
        })
      ) {
        await startedWorker.handle.stop(0);
        await startedWorker.dispose();
        ctx.logger.error(
          { outbox_id: cmd.outbox_id, task_id: cmd.task_id },
          "pending_output_reservation_missing_before_release",
        );
        return {
          kind: "retry",
          error: "pending_output_reservation_missing_before_release",
        };
      }

      // Persist fsync'd release authorization synchronously BEFORE signalling release (R47, ZERO await ctx.nowMs()!)
      startedAtMs = syncNowMs();
      localStartedWallMs = Date.now();
      const authTs = new Date(startedAtMs).toISOString();
      deps.runtime.writeReleaseAuth(prepared.workspace.metaDir, "worker", authTs);

      releaseInitiated = true;
      unsubWake = ctx.onWake(triggerControlCheck);
      wakeTimer = setInterval(triggerControlCheck, wakePollMs);

      // Periodic worker.progress sampling (R46, C6-TR-11d; NEVER kills for lack of progress!)
      // Retains the exact unconfirmed EventDraft (original sample_seq, idem_key, tree_hash, changed_files)
      // across disconnect-after-commit and retries it verbatim before sampling any newer tree (R2-8 / Auditor1 #8 / Auditor2 C9).
      let lastProgressHash: string | null = null;
      let progressSeq = 0;
      let pendingProgressDraft: EventDraft | null = null;
      let progressSampling = false;
      progressTimer = setInterval(() => {
        if (finishedRunning || staleClaimDetected || progressSampling) return;
        progressSampling = true;
        void (async () => {
          try {
            let draftToSend = pendingProgressDraft;
            if (!draftToSend) {
              const treeHash = await deps.vcs.computeTreeHash(prepared.workspace.treeDir);
              if (!treeHash || treeHash === lastProgressHash) {
                return;
              }
              let changedFiles = 0;
              if (deps.runtime.countChangedFiles) {
                try {
                  changedFiles = await deps.runtime.countChangedFiles({
                    integrationRepoDir,
                    baseCommit,
                    treeDir: prepared.workspace.treeDir,
                  });
                } catch {
                  changedFiles = 0;
                }
              }
              const nextSeq = progressSeq + 1;
              draftToSend = {
                type: "worker.progress",
                v: 1,
                actor: "host",
                task_id: cmd.task_id,
                causation_id: cmd.enqueued_event_id,
                idem_key: EXECUTION_IDEM_KEYS.workerProgress(cmd.outbox_id, nextSeq),
                payload: {
                  task_id: cmd.task_id,
                  outbox_id: cmd.outbox_id,
                  sample_seq: nextSeq,
                  tree_hash: treeHash,
                  changed_files: Math.max(0, Math.trunc(changedFiles)),
                },
              };
              pendingProgressDraft = draftToSend;
            }
            await ctx.appendProgress([draftToSend]);
            // R46 retry-same: advance committed seq/hash and clear pending draft ONLY after appendProgress confirms
            progressSeq = Number(draftToSend.payload["sample_seq"]);
            lastProgressHash = String(draftToSend.payload["tree_hash"]);
            pendingProgressDraft = null;
          } catch (err) {
            if (isStaleClaimErr(err)) {
              staleClaimDetected = true;
            } else {
              ctx.logger.warn(
                {
                  outbox_id: cmd.outbox_id,
                  task_id: cmd.task_id,
                  types: ["worker.progress"],
                  error: err instanceof Error ? err.message : String(err),
                },
                "append_progress_failed",
              );
            }
          } finally {
            progressSampling = false;
          }
        })();
      }, progressIntervalMs);

      try {
        await startedWorker.handle.release();
      } catch (err) {
        releaseErr = err;
        // Release ack timeout / failure -> treat as potentially released: stop(0) immediately and wait boundedly!
        if (!hardKillIssued) {
          hardKillIssued = true;
          stopIssued = true;
          try {
            await startedWorker.handle.stop(0);
          } catch {
            // ignore stop send errors; fallback confirmPriorGone below will verify
          }
        }
      }

      if (releaseErr !== null) {
        // R8-03 (Auditor 1 #4): Route potentially-released rejections (e.g. launcher killed by wallclock
        // or L0 before FD 4 settled) through the unified post-exit classification & checkpoint pipeline!
        const boundedWait = await Promise.race<WorkerExitInfo | null>([
          exitPromise,
          new Promise<null>((r) => setTimeout(() => r(null), 1500)),
        ]);
        exitInfo = boundedWait ?? {
          exitCode: null,
          signal: null,
          groupEmptyConfirmed: false,
          launcherExitedAbnormally: true,
        };
      } else {
        const rawLeaderStart = startedWorker.handle.leaderStart.trim();
        const subsecDecimalMatch = /^(\d{1,12})\.(\d{1,6})$/.exec(rawLeaderStart);
        const parseableStart =
          rawLeaderStart && rawLeaderStart !== "unavailable" && !subsecDecimalMatch
            ? (rawLeaderStart.endsWith("Z") || rawLeaderStart.includes("UTC") || rawLeaderStart.includes("GMT")
                ? rawLeaderStart
                : `${rawLeaderStart} UTC`)
            : "";
        const parsedStartMs = parseableStart ? Date.parse(parseableStart) : Number.NaN;
        const procStartDigits = /^\d{1,20}$/.test(rawLeaderStart)
          ? rawLeaderStart
          : subsecDecimalMatch
            ? `${subsecDecimalMatch[1]}${(subsecDecimalMatch[2] ?? "").padEnd(6, "0")}`
            : Number.isFinite(parsedStartMs) && parsedStartMs >= 0
              ? String(Math.floor(parsedStartMs))
              : undefined;
        const workerHandlePayload: Record<string, unknown> = {
          host_id: ctx.host_id,
          ...(Number.isInteger(startedWorker.handle.pgid) && startedWorker.handle.pgid >= 1
            ? { pgid: startedWorker.handle.pgid }
            : {}),
          ...(procStartDigits !== undefined && /^\d{1,20}$/.test(procStartDigits)
            ? { proc_start: procStartDigits }
            : {}),
        };

        // Append worker.started with supervision already active (R47, R7-03 / A2 C3):
        // Race against stopEscalationPromise so a hung appendProgress NEVER blocks OS escalation or return!
        let startedEscalated: WorkerExitInfo | null = null;
        try {
          const startedOutcome = await Promise.race([
            ctx
              .appendProgress([
                {
                  type: "worker.started",
                  v: 1,
                  actor: "host",
                  task_id: cmd.task_id,
                  causation_id: cmd.enqueued_event_id,
                  idem_key: EXECUTION_IDEM_KEYS.workerStarted(cmd.outbox_id),
                  payload: {
                    task_id: cmd.task_id,
                    outbox_id: cmd.outbox_id,
                    claim_token: cmd.claim_token,
                    sandbox: cmd.payload.sandbox ?? goal.sandbox_kind,
                    workspace_ref: cmd.payload.workspace_ref ?? `ws/${cmd.task_id}`,
                    handle: workerHandlePayload,
                    attempt: cmd.payload.attempt ?? Math.max(1, cmd.attempts),
                  },
                },
              ])
              .then(() => ({ kind: "committed" as const })),
            stopEscalationPromise.then((info) => ({ kind: "escalated" as const, info })),
          ]);
          if (startedOutcome.kind === "escalated") {
            startedEscalated = startedOutcome.info;
          }
        } catch (err) {
          if (isStaleClaimErr(err)) {
            staleClaimDetected = true;
            let sent = true;
            if (!stopIssued) {
              stopIssued = true;
              sent = await safeStopHandle(2000);
            }
            const staleExit = await Promise.race<WorkerExitInfo | null>([
              exitPromise,
              new Promise<null>((r) => setTimeout(() => r(null), sent ? 2600 : 80)),
            ]);
            if (staleExit?.groupEmptyConfirmed !== true || staleExit.launcherExitedAbnormally) {
              await confirmPriorGone(cmd, ctx, ctx.host_id, {
                graceMs: 0,
                directSigkill: true,
                deadlineMs: Date.now() + 2000,
              });
            }
            return { kind: "abandoned" };
          }
          // Store error on worker.started -> stop released process cleanly within bounded time before propagating
          let sent = true;
          if (!hardKillIssued) {
            hardKillIssued = true;
            stopIssued = true;
            sent = await safeStopHandle(0);
          }
          const errExit = await Promise.race<WorkerExitInfo | null>([
            exitPromise,
            new Promise<null>((r) => setTimeout(() => r(null), sent ? 600 : 80)),
          ]);
          if (errExit?.groupEmptyConfirmed !== true || errExit.launcherExitedAbnormally) {
            await confirmPriorGone(cmd, ctx, ctx.host_id, {
              graceMs: 0,
              directSigkill: true,
              deadlineMs: Date.now() + 2000,
            });
          }
          throw err;
        }

        if (startedEscalated !== null) {
          // Hung appendProgress(worker.started) was preempted by direct OS escalation!
          const confirmedGone = await startDirectOsEscalation();
          if (staleClaimDetected) {
            return { kind: "abandoned" };
          }
          return {
            kind: "retry",
            error: confirmedGone
              ? "worker_started_append_stalled_after_os_escalation"
              : "worker_unconfirmed",
          };
        }

        // R4-9: Unlock buffered worker.output flush ONLY after worker.started has committed!
        workerStartedCommitted = true;
        triggerOutputFlush();

        await ctx.pause("worker.after_started");

        // Immediate post-started liveness check (R47), raced against exit & escalation so hung store never blocks exit!
        await Promise.race([handleControlCheck(), exitPromise, stopEscalationPromise]);

        exitInfo = await Promise.race([exitPromise, stopEscalationPromise]);
      }
    } finally {
      finishedRunning = true;
      if (selfStopTimer) {
        clearTimeout(selfStopTimer);
        selfStopTimer = null;
      }
      if (wakeTimer) clearInterval(wakeTimer);
      if (progressTimer) clearInterval(progressTimer);
      unsubWake?.();
      ctx.signal.removeEventListener("abort", onAbort);
      activeHandles.delete(cmd.task_id, cmd.outbox_id);
    }

    // R24-03 / R25-03: a lost lifecycle exit audit is not a normal completion. Reclaim and
    // checkpoint first; the retry happens only after that evidence is on disk.
    const exitAuditUnconfirmed = exitInfo.exitAuditUnconfirmed === true;
    const lifecycleAuditMissing =
      exitInfo.lifecycleFlushIncomplete === true ||
      exitAuditUnconfirmed ||
      deps.runtime.readLifecycleAuditMissing?.(cmd.outbox_id) === true;
    if (lifecycleAuditMissing) {
      try {
        deps.runtime.markLifecycleAuditMissing?.(cmd.outbox_id);
      } catch {
        // The retry itself is fail-closed; the marker is the restart credential.
      }
    }

    // Flush remaining translated lines without launching an unbounded background write yet.
    // R3-1: if stream was truncated by L0 output limit or abnormal launcher exit, discard undecided
    // redactor tail instead of flushing a cut-off secret prefix as natural EOF.
    const streamTruncated =
      exitInfo.outputTruncated === true ||
      exitInfo.l0Exceeded?.resource === "output" ||
      exitInfo.launcherExitedAbnormally === true ||
      outputLimitTriggered !== null;
    const finishedStream = translator.finish({ truncated: streamTruncated });
    if (finishedStream.lines.length > 0) {
      hadOutput = true;
      enqueueProgressWrite(toWorkerOutputDrafts(cmd, goal.worker_kind, finishedStream.lines), {
        deferFlush: true,
      });
    }

    // R5-03 / R5-01 (A1 #4 / A2 C2, C4 / C6-TR-09 / D-3):
    // ALWAYS confirm Group B is empty FIRST, BEFORE awaiting potentially hung appendProgress writes!
    const neededRecovery =
      exitInfo.groupEmptyConfirmed !== true || exitInfo.launcherExitedAbnormally === true;
    let recoveredGone = true;
    if (neededRecovery || lifecycleAuditMissing) {
      if (directEscalationPromise) {
        recoveredGone = await directEscalationPromise;
      } else {
        recoveredGone = false;
      }
      if (!recoveredGone) {
        const escalateDirect =
          hardKillIssued ||
          killObservedBeforeEmpty ||
          stoppedByWallclock ||
          outputLimitTriggered !== null ||
          staleClaimDetected;
        recoveredGone = await confirmPriorGone(cmd, ctx, ctx.host_id, {
          graceMs: escalateDirect ? 0 : 2000,
          directSigkill: escalateDirect,
          deadlineMs: Date.now() + 2500,
        });
      }
    }

    if (staleClaimDetected) {
      return { kind: "abandoned" };
    }

    // Check L0 resource violation (from launcher or translator) -> atomic [guard.escalated, worker.exited] batch (R41)
    const l0Violation: PendingOutputL0Violation | undefined =
      exitInfo.l0Exceeded ??
      (outputLimitTriggered
        ? {
            resource: "output" as const,
            observed: (outputLimitTriggered as { observed: number }).observed,
            threshold: (outputLimitTriggered as { threshold: number }).threshold,
          }
        : undefined);
    const effectiveWallclock = stoppedByWallclock || exitInfo.wallclockTimedOut === true;
    const effectiveWallclockDetail =
      wallclockDetail ?? (exitInfo.wallclockTimedOut ? "worker wallclock timeout" : "executor hard deadline");

    const terminalHint: { readonly reason: WorkerExitReason; readonly detail: string } | undefined =
      killObservedBeforeEmpty
        ? { reason: "killed", detail: releaseErr !== null ? "killed during release" : "killed via independent recovery" }
        : effectiveWallclock
          ? { reason: "timeout", detail: effectiveWallclockDetail }
          : l0Violation
            ? (() => {
                const cls = classifyExitReason({ l0Exceeded: l0Violation.resource });
                return { reason: cls.reason, detail: cls.detail };
              })()
            : stoppedByNormalStop
              ? (() => {
                  const cls = classifyExitReason({ stoppedByNormalStop: true });
                  return { reason: cls.reason, detail: cls.detail };
                })()
              : neededRecovery && !exitAuditUnconfirmed
                ? { reason: "crashed", detail: "launcher exited abnormally; group confirmed empty" }
                : undefined;

    // R7-01 / R8-03 (A1 #4, #5 / A2 C1, C3 / C2-CMD-05 [dead-after-intent]):
    // NEVER return { kind: "dead" } after beginSpawn has succeeded!
    // Persist the L0/output checkpoint immediately (BEFORE potentially stalled output commits);
    // if disk persistence fails (ENOSPC/EIO), retain in-process handoff for same-dispatcher retry
    // recovery, log the error, and either commit in-memory Completion directly once group B is empty
    // & store writes succeeded, or return lawful retry.
    function tryPersistPendingOutput(
      artifactStored: boolean,
      overrideDurationMs?: number,
    ): { readonly ok: true } | { readonly ok: false; readonly error: string } {
      if (staleClaimDetected || !deps.runtime.savePendingOutput) {
        return { ok: true };
      }
      const resolvedDurationMs = overrideDurationMs ?? Math.max(0, Math.round(syncNowMs() - startedAtMs));
      const existingDiskState = deps.runtime.readPendingOutputState?.(prepared.workspace.metaDir);
      const diskGenFloor =
        existingDiskState?.status === "ok"
          ? Math.max(existingDiskState.record.generation ?? 0, existingDiskState.record.unpersistedNewerGen ?? 0)
          : 0;
      const gen = allocateCheckpointGen(cmd.outbox_id, diskGenFloor);
      const record: PendingOutputRecord = {
        batches: pendingOutputBatches.map((batch) => [...batch]),
        ...(!artifactStored
          ? { streamBytesBase64: Buffer.from(finishedStream.streamBytes).toString("base64") }
          : {}),
        artifactStored,
        artifactExpected: !artifactStored,
        ...(l0Violation && !killObservedBeforeEmpty ? { l0Violation } : {}),
        ...(terminalHint ? { exitReason: terminalHint.reason, exitDetail: terminalHint.detail } : {}),
        exitCode: exitInfo.exitCode,
        signal: exitInfo.signal,
        durationMs: resolvedDurationMs,
        generation: gen,
      };
      try {
        deps.runtime.savePendingOutput(prepared.workspace.metaDir, record);
        pendingHandoffByOutbox.delete(cmd.outbox_id);
        return { ok: true };
      } catch (err) {
        pendingHandoffByOutbox.set(cmd.outbox_id, record);
        const msg = err instanceof Error ? err.message : String(err);
        ctx.logger.error(
          { outbox_id: cmd.outbox_id, task_id: cmd.task_id, error: msg },
          "pending_output_checkpoint_failed",
        );
        return { ok: false, error: msg };
      }
    }

    // R7-01 (A1 #4): Persist known L0 / terminal outcome & pending output batches BEFORE awaiting
    // potentially stalled appendProgress(worker.output) flushes so a crash mid-flush recovers exact L0 evidence!
    if (
      l0Violation !== undefined ||
      terminalHint !== undefined ||
      pendingOutputBatches.length > 0 ||
      finishedStream.streamBytes.byteLength > 0
    ) {
      tryPersistPendingOutput(false);
    }

    if (lifecycleAuditMissing) {
      return { kind: "retry", error: "lifecycle_exit_audit_incomplete" };
    }

    // Bounded post-exit flush so a hung store cannot stall process completion or retry handoff.
    let flushTimedOut = false;
    if (outputFlushInFlight) {
      const waited = await waitWithTimeout(outputFlushInFlight, DEFAULT_POST_EXIT_FLUSH_TIMEOUT_MS);
      if (waited.timedOut) {
        flushDetached = true;
        flushTimedOut = true;
      }
    }
    if (!flushTimedOut && workerStartedCommitted && !staleClaimDetected && pendingOutputBatches.length > 0) {
      await flushPendingOutputs({
        maxRetries: 2,
        perCallTimeoutMs: DEFAULT_POST_EXIT_FLUSH_TIMEOUT_MS,
      });
    }

    if (staleClaimDetected) {
      return { kind: "abandoned" };
    }

    if (!recoveredGone) {
      let checkpointErr: string | undefined;
      if (
        pendingOutputBatches.length > 0 ||
        finishedStream.streamBytes.byteLength > 0 ||
        l0Violation !== undefined
      ) {
        const saved = tryPersistPendingOutput(false);
        if (!saved.ok) checkpointErr = saved.error;
      }
      return {
        kind: "retry",
        error: checkpointErr
          ? `worker_unconfirmed; checkpoint_persist_failed: ${checkpointErr}`
          : "worker_unconfirmed",
      };
    }

    // R4-9 / R5-03 / R7-01: If unpersisted worker.output batches remain after bounded flush,
    // refresh checkpoint best-effort and return lawful retry (NEVER dead after beginSpawn!).
    // Skip only when release() rejected before worker.started ever committed (worker.output cannot precede worker.started).
    if (pendingOutputBatches.length > 0 && !(releaseErr !== null && !workerStartedCommitted)) {
      const saved = tryPersistPendingOutput(false);
      return {
        kind: "retry",
        error: saved.ok
          ? "unpersisted worker.output batches remaining"
          : `unpersisted worker.output batches remaining; checkpoint_persist_failed: ${saved.error}`,
      };
    }

    // Refresh pre-artifact checkpoint (dropping already-flushed batches); on disk error (ENOSPC),
    // continue directly to putArtifact + in-memory Completion since group B is confirmed empty!
    if (finishedStream.streamBytes.byteLength > 0 || l0Violation !== undefined || terminalHint !== undefined) {
      tryPersistPendingOutput(false);
    }

    // Store full redacted output stream artifact (C6-OUT-01)
    try {
      await ctx.artifacts.putArtifact(cmd.goal_id, "worker_output", finishedStream.streamBytes);
    } catch (err) {
      if (isStaleClaimErr(err)) {
        return { kind: "abandoned" };
      }
      const saved = tryPersistPendingOutput(false);
      return {
        kind: "retry",
        error: saved.ok
          ? "unpersisted worker_output artifact remaining"
          : `unpersisted worker_output artifact remaining; checkpoint_persist_failed: ${saved.error}`,
      };
    }

    const exitedAtMs = await ctx.nowMs();
    const durationMs = Math.max(0, Math.round(exitedAtMs - startedAtMs));

    // Persist compact post-artifact checkpoint (artifactStored: true + L0/exit outcome) strictly before returning
    // completion drafts; if local disk write fails (ENOSPC), still return lawful Completion directly!
    if (l0Violation !== undefined || terminalHint !== undefined || finishedStream.streamBytes.byteLength > 0) {
      tryPersistPendingOutput(true, durationMs);
    }
    pendingHandoffByOutbox.delete(cmd.outbox_id);

    const releaseErrObj =
      releaseErr !== null
        ? (releaseErr as { refusedReason?: string; execFailed?: boolean; message?: string })
        : null;
    const effectiveRefusedReason = exitInfo.refusedReason ?? releaseErrObj?.refusedReason;
    const effectiveExecFailed = exitInfo.execFailed === true || releaseErrObj?.execFailed === true;

    if (neededRecovery) {
      if (killObservedBeforeEmpty) {
        return {
          kind: "complete",
          drafts: [
            makeWorkerExitedDraft(
              cmd,
              "killed",
              exitInfo.exitCode,
              releaseErr !== null ? "killed during release" : "killed via independent recovery",
              {
                signal: exitInfo.signal,
                durationMs,
              },
            ),
          ],
        };
      }
      if (effectiveWallclock) {
        return {
          kind: "complete",
          drafts: [
            makeWorkerExitedDraft(cmd, "timeout", exitInfo.exitCode, effectiveWallclockDetail, {
              signal: exitInfo.signal,
              durationMs,
            }),
          ],
        };
      }
      if (l0Violation) {
        const detector = `resource_${l0Violation.resource}`;
        const cls = classifyExitReason({ l0Exceeded: l0Violation.resource });
        return {
          kind: "complete",
          drafts: [
            makeGuardEscalatedDraft(cmd, detector, l0Violation.observed, l0Violation.threshold),
            makeWorkerExitedDraft(cmd, cls.reason, exitInfo.exitCode, cls.detail, {
              signal: exitInfo.signal,
              durationMs,
            }),
          ],
        };
      }
      if (stoppedByNormalStop) {
        const cls = classifyExitReason({ stoppedByNormalStop: true });
        return {
          kind: "complete",
          drafts: [
            makeWorkerExitedDraft(cmd, cls.reason, exitInfo.exitCode, cls.detail, {
              signal: exitInfo.signal,
              durationMs,
            }),
          ],
        };
      }
      if (releaseErrObj !== null) {
        const detail =
          effectiveRefusedReason === "snapshot_mismatch"
            ? "snapshot verification failed"
            : effectiveRefusedReason
              ? effectiveRefusedReason
              : effectiveExecFailed
                ? "exec_failed"
                : (releaseErrObj.message ?? "release failed");
        return {
          kind: "complete",
          drafts: [
            makeWorkerExitedDraft(cmd, "crashed", exitInfo.exitCode, detail, {
              signal: exitInfo.signal,
              durationMs,
            }),
          ],
        };
      }
      return {
        kind: "complete",
        drafts: [
          makeWorkerExitedDraft(cmd, "crashed", null, "launcher exited abnormally; group confirmed empty", {
            signal: exitInfo.signal,
            durationMs,
          }),
        ],
      };
    }

    if (l0Violation && !killObservedBeforeEmpty) {
      const detector = `resource_${l0Violation.resource}`;
      const cls = classifyExitReason({ l0Exceeded: l0Violation.resource });
      return {
        kind: "complete",
        drafts: [
          makeGuardEscalatedDraft(cmd, detector, l0Violation.observed, l0Violation.threshold),
          makeWorkerExitedDraft(cmd, cls.reason, exitInfo.exitCode, cls.detail, {
            signal: exitInfo.signal,
            durationMs,
          }),
        ],
      };
    }

    // Check wallclock timeout & kill BEFORE shim refusal / releaseErr so pre-FD4 wallclock/kill is never misclassified as crashed!
    if (killObservedBeforeEmpty) {
      return {
        kind: "complete",
        drafts: [
          makeWorkerExitedDraft(
            cmd,
            "killed",
            exitInfo.exitCode,
            releaseErr !== null ? "killed during release" : "killed",
            {
              signal: exitInfo.signal,
              durationMs,
            },
          ),
        ],
      };
    }
    if (effectiveWallclock) {
      return {
        kind: "complete",
        drafts: [
          makeWorkerExitedDraft(cmd, "timeout", exitInfo.exitCode, effectiveWallclockDetail, {
            signal: exitInfo.signal,
            durationMs,
          }),
        ],
      };
    }

    // Explicit shim refusal or exec failure MUST NEVER be classified as normal 'exited' or snapshotted (Auditor1 #1 / C6-TR-12b)
    if (effectiveRefusedReason) {
      const detail =
        effectiveRefusedReason === "snapshot_mismatch"
          ? "snapshot verification failed"
          : effectiveRefusedReason;
      return {
        kind: "complete",
        drafts: [
          makeWorkerExitedDraft(cmd, "crashed", exitInfo.exitCode, detail, {
            signal: exitInfo.signal,
            durationMs,
          }),
        ],
      };
    }
    if (effectiveExecFailed) {
      return {
        kind: "complete",
        drafts: [
          makeWorkerExitedDraft(cmd, "crashed", exitInfo.exitCode, "exec_failed", {
            signal: exitInfo.signal,
            durationMs,
          }),
        ],
      };
    }
    if (releaseErrObj !== null) {
      return {
        kind: "complete",
        drafts: [
          makeWorkerExitedDraft(
            cmd,
            "crashed",
            exitInfo.exitCode,
            releaseErrObj.message ?? "release failed",
            {
              signal: exitInfo.signal,
              durationMs,
            },
          ),
        ],
      };
    }

    // Classify exit reason via single authoritative table (D-7)
    const classified = classifyExitReason({
      killObservedBeforeEmpty,
      stoppedByWallclock: effectiveWallclock,
      ...(wallclockDetail !== undefined ? { wallclockDetail } : {}),
      stoppedByNormalStop,
      selfExited: !effectiveWallclock && !killObservedBeforeEmpty && !stoppedByNormalStop && exitInfo.signal === null,
      exitCode: exitInfo.exitCode,
      hadOutput,
      externalSignal: exitInfo.signal,
    });

    const exitedDraft = makeWorkerExitedDraft(cmd, classified.reason, exitInfo.exitCode, classified.detail, {
      signal: exitInfo.signal,
      durationMs,
    });

    if (classified.reason !== "exited") {
      return { kind: "complete", drafts: [exitedDraft] };
    }

    // Group B is confirmed empty -> judge workspace snapshot BEFORE writing any git object (INV-TR-3, C6-TR-06)
    const taskScopeGlobs = cmd.payload.scope_globs ?? goal.target.allowed_scope;
    const judged = await deps.runtime.evaluateSnapshot({
      integrationRepoDir,
      baseCommit,
      treeDir: prepared.workspace.treeDir,
      taskScopeGlobs,
      allowedScopeGlobs: goal.target.allowed_scope,
      knownSecrets,
    });

    if (!judged.scopeOk) {
      // R4-4 defense-in-depth: never emit an unredacted secret inside task.evidence.out_of_scope
      const safeOutOfScope = judged.outOfScope.map((entry) =>
        redact(entry, knownSecrets).hits.length > 0 ? "<secret:redacted_path>" : entry,
      );
      const evidenceDraft: EventDraft = {
        type: "task.evidence",
        v: 1,
        actor: "host",
        task_id: cmd.task_id,
        causation_id: cmd.enqueued_event_id,
        idem_key: EXECUTION_IDEM_KEYS.taskEvidence(cmd.outbox_id),
        payload: {
          task_id: cmd.task_id,
          outbox_id: cmd.outbox_id,
          scope_ok: false,
          out_of_scope: safeOutOfScope,
          files: [],
          result_commit: null,
          diff_artifact: null,
          worker_report: null,
          argv_artifact: null,
        },
      };
      return { kind: "complete", drafts: [exitedDraft, evidenceDraft] };
    }

    const committed = await deps.vcs.commitSnapshot(integrationRepoDir, baseCommit, judged.entries);
    const redactedDiff = redact(committed.diffText, knownSecrets).text;
    const diffArt = await ctx.artifacts.putArtifact(
      cmd.goal_id,
      "diff",
      Buffer.from(redactedDiff, "utf8"),
    );

    const evidenceDraft: EventDraft = {
      type: "task.evidence",
      v: 1,
      actor: "host",
      task_id: cmd.task_id,
      causation_id: cmd.enqueued_event_id,
      idem_key: EXECUTION_IDEM_KEYS.taskEvidence(cmd.outbox_id),
      payload: {
        task_id: cmd.task_id,
        outbox_id: cmd.outbox_id,
        scope_ok: true,
        out_of_scope: [],
        files: committed.files,
        result_commit: committed.resultCommit,
        diff_artifact: `artifact:${diffArt.sha256}`,
        worker_report: null,
        argv_artifact: null,
      },
    };
    return { kind: "complete", drafts: [exitedDraft, evidenceDraft] };
  }

  async function confirmPriorGone(
    cmd: ClaimedCommand<StartWorkerPayload>,
    ctx: ExecContext,
    spawnHost: string | null,
    stopOpts?: {
      readonly graceMs?: number;
      readonly directSigkill?: boolean;
      readonly deadlineMs?: number;
      readonly hasStartedEvent?: boolean;
    },
  ): Promise<boolean> {
    // R4-C1: ZERO trust checks during recover / cleanup!
    if (spawnHost && spawnHost !== ctx.host_id) {
      return false;
    }
    const metaDir = deps.runtime.metaDirForTask(cmd.task_id, cmd.outbox_id);
    const pidState = deps.runtime.readWorkerPidState
      ? deps.runtime.readWorkerPidState(metaDir)
      : (() => {
          const r = deps.runtime.readWorkerPid(metaDir);
          return r ? ({ status: "ok" as const, record: r }) : ({ status: "missing" as const });
        })();
    const launcherState = deps.runtime.readLauncherRecordState
      ? deps.runtime.readLauncherRecordState(metaDir)
      : ({ status: "missing" as const });
    // R17-02 / R17-03 (A1 C2, A1 C3, A2 C1, A2 C2): NEVER return early on corrupt host record!
    // Evaluate unified release evidence across host state, pid/launcher records, release_authorized,
    // lifecycle log, and started event, then ALWAYS run independent Group A/B termination while
    // preserving host/release-auth corruption into the final unconfirmed outcome!
    const hostRunState = deps.runtime.readHostRunState?.(cmd.outbox_id);
    const hostRecord = hostRunState?.status === "ok" ? hostRunState.record : null;
    const lifecycleReleased =
      deps.runtime.hasLifecycleNotifiedOrStart?.(cmd.goal_id, cmd.outbox_id) === true;
    const releaseAuthState = deps.runtime.readReleaseAuthState?.(metaDir);
    const hasLauncherOnly =
      pidState.status === "missing" &&
      (launcherState.status !== "missing" || deps.runtime.hasLauncherRecord(metaDir));
    let latestPidState = pidState;
    const currentReleaseEvidence = () =>
      evaluateReleaseEvidence({
        ...(hostRunState !== undefined ? { hostRunState } : {}),
        pidState: latestPidState,
        launcherState,
        ...(releaseAuthState !== undefined ? { releaseAuthState } : {}),
        lifecycleReleased,
        hasStartedEvent: stopOpts?.hasStartedEvent === true,
        ...(deps.runtime.hasMetaDir ? { metaDirExists: deps.runtime.hasMetaDir(metaDir) } : {}),
      });
    const initialReleaseEvidence = currentReleaseEvidence();
    const isCustodyArmed = (): boolean => currentReleaseEvidence().custodyRequired;
    const expectedRootPid = (): number | undefined =>
      (latestPidState.status === "ok" ? latestPidState.record.leader_pid : undefined) ??
      hostRecord?.leader_pid;
    // R17-01 (A1 C1): Same-UID `.host-run-state` JSON on disk NEVER authorizes cross-process disk custody keys!
    const hostWriteConfinement: "seatbelt" | "none" = "none";
    const stopped = await stopAndConfirmGroupB({
      processControl: deps.processControl,
      outboxId: cmd.outbox_id,
      pidRecord: pidState.status === "ok" ? pidState.record : null,
      pidRecordCorrupt: pidState.status === "corrupt",
      launcherRecord: launcherState.status === "ok" ? launcherState.record : null,
      launcherRecordCorrupt: launcherState.status === "corrupt",
      hostRecordCorrupt: initialReleaseEvidence.hostStateCorrupt || initialReleaseEvidence.releaseAuthCorrupt,
      ...(initialReleaseEvidence.detail !== undefined
        ? { hostRecordCorruptDetail: initialReleaseEvidence.detail }
        : {}),
      rereadPidRecord: () => {
        latestPidState = deps.runtime.readWorkerPidState
          ? deps.runtime.readWorkerPidState(metaDir)
          : (() => {
              const r = deps.runtime.readWorkerPid(metaDir);
              return r ? ({ status: "ok" as const, record: r }) : ({ status: "missing" as const });
            })();
        return latestPidState;
      },
      ...(deps.runtime.readTrackedDescendants
        ? {
            readTrackedDescendants: () => {
              const armed = isCustodyArmed();
              const rootPid = expectedRootPid();
              return deps.runtime.readTrackedDescendants!(metaDir, {
                outboxId: cmd.outbox_id,
                ...(rootPid !== undefined ? { expectedRootPid: rootPid } : {}),
                writeConfinement: hostWriteConfinement,
                requireLedger: armed,
                requireDrained: armed,
              });
            },
          }
        : {}),
      writeConfinement: hostWriteConfinement,
      hasLauncherOnly,
      graceMs: stopOpts?.graceMs ?? (cmd.goal_kill_requested ? 2000 : 5000),
      ...(stopOpts?.directSigkill !== undefined ? { directSigkill: stopOpts.directSigkill } : {}),
      ...(isCustodyArmed() ? { allowGracefulLauncherDrainMs: 350 } : {}),
      ...(stopOpts?.deadlineMs !== undefined ? { deadlineMs: stopOpts.deadlineMs } : {}),
      onSignalSent: (signal, pgid, meta) =>
        deps.runtime.recordSignalLifecycle?.({
          role: "worker",
          goalId: cmd.goal_id,
          taskId: cmd.task_id,
          outboxId: cmd.outbox_id,
          pgid,
          signal,
          ...(meta ? { monotonicMs: meta.monotonicMs, wallTs: meta.wallTs } : {}),
        }),
      persistSignalAuditDebt: (entries) => {
        for (const e of entries) {
          deps.runtime.recordSignalLifecycleDebt?.({
            role: "worker",
            goalId: cmd.goal_id,
            taskId: cmd.task_id,
            outboxId: cmd.outbox_id,
            pgid: e.pgid,
            signal: e.signal,
            monotonicMs: e.meta.monotonicMs,
            wallTs: e.meta.wallTs,
          });
        }
      },
    });
    return stopped.confirmedGone;
  }

  async function recover(
    cmd: ClaimedCommand<StartWorkerPayload>,
    prior: PriorTrace,
    ctx: ExecContext,
  ): Promise<Completion> {
    // C6-TR-03a [a]: no prior spawn intent -> execute normally, unless a lost audit already forbids replay.
    if (prior.spawn_intent_at === null) {
      if (deps.runtime.readLifecycleAuditMissing?.(cmd.outbox_id)) {
        return { kind: "retry", error: "lifecycle_exit_audit_incomplete" };
      }
      return execute(cmd, ctx);
    }

    const metaDir = deps.runtime.metaDirForTask(cmd.task_id, cmd.outbox_id);
    let auditMissing = deps.runtime.readLifecycleAuditMissing?.(cmd.outbox_id) === true;
    const hasExited = prior.events_for_outbox.some((e) => e.type === "worker.exited");

    // R25-03: reclaim the verified identity before either completing or refusing the lost audit.
    const hasWorkerStartedEvent = prior.events_for_outbox.some((e) => e.type === "worker.started");
    const gone = await confirmPriorGone(cmd, ctx, prior.spawn_host, {
      hasStartedEvent: hasWorkerStartedEvent,
    });
    if (!gone) {
      return { kind: "retry", error: "worker_unconfirmed" };
    }

    // R28-05: after processes are gone, durable launcher exit evidence clears exit_audit_pending.
    if (auditMissing && deps.runtime.reconcileExitAuditPending?.(cmd.goal_id, cmd.outbox_id)) {
      auditMissing = deps.runtime.readLifecycleAuditMissing?.(cmd.outbox_id) === true;
    }

    // C6-TR-03a [f]: worker.exited is already committed. Confirming the group is gone finishes
    // with zero new events. A missing exit audit stays a warning; it must not retry forever.
    if (hasExited) {
      if (auditMissing) {
        ctx.logger.warn(
          { outbox_id: cmd.outbox_id, task_id: cmd.task_id },
          "lifecycle_exit_audit_missing",
        );
      }
      deps.runtime.clearPendingOutput?.(metaDir);
      return { kind: "complete", drafts: [] };
    }

    if (auditMissing) {
      return { kind: "retry", error: "lifecycle_exit_audit_incomplete" };
    }

    // R5-03 / R7-01 (A1 #4 / A2 C1): Resume persisted sanitized worker.output batches, worker_output artifact,
    // and any pending L0 guard.escalated + worker.exited outcome across claim boundaries.
    // NEVER return dead after spawn_intent; distinguish missing (ENOENT) vs corrupt/unreadable checkpoints!
    function trySaveRecoverCheckpoint(
      rec: PendingOutputRecord,
    ): { readonly ok: true } | { readonly ok: false; readonly error: string } {
      if (!deps.runtime.savePendingOutput) return { ok: true };
      const gen = allocateCheckpointGen(
        cmd.outbox_id,
        Math.max(rec.generation ?? 0, rec.unpersistedNewerGen ?? 0),
      );
      const stampedRec: PendingOutputRecord = { ...rec, generation: gen };
      try {
        deps.runtime.savePendingOutput(metaDir, stampedRec);
        pendingHandoffByOutbox.delete(cmd.outbox_id);
        return { ok: true };
      } catch (err) {
        pendingHandoffByOutbox.set(cmd.outbox_id, stampedRec);
        const msg = err instanceof Error ? err.message : String(err);
        ctx.logger.error(
          { outbox_id: cmd.outbox_id, task_id: cmd.task_id, error: msg },
          "pending_output_checkpoint_failed",
        );
        return { ok: false, error: msg };
      }
    }

    const pendingState = deps.runtime.readPendingOutputState
      ? deps.runtime.readPendingOutputState(metaDir)
      : (() => {
          const rec = deps.runtime.readPendingOutput?.(metaDir) ?? null;
          return rec ? ({ status: "ok" as const, record: rec }) : ({ status: "missing" as const });
        })();

    if (pendingState.status === "corrupt" || pendingState.status === "unreadable") {
      ctx.logger.error(
        {
          outbox_id: cmd.outbox_id,
          task_id: cmd.task_id,
          status: pendingState.status,
          detail: pendingState.detail,
        },
        "pending_output_checkpoint_unreadable",
      );
      return {
        kind: "retry",
        error: `pending_output_checkpoint_${pendingState.status}: ${pendingState.detail}`,
      };
    }

    // R13-04 / R14-05 (A1 C4, C5; A2 #6): Read durable identity-bound supervisor L0 breach record
    // (<metaDir>/l0-breach.json) pre-reserved before `go` and overwritten in-place by launcher.js at L0 trigger.
    const supervisorL0State = deps.runtime.readSupervisorL0BreachState?.(metaDir, cmd.outbox_id);
    if (supervisorL0State?.status === "corrupt") {
      deps.runtime.markHostL0Unresolved?.(cmd.outbox_id, "breached");
      ctx.logger.error(
        {
          outbox_id: cmd.outbox_id,
          task_id: cmd.task_id,
          detail: supervisorL0State.detail,
        },
        "supervisor_l0_breach_corrupt",
      );
      return {
        kind: "retry",
        error: `supervisor_l0_breach_corrupt: ${supervisorL0State.detail}`,
      };
    }
    const postStopPidState = deps.runtime.readWorkerPidState
      ? deps.runtime.readWorkerPidState(metaDir)
      : (() => {
          const r = deps.runtime.readWorkerPid(metaDir);
          return r ? ({ status: "ok" as const, record: r }) : ({ status: "missing" as const });
        })();
    const l0BreachWasReserved =
      postStopPidState.status === "ok" && postStopPidState.record.l0_breach_reserved === true;
    if (l0BreachWasReserved && supervisorL0State?.status === "missing") {
      deps.runtime.markHostL0Unresolved?.(cmd.outbox_id, "armed");
      ctx.logger.error(
        {
          outbox_id: cmd.outbox_id,
          task_id: cmd.task_id,
        },
        "supervisor_l0_breach_missing_after_reserve",
      );
      return {
        kind: "retry",
        error: "supervisor_l0_breach_missing_after_reserve: pre-reserved l0-breach.json missing or invalidated after write failure",
      };
    }

    const diskPending = pendingState.status === "ok" ? pendingState.record : null;
    const inMemPending = pendingHandoffByOutbox.get(cmd.outbox_id) ?? null;
    const diskGen = diskPending?.generation ?? 0;
    const inMemGen = inMemPending?.generation ?? 0;
    const isPendingIncomplete = (rec: PendingOutputRecord): boolean =>
      rec.batchesMissingReason !== undefined ||
      (rec.artifactExpected === true &&
        !rec.artifactStored &&
        (rec.streamMissingReason !== undefined || rec.streamBytesBase64 === undefined));

    // R13-04 (A2 #4): Compare generations between disk and same-process in-memory handoff!
    //  - If same-process in-memory handoff is strictly newer than disk (inMemGen > diskGen), recover in-memory gen!
    //  - If disk flags unpersistedNewerGen not covered by in-memory handoff (e.g. after host restart), FAIL CLOSED!
    let pending: PendingOutputRecord | null;
    if (inMemPending && (!diskPending || inMemGen > diskGen)) {
      pending = inMemPending;
    } else if (diskPending) {
      if (
        diskPending.unpersistedNewerGen !== undefined &&
        (!inMemPending || inMemGen < diskPending.unpersistedNewerGen)
      ) {
        ctx.logger.error(
          {
            outbox_id: cmd.outbox_id,
            task_id: cmd.task_id,
            disk_gen: diskGen,
            unpersisted_newer_gen: diskPending.unpersistedNewerGen,
          },
          "pending_output_newer_generation_unpersisted",
        );
        return {
          kind: "retry",
          error: `pending_output_newer_generation_unpersisted: disk gen=${diskGen} behind uncommitted gen=${diskPending.unpersistedNewerGen}`,
        };
      }
      pending = diskPending;
    } else {
      pending = null;
    }
    if (pending && supervisorL0State?.status === "ok" && !pending.l0Violation) {
      pending = { ...pending, l0Violation: supervisorL0State.violation };
    }
    if (pending && isPendingIncomplete(pending)) {
      if (inMemPending && !isPendingIncomplete(inMemPending)) {
        pending =
          supervisorL0State?.status === "ok" && !inMemPending.l0Violation
            ? { ...inMemPending, l0Violation: supervisorL0State.violation }
            : inMemPending;
      } else {
        const detail =
          pending.streamMissingReason ??
          pending.batchesMissingReason ??
          "missing persisted worker_output stream bytes";
        ctx.logger.error(
          {
            outbox_id: cmd.outbox_id,
            task_id: cmd.task_id,
            detail,
          },
          "pending_output_evidence_incomplete",
        );
        return {
          kind: "retry",
          error: `pending_output_evidence_incomplete: ${detail}`,
        };
      }
    }
    if (pending) {
      const remaining = pending.batches.map((b) => [...b]);
      while (remaining.length > 0) {
        const batch = remaining[0];
        if (!batch || batch.length === 0) {
          remaining.shift();
          continue;
        }
        try {
          await ctx.appendProgress(batch);
          remaining.shift();
        } catch (err) {
          if (isStaleClaimErr(err)) {
            return { kind: "abandoned" };
          }
          const saved = trySaveRecoverCheckpoint({
            ...pending,
            batches: remaining,
          });
          return {
            kind: "retry",
            error: saved.ok
              ? "unpersisted worker.output batches remaining"
              : `unpersisted worker.output batches remaining; checkpoint_persist_failed: ${saved.error}`,
          };
        }
      }

      if (!pending.artifactStored && pending.streamBytesBase64 !== undefined) {
        try {
          await ctx.artifacts.putArtifact(
            cmd.goal_id,
            "worker_output",
            Buffer.from(pending.streamBytesBase64, "base64"),
          );
        } catch (err) {
          if (isStaleClaimErr(err)) {
            return { kind: "abandoned" };
          }
          const saved = trySaveRecoverCheckpoint({
            ...pending,
            batches: [],
            artifactStored: false,
          });
          return {
            kind: "retry",
            error: saved.ok
              ? "unpersisted worker_output artifact remaining"
              : `unpersisted worker_output artifact remaining; checkpoint_persist_failed: ${saved.error}`,
          };
        }
      }

      // Persist compact flushed checkpoint (best-effort; on ENOSPC still return lawful Completion directly!)
      trySaveRecoverCheckpoint({
        batches: [],
        artifactStored: pending.artifactStored || pending.streamBytesBase64 !== undefined,
        artifactExpected: false,
        ...(pending.l0Violation ? { l0Violation: pending.l0Violation } : {}),
        ...(pending.exitReason ? { exitReason: pending.exitReason } : {}),
        ...(pending.exitDetail ? { exitDetail: pending.exitDetail } : {}),
        exitCode: pending.exitCode,
        signal: pending.signal,
        ...(pending.durationMs !== undefined ? { durationMs: pending.durationMs } : {}),
      });
      pendingHandoffByOutbox.delete(cmd.outbox_id);

      const durOpts = {
        signal: pending.signal,
        ...(pending.durationMs !== undefined ? { durationMs: pending.durationMs } : {}),
      };
      if (pending.l0Violation) {
        const detector = `resource_${pending.l0Violation.resource}`;
        const cls = classifyExitReason({ l0Exceeded: pending.l0Violation.resource });
        return {
          kind: "complete",
          drafts: [
            makeGuardEscalatedDraft(
              cmd,
              detector,
              pending.l0Violation.observed,
              pending.l0Violation.threshold,
            ),
            makeWorkerExitedDraft(cmd, cls.reason, pending.exitCode, cls.detail, durOpts),
          ],
        };
      }
      if (pending.exitReason && pending.exitReason !== "exited") {
        return {
          kind: "complete",
          drafts: [
            makeWorkerExitedDraft(
              cmd,
              pending.exitReason,
              pending.exitCode,
              pending.exitDetail ?? "dispatcher lost before completion",
              durOpts,
            ),
          ],
        };
      }
      if (supervisorL0State?.status === "armed" || supervisorL0State?.status === "breach_pending") {
        const unresolvedState = supervisorL0State.status === "breach_pending" ? "breach_pending" : "armed";
        deps.runtime.markHostL0Unresolved?.(cmd.outbox_id, unresolvedState);
        ctx.logger.error(
          { outbox_id: cmd.outbox_id, task_id: cmd.task_id, l0_state: unresolvedState },
          "supervisor_l0_breach_still_armed",
        );
        return {
          kind: "retry",
          error:
            `supervisor_l0_breach_still_${unresolvedState}: l0-breach.json remained ${unresolvedState} (terminal L0 verdict unconfirmed)`,
        };
      }
      return {
        kind: "complete",
        drafts: [
          makeWorkerExitedDraft(
            cmd,
            "crashed",
            pending.exitCode,
            "dispatcher lost before completion",
            durOpts,
          ),
        ],
      };
    }

    // R11-04 (A2 #3): If release_authorized is unreadable, or if release WAS authorized on disk while
    // the mandatory pre-allocated v3 checkpoint slots are absent (`reservedSlotsPresent === false`),
    // fail closed with retry instead of fabricating ordinary worker.exited{crashed} and dropping L0/output!
    const releaseAuthState = deps.runtime.readReleaseAuthState?.(metaDir);
    if (releaseAuthState?.status === "unreadable") {
      ctx.logger.error(
        { outbox_id: cmd.outbox_id, task_id: cmd.task_id, detail: releaseAuthState.detail },
        "release_auth_unreadable_in_recover",
      );
      return {
        kind: "retry",
        error: `release_auth_unreadable: ${releaseAuthState.detail}`,
      };
    }
    if (
      releaseAuthState?.status === "present" &&
      pendingState.status === "missing" &&
      "reservedSlotsPresent" in pendingState &&
      pendingState.reservedSlotsPresent === false
    ) {
      ctx.logger.error(
        { outbox_id: cmd.outbox_id, task_id: cmd.task_id },
        "pending_output_checkpoint_missing_after_release",
      );
      return {
        kind: "retry",
        error: "pending_output_checkpoint_missing_after_release: release_authorized present without reserved checkpoint slots",
      };
    }

    // R13-04 (A1 C4): If supervisor durably persisted <metaDir>/l0-breach.json before host crashed (prior to
    // receiving the `exited` frame or writing any host checkpoint), emit the atomic [guard.escalated, worker.exited] pair!
    if (supervisorL0State?.status === "ok") {
      const violation = supervisorL0State.violation;
      const detector = `resource_${violation.resource}`;
      const cls = classifyExitReason({ l0Exceeded: violation.resource });
      return {
        kind: "complete",
        drafts: [
          makeGuardEscalatedDraft(cmd, detector, violation.observed, violation.threshold),
          makeWorkerExitedDraft(cmd, cls.reason, null, cls.detail, { signal: "SIGKILL" }),
        ],
      };
    }

    // R15-04 / R17-04 (A1 C4, A2 C3): Pre-reserved slot remained `state: "armed"` or `"breach_pending"`
    // (never transitioned to `"none"` or `"breached"`). Fail closed with `retry`!
    if (supervisorL0State?.status === "armed" || supervisorL0State?.status === "breach_pending") {
      const unresolvedState = supervisorL0State.status === "breach_pending" ? "breach_pending" : "armed";
      deps.runtime.markHostL0Unresolved?.(cmd.outbox_id, unresolvedState);
      ctx.logger.error(
        { outbox_id: cmd.outbox_id, task_id: cmd.task_id, l0_state: unresolvedState },
        "supervisor_l0_breach_still_armed",
      );
      return {
        kind: "retry",
        error:
          `supervisor_l0_breach_still_${unresolvedState}: l0-breach.json remained ${unresolvedState} (terminal L0 verdict unconfirmed)`,
      };
    }

    const detail = prior.events_for_outbox.some((e) => e.type === "worker.started")
      ? "dispatcher lost before completion"
      : "recovered after crash before start";

    return {
      kind: "complete",
      drafts: [makeWorkerExitedDraft(cmd, "crashed", null, detail)],
    };
  }

  async function cleanup(
    cmd: ClaimedCommand<StartWorkerPayload>,
    ctx: ExecContext,
  ): Promise<{ confirmed_gone: boolean }> {
    const confirmed = await confirmPriorGone(cmd, ctx, cmd.spawn_host);
    return { confirmed_gone: confirmed };
  }

  return {
    kind: "start_worker",
    hard_deadline_ms: hardDeadlineMs,
    execute,
    recover,
    cleanup,
  };
}
