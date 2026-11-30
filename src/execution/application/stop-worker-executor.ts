// stop_worker CommandExecutor (C6-TR-08, C6-STOP-01, design D-3, D-8, D-11; R4-C1, R3, R22, H-18 R40a & S8).
// Performs ZERO trust checks (never calls getGoalSnapshot or reads TRUSTED.lock / manifests).
import { EXECUTION_IDEM_KEYS } from "../domain/idempotency.js";
import { evaluateReleaseEvidence } from "../domain/release-evidence.js";
import { reviewHeadCustodyOutboxId, reviewHeadMetaDir } from "../domain/review-phase-custody.js";
import type {
  ClaimedCommand,
  CommandExecutor,
  Completion,
  EventDraft,
  ExecContext,
  PriorTrace,
  TaskContext,
} from "../ports/executor-context.js";
import type { ProcessControl } from "../ports/process-control.js";
import {
  createActiveHandleRegistry,
  type ActiveHandleRegistry,
  type ExecutionRuntimePort,
  type LauncherRecord,
  type PidRecord,
  type RecordReadResult,
} from "../ports/runtime.js";
import { stopAndConfirmGroupB, type StopGroupBResult } from "./stop-group-b.js";

export const STOP_WORKER_HARD_DEADLINE_MS = 15_000;

function hostMonotonicMs(): number {
  const hrBig = (process as unknown as { hrtime?: { bigint?: () => bigint } }).hrtime?.bigint;
  if (typeof hrBig === "function") {
    return Number(hrBig() / 1_000_000n);
  }
  return Math.floor(performance.now());
}

const REVIEW_CHECK_IDS = [
  "fresh_clone_tests",
  "scope",
  "tests_untouched",
  "no_new_deps",
  "no_ci_or_lockfile_change",
  "no_skip_only_or_deleted",
  "no_secrets_in_diff",
] as const;

export interface StopWorkerPayload {
  readonly reason?: "kill" | "timeout" | "stop" | "guard";
  readonly grace_ms?: number;
}

export interface StopWorkerExecutorDeps {
  readonly processControl: ProcessControl;
  readonly runtime: ExecutionRuntimePort;
  readonly activeHandles?: ActiveHandleRegistry;
  readonly hardDeadlineMs?: number;
}

function shouldCloseDeadStartWorker(taskCtx: TaskContext): boolean {
  if (taskCtx.role !== "worker") return false;
  if (taskCtx.has_worker_exited) return false;
  const startCmd = taskCtx.start_command;
  if (!startCmd) return false;
  if (startCmd.state !== "dead" || startCmd.error_code !== "claims_exhausted") return false;
  return taskCtx.has_worker_started || startCmd.spawn_intent_at !== null;
}

function shouldCloseDeadRunReview(taskCtx: TaskContext): boolean {
  if (taskCtx.role !== "reviewer") return false;
  if (taskCtx.has_review_result) return false;
  const startCmd = taskCtx.start_command;
  if (!startCmd) return false;
  if (startCmd.state !== "dead" || startCmd.error_code !== "claims_exhausted") return false;
  return Boolean(taskCtx.has_review_started) || startCmd.spawn_intent_at !== null;
}

function readPidStateForRole(
  runtime: ExecutionRuntimePort,
  role: TaskContext["role"],
  metaDir: string,
): RecordReadResult<PidRecord> {
  const isReview = role === "reviewer";
  if (isReview && runtime.readReviewPidState) {
    return runtime.readReviewPidState(metaDir);
  }
  if (!isReview && runtime.readWorkerPidState) {
    return runtime.readWorkerPidState(metaDir);
  }
  const rec =
    isReview && runtime.readReviewPid
      ? runtime.readReviewPid(metaDir)
      : runtime.readWorkerPid(metaDir);
  return rec ? { status: "ok", record: rec } : { status: "missing" };
}

function readTargetRecords(
  runtime: ExecutionRuntimePort,
  role: TaskContext["role"],
  taskId: string,
  outboxId: string,
): {
  readonly metaDir: string;
  readonly pidState: RecordReadResult<PidRecord>;
  readonly launcherState: RecordReadResult<LauncherRecord>;
  readonly hasLauncherOnly: boolean;
} {
  const isReview = role === "reviewer";
  const metaDir =
    isReview && runtime.metaDirForReview
      ? runtime.metaDirForReview(taskId, outboxId)
      : runtime.metaDirForTask(taskId, outboxId);
  let pidState: RecordReadResult<PidRecord>;
  try {
    pidState = readPidStateForRole(runtime, role, metaDir);
  } catch {
    pidState = { status: "corrupt" };
  }
  let launcherState: RecordReadResult<LauncherRecord>;
  try {
    launcherState = runtime.readLauncherRecordState
      ? runtime.readLauncherRecordState(metaDir)
      : { status: "missing" };
  } catch {
    launcherState = { status: "corrupt" };
  }
  let hasLauncherFile = false;
  try {
    hasLauncherFile = runtime.hasLauncherRecord(metaDir);
  } catch {
    hasLauncherFile = true;
  }
  const hasLauncherOnly =
    pidState.status === "missing" && (launcherState.status !== "missing" || hasLauncherFile);
  return { metaDir, pidState, launcherState, hasLauncherOnly };
}

export function createStopWorkerExecutor(
  deps: StopWorkerExecutorDeps,
): CommandExecutor<StopWorkerPayload> {
  const hardDeadlineMs = deps.hardDeadlineMs ?? STOP_WORKER_HARD_DEADLINE_MS;
  const activeHandles = deps.activeHandles ?? createActiveHandleRegistry();

  interface StopOutcome {
    readonly confirmedGone: boolean;
    readonly stage?: string;
    readonly reason?: string;
    readonly detail?: string;
    readonly stoppedLiveGroupA?: boolean;
  }

  async function stopTaskProcesses(
    cmd: ClaimedCommand<StopWorkerPayload>,
    taskCtx: TaskContext,
    ctx: ExecContext,
  ): Promise<StopOutcome> {
    const startedMono = hostMonotonicMs();
    const overallDeadlineMono = startedMono + hardDeadlineMs;
    const isKill = cmd.goal_kill_requested || cmd.payload.reason === "kill";
    const graceMs = isKill ? 2000 : (cmd.payload.grace_ms ?? 5000);
    let directKill =
      (taskCtx.role === "reviewer" && isKill) || cmd.payload.grace_ms === 0 || ctx.signal.aborted;

    // 1. Live launcher handle on this host -> delegate through supervisor with a BOUNDED wait budget (R3-2 / R4-2)
    let triedActiveHandle = false;
    const active = activeHandles.get(cmd.task_id);
    if (active) {
      triedActiveHandle = true;
      let stopSent = true;
      try {
        let res: boolean | void;
        if (directKill) {
          res = await active.handle.stop(0);
        } else if (isKill) {
          res = await active.handle.shortenGrace(2000);
        } else {
          res = await active.handle.stop(graceMs);
        }
        if (res === false) {
          stopSent = false;
        }
      } catch {
        stopSent = false;
      }

      const remainingOverall = Math.max(100, overallDeadlineMono - hostMonotonicMs());
      const activeWaitCapMs = !stopSent
        ? 80
        : directKill
          ? Math.min(350, Math.max(100, Math.floor(remainingOverall / 2)))
          : Math.min(
              graceMs + (isKill ? 600 : 1500),
              Math.max(200, remainingOverall - 600),
            );

      let abortShortenTimer: ReturnType<typeof setTimeout> | null = null;
      let mainWaitTimer: ReturnType<typeof setTimeout> | null = null;
      let onAbort: (() => void) | null = null;

      type WaitOutcome = { readonly kind: "exited"; readonly info: Awaited<ReturnType<typeof active.handle.wait>> } | { readonly kind: "timeout" };

      const waitOutcome = await new Promise<WaitOutcome>((resolve) => {
        let settled = false;
        const finish = (outcome: WaitOutcome): void => {
          if (settled) return;
          settled = true;
          if (mainWaitTimer) clearTimeout(mainWaitTimer);
          if (abortShortenTimer) clearTimeout(abortShortenTimer);
          if (onAbort) ctx.signal.removeEventListener("abort", onAbort);
          resolve(outcome);
        };

        mainWaitTimer = setTimeout(() => finish({ kind: "timeout" }), Math.max(50, activeWaitCapMs));

        onAbort = (): void => {
          directKill = true;
          void active.handle.stop(0).catch(() => {});
          if (!abortShortenTimer) {
            abortShortenTimer = setTimeout(() => finish({ kind: "timeout" }), 250);
          }
        };
        ctx.signal.addEventListener("abort", onAbort);

        active.handle.wait().then(
          (info) => finish({ kind: "exited", info }),
          () => finish({ kind: "timeout" }),
        );
      });

      if (
        waitOutcome.kind === "exited" &&
        waitOutcome.info.groupEmptyConfirmed === true &&
        !waitOutcome.info.launcherExitedAbnormally
      ) {
        return { confirmedGone: true, reason: "confirmed_empty" };
      }
      // Launcher hung, crashed, pipe broke, or failed to confirm group B empty -> fall through to independent A/B verification!
    }

    // 2. Otherwise inspect persisted start_command trace (zero trust checks!)
    const startCmd = taskCtx.start_command;
    if (!startCmd) {
      return { confirmedGone: true, reason: "confirmed_empty" };
    }
    if (startCmd.spawn_host && startCmd.spawn_host !== ctx.host_id) {
      return {
        confirmedGone: false,
        stage: "group_a",
        reason: "unconfirmed_ownership",
        detail: `spawn_host mismatch: expected ${ctx.host_id}, got ${startCmd.spawn_host}`,
      };
    }

    const { metaDir, pidState, launcherState, hasLauncherOnly } = readTargetRecords(
      deps.runtime,
      taskCtx.role,
      cmd.task_id,
      startCmd.outbox_id,
    );

    await ctx.pause("stop.after_read_records");

    const nowAfterRead = hostMonotonicMs();
    const elapsedSoFar = nowAfterRead - startedMono;
    // R16-01 (A1 C1, A2 C5): On standalone takeover (no prior active handle wait), ALWAYS pass the FULL
    // nominal grace_ms to stopAndConfirmGroupB so Group A stop + pre-scan latency NEVER starve SIGTERM grace!
    const effectiveGraceMs =
      directKill || ctx.signal.aborted
        ? 0
        : triedActiveHandle
          ? Math.max(0, graceMs - elapsedSoFar)
          : Math.max(0, graceMs);
    const effectiveDirectSigkill =
      directKill || ctx.signal.aborted || effectiveGraceMs <= 0 || (taskCtx.role === "reviewer" && isKill);
    // R16-01: Allocate non-starving headroom for Group A stop + pre-scan + FULL nominal grace + post-SIGKILL
    // escaped descendant reap + custody drain confirmation (always capped by hardDeadlineMs).
    const recordDeadlineMono = Math.min(
      overallDeadlineMono,
      nowAfterRead + (effectiveDirectSigkill ? 3000 : effectiveGraceMs + 3200),
    );

    // R17-02 / R17-03 (A1 C2, A1 C3, A2 C1, A2 C2): NEVER return early on corrupt host record!
    // Evaluate unified release evidence across host state, pid/launcher records, release_authorized,
    // lifecycle log, and started event, then ALWAYS proceed to verify & terminate independently verifiable
    // Group A and Group B targets while preserving host corruption into the final unconfirmed outcome!
    const hostRunState = deps.runtime.readHostRunState?.(startCmd.outbox_id);
    const hostRecord = hostRunState?.status === "ok" ? hostRunState.record : null;
    const lifecycleReleased =
      deps.runtime.hasLifecycleNotifiedOrStart?.(cmd.goal_id, startCmd.outbox_id) === true;
    const releaseAuthState = deps.runtime.readReleaseAuthState?.(metaDir);
    const hasStartedEvent = taskCtx.has_worker_started === true || taskCtx.has_review_started === true;

    let latestPidState = pidState;
    const currentReleaseEvidence = () =>
      evaluateReleaseEvidence({
        ...(hostRunState !== undefined ? { hostRunState } : {}),
        pidState: latestPidState,
        launcherState,
        ...(releaseAuthState !== undefined ? { releaseAuthState } : {}),
        lifecycleReleased,
        hasStartedEvent,
        ...(deps.runtime.hasMetaDir ? { metaDirExists: deps.runtime.hasMetaDir(metaDir) } : {}),
      });
    const initialReleaseEvidence = currentReleaseEvidence();
    const isCustodyRequired = (): boolean => currentReleaseEvidence().custodyRequired;
    const expectedRootPid = (): number | undefined =>
      (latestPidState.status === "ok" ? latestPidState.record.leader_pid : undefined) ??
      hostRecord?.leader_pid;
    // R17-01 (A1 C1): Same-UID `.host-run-state` JSON on disk NEVER authorizes cross-process disk custody keys!
    const hostWriteConfinement: "seatbelt" | "none" = "none";

    let stoppedLiveGroupA = false;
    const baseStopPromise = stopAndConfirmGroupB({
      processControl: deps.processControl,
      outboxId: startCmd.outbox_id,
      pidRecord: pidState.status === "ok" ? pidState.record : null,
      pidRecordCorrupt: pidState.status === "corrupt",
      launcherRecord: launcherState.status === "ok" ? launcherState.record : null,
      launcherRecordCorrupt: launcherState.status === "corrupt",
      hostRecordCorrupt: initialReleaseEvidence.hostStateCorrupt || initialReleaseEvidence.releaseAuthCorrupt,
      ...(initialReleaseEvidence.detail !== undefined
        ? { hostRecordCorruptDetail: initialReleaseEvidence.detail }
        : {}),
      onGroupASignaled: () => {
        stoppedLiveGroupA = true;
      },
      rereadPidRecord: () => {
        latestPidState = readPidStateForRole(deps.runtime, taskCtx.role, metaDir);
        return latestPidState;
      },
      ...(deps.runtime.readTrackedDescendants
        ? {
            readTrackedDescendants: () => {
              const req = isCustodyRequired();
              const rootPid = expectedRootPid();
              return deps.runtime.readTrackedDescendants!(metaDir, {
                outboxId: startCmd.outbox_id,
                ...(rootPid !== undefined ? { expectedRootPid: rootPid } : {}),
                writeConfinement: hostWriteConfinement,
                requireLedger: req,
                requireDrained: req,
              });
            },
          }
        : {}),
      writeConfinement: hostWriteConfinement,
      hasLauncherOnly,
      graceMs: effectiveGraceMs,
      directSigkill: effectiveDirectSigkill,
      postKillDrainBudgetMs: effectiveDirectSigkill ? 900 : 1400,
      deadlineMonoMs: Math.max(hostMonotonicMs() + 200, recordDeadlineMono),
      singleScanTimeoutMs: isKill || effectiveDirectSigkill ? 650 : 1000,
      onSignalSent: (signal, pgid, meta) =>
        deps.runtime.recordSignalLifecycle?.({
          role: taskCtx.role === "reviewer" ? "review" : "worker",
          goalId: cmd.goal_id,
          taskId: cmd.task_id,
          outboxId: startCmd.outbox_id,
          pgid,
          signal,
          phase: "base",
          ...(meta ? { monotonicMs: meta.monotonicMs, wallTs: meta.wallTs } : {}),
        }),
      persistSignalAuditDebt: (entries) => {
        for (const e of entries) {
          deps.runtime.recordSignalLifecycleDebt?.({
            role: taskCtx.role === "reviewer" ? "review" : "worker",
            goalId: cmd.goal_id,
            taskId: cmd.task_id,
            outboxId: startCmd.outbox_id,
            pgid: e.pgid,
            signal: e.signal,
            phase: "base",
            monotonicMs: e.meta.monotonicMs,
            wallTs: e.meta.wallTs,
          });
        }
      },
    });
  // R20-04 (A1 #3 / A2 #4 / C6-TR-08a[h/i]): verify & stop the head phase INDEPENDENTLY even when the
  // base ledger is corrupt or the base scan timed out — a verifiable head process must still receive
  // its stop signal. The final cleared conclusion remains the conjunction of both phases.
  // R23-01 (A1 #1): run the base and head reclaim phases CONCURRENTLY (each preserving its own strict
  // A->B signal order) so a base scan/reclaim that exhausts the shared deadline can never starve the
  // head identity scan + signal. Both phases share the same overall monotonic deadline; the overall
  // stop only confirms gone when BOTH phases confirm disappearance.
  let headStopPromise: Promise<StopGroupBResult> | null = null;
  if (taskCtx.role === "reviewer") {
    const headMetaDir = reviewHeadMetaDir(metaDir);
    const headOutboxId = reviewHeadCustodyOutboxId(startCmd.outbox_id);
    const headLifecycleReleased =
      deps.runtime.hasLifecycleNotifiedOrStart?.(cmd.goal_id, startCmd.outbox_id, "head") === true;
    const headReleaseAuthForObligation = deps.runtime.readReleaseAuthState?.(headMetaDir);
    const headPhasePresent =
      deps.runtime.reviewHeadCustodyObligationPresent?.(metaDir, startCmd.outbox_id, {
        headLifecycleNotified: headLifecycleReleased,
        headLifecycleStart: headLifecycleReleased,
        headReleaseAuthorized: headReleaseAuthForObligation?.status === "present",
      }) === true;
    if (headPhasePresent) {
      let headPidState: RecordReadResult<PidRecord>;
      try {
        headPidState = readPidStateForRole(deps.runtime, taskCtx.role, headMetaDir);
      } catch {
        headPidState = { status: "corrupt" };
      }
      let headLauncherState: RecordReadResult<LauncherRecord>;
      try {
        headLauncherState = deps.runtime.readLauncherRecordState
          ? deps.runtime.readLauncherRecordState(headMetaDir)
          : { status: "missing" };
      } catch {
        headLauncherState = { status: "corrupt" };
      }
      const headHostRunState = deps.runtime.readHostRunState?.(headOutboxId);
      const headHostRecord = headHostRunState?.status === "ok" ? headHostRunState.record : null;
      const headReleaseAuthState = deps.runtime.readReleaseAuthState?.(headMetaDir);
      let headLatestPidState = headPidState;
      const headReleaseEvidence = () =>
        evaluateReleaseEvidence({
          ...(headHostRunState !== undefined ? { hostRunState: headHostRunState } : {}),
          pidState: headLatestPidState,
          launcherState: headLauncherState,
          ...(headReleaseAuthState !== undefined ? { releaseAuthState: headReleaseAuthState } : {}),
          lifecycleReleased: headLifecycleReleased,
          hasStartedEvent: false,
          ...(deps.runtime.hasMetaDir ? { metaDirExists: deps.runtime.hasMetaDir(headMetaDir) } : {}),
        });
      const headInitialRelease = headReleaseEvidence();
      headStopPromise = stopAndConfirmGroupB({
        processControl: deps.processControl,
        outboxId: headOutboxId,
        pidRecord: headPidState.status === "ok" ? headPidState.record : null,
        pidRecordCorrupt: headPidState.status === "corrupt",
        launcherRecord: headLauncherState.status === "ok" ? headLauncherState.record : null,
        launcherRecordCorrupt: headLauncherState.status === "corrupt",
        hostRecordCorrupt: headInitialRelease.hostStateCorrupt || headInitialRelease.releaseAuthCorrupt,
        ...(headInitialRelease.detail !== undefined
          ? { hostRecordCorruptDetail: headInitialRelease.detail }
          : {}),
        hasLauncherOnly: headPidState.status === "missing" && headLauncherState.status === "ok",
        rereadPidRecord: () => {
          headLatestPidState = readPidStateForRole(deps.runtime, taskCtx.role, headMetaDir);
          return headLatestPidState;
        },
        ...(deps.runtime.readTrackedDescendants
          ? {
              readTrackedDescendants: () => {
                const req = headReleaseEvidence().custodyRequired;
                const rootPid =
                  (headLatestPidState.status === "ok" ? headLatestPidState.record.leader_pid : undefined) ??
                  headHostRecord?.leader_pid;
                return deps.runtime.readTrackedDescendants!(headMetaDir, {
                  outboxId: headOutboxId,
                  ...(rootPid !== undefined ? { expectedRootPid: rootPid } : {}),
                  writeConfinement: hostWriteConfinement,
                  requireLedger: req,
                  requireDrained: req,
                });
              },
            }
          : {}),
        writeConfinement: hostWriteConfinement,
        graceMs: effectiveGraceMs,
        directSigkill: effectiveDirectSigkill,
        postKillDrainBudgetMs: effectiveDirectSigkill ? 900 : 1400,
        // R21-04 (A2 #4): head stop shares the same hard monotonic deadline as base (no +450ms floor).
        deadlineMonoMs: recordDeadlineMono,
        singleScanTimeoutMs: isKill || effectiveDirectSigkill ? 650 : 1000,
        onSignalSent: (signal, pgid, meta) =>
          deps.runtime.recordSignalLifecycle?.({
            role: "review",
            goalId: cmd.goal_id,
            taskId: cmd.task_id,
            outboxId: startCmd.outbox_id,
            pgid,
            signal,
            phase: "head",
            ...(meta ? { monotonicMs: meta.monotonicMs, wallTs: meta.wallTs } : {}),
          }),
        persistSignalAuditDebt: (entries) => {
          for (const e of entries) {
            deps.runtime.recordSignalLifecycleDebt?.({
              role: "review",
              goalId: cmd.goal_id,
              taskId: cmd.task_id,
              outboxId: startCmd.outbox_id,
              pgid: e.pgid,
              signal: e.signal,
              phase: "head",
              monotonicMs: e.meta.monotonicMs,
              wallTs: e.meta.wallTs,
            });
          }
        },
      });
    }
  }
    let stopped = await baseStopPromise;
    if (headStopPromise) {
      const headStopped = await headStopPromise;
      if (!headStopped.confirmedGone) {
        stopped = { ...stopped, confirmedGone: false };
      }
    }
    return {
      confirmedGone: stopped.confirmedGone,
      ...(stopped.stage ? { stage: stopped.stage } : {}),
      reason: stopped.reason,
      ...(stopped.detail ? { detail: stopped.detail } : {}),
      ...(stoppedLiveGroupA ? { stoppedLiveGroupA: true } : {}),
    };
  }

  async function execute(
    cmd: ClaimedCommand<StopWorkerPayload>,
    ctx: ExecContext,
  ): Promise<Completion> {
    const taskCtx = await ctx.getTaskContext(cmd.task_id);
    if (!taskCtx) {
      return { kind: "complete", drafts: [] };
    }
    // R5-08 (A1 #9 / C6-TR-08a[a] / C3 W-3): short-circuit immediately when target already exited/completed
    if (taskCtx.has_worker_exited || (taskCtx.role === "reviewer" && taskCtx.has_review_result)) {
      return { kind: "complete", drafts: [] };
    }

    const stopOutcome = await stopTaskProcesses(cmd, taskCtx, ctx);

    if (!stopOutcome.confirmedGone) {
      const stagePart = stopOutcome.stage ? ` stage=${stopOutcome.stage}` : "";
      const reasonPart = stopOutcome.reason ? ` reason=${stopOutcome.reason}` : "";
      const detailPart = stopOutcome.detail ? `: ${stopOutcome.detail}` : "";
      return {
        kind: "dead",
        error_code: "worker_unconfirmed",
        error: `could not confirm target process group is empty (${stagePart.trim()}${reasonPart}${detailPart})`,
      };
    }

    // R28-05: once processes are confirmed gone, durable launcher exit evidence clears
    // exit_audit_pending so a crashed original host does not stick reclaim forever.
    if (taskCtx.start_command?.outbox_id) {
      deps.runtime.reconcileExitAuditPending?.(cmd.goal_id, taskCtx.start_command.outbox_id);
    }

    // R3 / R22 / R16-06 (A1 C2, C2-PORT-05, R41): dead(claims_exhausted) start_worker recovery completion
    // (C6-TR-08a [d, e, g]). Frozen C2-PORT-05 forbids `stop_worker` from emitting `guard.escalated`
    // (`correlation_must_be_target`). Therefore, before synthesizing plain `worker.exited{crashed}`,
    // inspect the original outbox's L0 breach & pending output evidence and fail closed (`dead{worker_unconfirmed}`,
    // 0 `worker.exited` written, preserving `armed`/`breached` evidence) whenever prior/unresolved L0 breach exists!
    if (shouldCloseDeadStartWorker(taskCtx) && taskCtx.start_command) {
      const origOutboxId = taskCtx.start_command.outbox_id;
      const origMetaDir = deps.runtime.metaDirForTask(cmd.task_id, origOutboxId);
      const l0State = deps.runtime.readSupervisorL0BreachState?.(origMetaDir, origOutboxId);
      const pendingState = deps.runtime.readPendingOutputState?.(origMetaDir);
      const hostState = deps.runtime.readHostRunState?.(origOutboxId);

      const postStopPid = readPidStateForRole(deps.runtime, taskCtx.role, origMetaDir);
      const l0BreachReservedMissing =
        postStopPid.status === "ok" &&
        postStopPid.record.l0_breach_reserved === true &&
        l0State?.status === "missing";

      const hostL0Blocked =
        hostState?.status === "corrupt" ||
        (hostState?.status === "ok" &&
          (hostState.record.l0_breach_unresolved === true ||
            hostState.record.l0_state === "breached" ||
            hostState.record.l0_state === "breach_pending"));
      const pendingL0Blocked =
        pendingState?.status === "corrupt" ||
        pendingState?.status === "unreadable" ||
        (pendingState?.status === "ok" && pendingState.record.l0Violation !== undefined);
      // R17-04 (A1 C4, A2 C3): NEVER let `stoppedLiveGroupA` convert an `armed` or `breach_pending`
      // L0 state into ordinary `worker.exited{crashed}`! Keep `armed` and `breach_pending` strictly
      // unconfirmed (retaining evidence & capacity) until explicit clean disarm (`state: "none"`)!
      const supervisorL0Blocked =
        l0State?.status === "ok" ||
        l0State?.status === "corrupt" ||
        l0State?.status === "armed" ||
        l0State?.status === "breach_pending" ||
        l0BreachReservedMissing;

      const lifecycleAuditMissing = deps.runtime.readLifecycleAuditMissing?.(origOutboxId) === true;
      if (supervisorL0Blocked || pendingL0Blocked || hostL0Blocked || lifecycleAuditMissing) {
        const l0Reason =
          l0State?.status === "ok"
            ? `persisted_l0_breach(${l0State.violation.resource})`
            : l0State?.status === "corrupt"
              ? `corrupt_l0_state(${l0State.detail})`
              : l0State?.status === "breach_pending"
                ? `unresolved_breach_pending(${l0State.resource ?? "unknown"})`
                : l0State?.status === "armed"
                  ? "unresolved_armed_l0_state"
                  : l0BreachReservedMissing
                    ? "missing_reserved_l0_breach_slot"
                    : pendingState?.status === "ok" && pendingState.record.l0Violation
                      ? `pending_output_l0_breach(${pendingState.record.l0Violation.resource})`
                      : pendingState?.status === "corrupt" || pendingState?.status === "unreadable"
                        ? `pending_output_${pendingState.status}`
                        : lifecycleAuditMissing
                          ? "lifecycle_exit_audit_incomplete"
                          : "host_l0_breach_unresolved";
        return {
          kind: "dead",
          error_code: "worker_unconfirmed",
          error: `refusing to drop L0 breach evidence on exhausted start_worker (${l0Reason}; C2-PORT-05 forbids guard.escalated on stop_worker)`,
        };
      }

      const draft: EventDraft = {
        type: "worker.exited",
        v: 1,
        actor: "host",
        task_id: cmd.task_id,
        causation_id: cmd.enqueued_event_id,
        idem_key: EXECUTION_IDEM_KEYS.workerExited(origOutboxId),
        payload: {
          task_id: cmd.task_id,
          outbox_id: origOutboxId,
          exit_code: null,
          signal: null,
          reason: "crashed",
          duration_ms: 0,
          detail: "closed by stop_worker after claims exhausted",
        },
      };
      return { kind: "complete", drafts: [draft] };
    }

    // H-18 R40a: dead(claims_exhausted) run_review recovery completion (C6-TR-08a [h, i])
    if (shouldCloseDeadRunReview(taskCtx) && taskCtx.start_command) {
      const origOutboxId = taskCtx.start_command.outbox_id;
      const rev = taskCtx.review_context;
      if (!rev) {
        return {
          kind: "dead",
          error_code: "executor_failed",
          error: "missing review_context for exhausted run_review completion",
        };
      }
      const checks = REVIEW_CHECK_IDS.map((id) => ({
        id,
        ok: false,
        detail: id === "fresh_clone_tests" ? "interrupted; not rerun" : "not run (interrupted)",
      }));
      const draft: EventDraft = {
        type: "review.rejected",
        v: 1,
        actor: "reviewer",
        task_id: cmd.task_id,
        causation_id: cmd.enqueued_event_id,
        idem_key: `${origOutboxId}:review.result`,
        payload: {
          task_id: cmd.task_id,
          outbox_id: origOutboxId,
          target_task_ids: [...rev.target_task_ids],
          mode: rev.mode,
          plan_version: rev.plan_version,
          head: rev.head,
          checks,
          failed: [...REVIEW_CHECK_IDS],
          outcome: "checks_failed",
        },
      };
      return { kind: "complete", drafts: [draft] };
    }

    // Normal stop: no event emitted by stop_worker (start_worker emits worker.exited)
    return { kind: "complete", drafts: [] };
  }

  async function recover(
    cmd: ClaimedCommand<StopWorkerPayload>,
    _prior: PriorTrace,
    ctx: ExecContext,
  ): Promise<Completion> {
    // stop_worker is idempotent
    return execute(cmd, ctx);
  }

  async function cleanup(
    cmd: ClaimedCommand<StopWorkerPayload>,
    ctx: ExecContext,
  ): Promise<{ confirmed_gone: boolean }> {
    const taskCtx = await ctx.getTaskContext(cmd.task_id);
    if (!taskCtx || taskCtx.has_worker_exited || (taskCtx.role === "reviewer" && taskCtx.has_review_result)) {
      return { confirmed_gone: true };
    }
    const gone = await stopTaskProcesses(cmd, taskCtx, ctx);
    return { confirmed_gone: gone.confirmedGone };
  }

  return {
    kind: "stop_worker",
    hard_deadline_ms: hardDeadlineMs,
    execute,
    recover,
    cleanup,
  };
}
