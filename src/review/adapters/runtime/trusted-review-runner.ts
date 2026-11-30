// Trusted review Stage-2 runner, filesystem ReviewMetaPort, and review trust verifier (R8-04, D-5, D-6, C6-SBX-02, C6-REV-05/07/08).
// Delegates ALL trusted command executions exclusively to execution's runTrustedCommand (C1-ARCH-01 public-entry-only).
import fs from "node:fs";
import path from "node:path";
import {
  checkGoalHasNoActiveProcesses,
  computeDirectoryTreeHashSync,
  createFsExecutionRuntime,
  createProcessControl,
  createTrustedCommandRunner,
  evaluateReleaseEvidence,
  hostMonotonicMs,
  isReviewHeadCustodyOutboxId,
  listHostRunRecordsForGoal,
  reviewHeadCustodyOutboxId,
  reviewHeadMetaDir,
  REVIEW_HEAD_PHASE_DIRNAME,
  readBoundedRegularFileWithin,
  safeUnlinkFileWithin,
  readLifecycleStateFromDir,
  resolveTrustedFixtureBundle,
  reviewHeadCustodyObligationPresent,
  reviewHeadPhaseArtifactsPresent,
  stopAndConfirmGroupB,
  type FixtureTrustConfig,
  type GoalSnapshot,
  type ProcessControl,
  type TrustedLockEntry,
  type WriteConfinement,
} from "../../../execution/index.js";
import { verifyWorkCopy } from "../../../shared-kernel/index.js";
import type {
  AuthoritativeTaskStartsRead,
  PendingTerminalRejectionRead,
  ReviewMetaPort,
  TrustedReviewBinding,
  TrustedReviewCommandRunner,
  TrustedReviewStageOutcome,
} from "../../ports/review-runtime.js";

export interface TrustedReviewRunnerConfig {
  readonly dataDir: string;
  readonly repoRoot?: string;
  readonly fixturesRoot?: string;
  readonly trustedLockPath?: string;
  readonly useSeatbelt?: boolean;
  readonly requireSeatbelt?: boolean;
  readonly probeSeatbeltFn?: () => WriteConfinement;
  readonly logger?: {
    warn(event: string, fields?: Record<string, unknown>): void;
  };
  readonly pythonBinary?: string;
  readonly knownSecrets?: readonly string[];
  readonly processControl?: ProcessControl;
  readonly checkGoalNoActiveProcesses?: (goalId: string, outboxId: string) => Promise<boolean>;
  /**
   * R24-01 / R25-01: forwarded into trusted-command clearance. `{ status: "ok", starts }` is a
   * confirmed read (including an empty list). A throw or `{ status: "unreadable" }` retries
   * before snapshot. When `requireAuthoritativeTaskStarts` is set, omitting the callback also retries.
   */
  readonly authoritativeTaskStarts?: (
    goalId: string,
  ) => AuthoritativeTaskStartsRead | Promise<AuthoritativeTaskStartsRead>;
  readonly requireAuthoritativeTaskStarts?: boolean;
  readonly onSnapshotReady?: (role: "base" | "head", snapshotDir: string) => Promise<void> | void;
  readonly maxCapturedStreamBytes?: number;
}

export function createTrustedReviewCommandRunner(
  cfg: TrustedReviewRunnerConfig,
): TrustedReviewCommandRunner {
  const pc =
    cfg.processControl ??
    createProcessControl(cfg.pythonBinary !== undefined ? { pythonBinary: cfg.pythonBinary } : undefined);

  return {
    verifyCopy(binding: TrustedReviewBinding, role: "base" | "head", srcDir: string) {
      const alt: "base" | "head" = role === "head" ? "base" : "head";
      const ok =
        verifyWorkCopy(
          binding.lockEntry as Parameters<typeof verifyWorkCopy>[0],
          binding.scenario,
          srcDir,
          role,
        ).ok ||
        verifyWorkCopy(
          binding.lockEntry as Parameters<typeof verifyWorkCopy>[0],
          binding.scenario,
          srcDir,
          alt,
        ).ok;
      if (!ok) {
        return { ok: false, reason: "tree_mismatch" };
      }
      const treeHash = computeDirectoryTreeHashSync(srcDir);
      if (!/^[0-9a-f]{40}$/.test(treeHash)) {
        return { ok: false, reason: "tree_mismatch" };
      }
      return { ok: true, treeHash };
    },

    async runTrustedStage(req): Promise<TrustedReviewStageOutcome> {
      const stageRunner = createTrustedCommandRunner({
        dataDir: cfg.dataDir,
        ...(cfg.repoRoot !== undefined ? { repoRoot: cfg.repoRoot } : {}),
        ...(cfg.fixturesRoot !== undefined ? { fixturesRoot: cfg.fixturesRoot } : {}),
        ...(cfg.trustedLockPath !== undefined ? { trustedLockPath: cfg.trustedLockPath } : {}),
        ...(cfg.knownSecrets !== undefined ? { knownSecrets: cfg.knownSecrets } : {}),
        ...(cfg.useSeatbelt !== undefined ? { useSeatbelt: cfg.useSeatbelt } : {}),
        ...(cfg.requireSeatbelt !== undefined ? { requireSeatbelt: cfg.requireSeatbelt } : {}),
        ...(cfg.probeSeatbeltFn !== undefined ? { probeSeatbeltFn: cfg.probeSeatbeltFn } : {}),
        ...(cfg.logger !== undefined ? { logger: cfg.logger } : {}),
        ...(cfg.pythonBinary !== undefined ? { pythonBinary: cfg.pythonBinary } : {}),
        processControl: pc,
        ...(cfg.authoritativeTaskStarts
          ? { authoritativeTaskStarts: cfg.authoritativeTaskStarts }
          : {}),
        // R26-03: every public Goal review runner requires a confirmed authoritative read.
        requireAuthoritativeTaskStarts: true,
        ...(cfg.checkGoalNoActiveProcesses
          ? {
              checkGoalNoActiveProcesses: () =>
                cfg.checkGoalNoActiveProcesses!(req.goalId, req.outboxId),
            }
          : {}),
        ...(cfg.onSnapshotReady
          ? {
              onSnapshotReady: (snapshotDir) => cfg.onSnapshotReady!(req.role, snapshotDir),
            }
          : {}),
        ...(cfg.maxCapturedStreamBytes !== undefined
          ? { maxCapturedStreamBytes: cfg.maxCapturedStreamBytes }
          : {}),
      });
      const res = await stageRunner.runTrustedCommand({
        lockEntry: req.binding.lockEntry as TrustedLockEntry,
        manifestBytes: req.binding.manifestBytes,
        scenario: req.binding.scenario,
        command_id: req.binding.commandId,
        argv_sha256: req.binding.argvSha256,
        role: req.role,
        srcDir: req.srcDir,
        sandbox: "worktree",
        goalId: req.goalId,
        taskId: req.taskId,
        outboxId: req.outboxId,
        ...(req.custodyOutboxId ? { custodyOutboxId: req.custodyOutboxId } : {}),
        ...(req.custodyMetaDir ? { custodyMetaDir: req.custodyMetaDir } : {}),
        ...(req.goalTaskIds ? { goalTaskIds: req.goalTaskIds } : {}),
        ...(req.goalOutboxIds ? { goalOutboxIds: req.goalOutboxIds } : {}),
        ...(req.goalStartedOutboxIds ? { goalStartedOutboxIds: req.goalStartedOutboxIds } : {}),
        ...(req.includeSelfOutboxInActiveCheck !== undefined
          ? { includeSelfOutboxInActiveCheck: req.includeSelfOutboxInActiveCheck }
          : {}),
        metaDir: req.metaDir,
        lifecycleRole: "review",
        timeoutMs: req.timeoutMs,
        env: req.env,
        ...(req.signal ? { signal: req.signal } : {}),
        ...(req.beforeRelease ? { beforeRelease: req.beforeRelease } : {}),
        ...(req.afterStarted ? { afterStarted: req.afterStarted } : {}),
      });

      if (res.ok) {
        return {
          kind: "ok",
          outcome: {
            exitCode: res.exit_code,
            signal: res.signal,
            stdout: res.stdout,
            stderr: res.stderr,
            ...(res.timedOut !== undefined ? { timedOut: res.timedOut } : {}),
            ...(res.output_truncated ? { outputTruncated: true } : {}),
            groupEmpty: res.groupEmpty,
            treeHash: res.tree_hash,
            ...(res.snapshot_dir !== undefined ? { snapshotDir: res.snapshot_dir } : {}),
          },
        };
      }
      if (res.code === "retry") {
        return { kind: "retry", reason: res.reason };
      }
      if (res.code === "aborted") {
        return { kind: "aborted" };
      }
      if (res.reason === "snapshot_mismatch") {
        return { kind: "snapshot_mismatch", phase: res.phase ?? "pre_exec" };
      }
      return { kind: "admission_failed", reason: res.reason };
    },
  };
}

export interface FsReviewMetaConfig {
  readonly dataDir: string;
  readonly pythonBinary?: string;
  readonly processControl?: ProcessControl;
  readonly logger?: {
    warn(event: string, fields?: Record<string, unknown>): void;
  };
  readonly hasActiveGoalProcess?: (goalId: string, excludeOutboxId: string) => Promise<boolean>;
  /**
   * R23-06 / R24-01 / R25-01: authoritative Goal/task start records. `{ status: "ok", starts: [] }`
   * is a confirmed-empty read. When `requireAuthoritativeTaskStarts` is set, an omitted callback
   * is unreadable and must not fall back to local host records.
   */
  readonly authoritativeTaskStarts?: (
    goalId: string,
  ) => AuthoritativeTaskStartsRead | Promise<AuthoritativeTaskStartsRead>;
  readonly requireAuthoritativeTaskStarts?: boolean;
}

type StopReviewGroupBPhaseParams = {
  readonly metaDir: string;
  readonly outboxId: string;
  readonly isKill: boolean;
  readonly goalId?: string;
  readonly taskId?: string;
  readonly hasStartedEvent?: boolean;
  readonly deadlineMs?: number;
  readonly deadlineMonoMs?: number;
  readonly allowGracefulLauncherDrainMs?: number;
  readonly lifecycleOutboxId?: string;
  readonly phases?: "base" | "both";
  // R20-04 (A2 #4 / C6-REV-08c): explicit phase for phase-isolated lifecycle custody verification.
  readonly phase?: "base" | "head";
};

async function stopReviewGroupBOnePhase(
  runtime: ReturnType<typeof createFsExecutionRuntime>,
  pc: ProcessControl,
  params: StopReviewGroupBPhaseParams,
): Promise<{ readonly confirmedGone: boolean }> {
  const pidState = runtime.readReviewPidState
    ? runtime.readReviewPidState(params.metaDir)
    : (() => {
        const rec = runtime.readReviewPid?.(params.metaDir) ?? null;
        return rec ? ({ status: "ok" as const, record: rec }) : ({ status: "missing" as const });
      })();
  const launcherState = runtime.readLauncherRecordState
    ? runtime.readLauncherRecordState(params.metaDir)
    : ({ status: "missing" as const });

  const fallbackGoalId =
    (pidState.status === "ok" ? (pidState.record as { goal_id?: string }).goal_id : undefined) ??
    (launcherState.status === "ok" ? (launcherState.record as { goal_id?: string }).goal_id : undefined);
  const effectiveGoalId = params.goalId ?? fallbackGoalId;
  const inferredTaskId = path.basename(path.dirname(path.dirname(params.metaDir)));
  const effectiveTaskId = params.taskId ?? (inferredTaskId && inferredTaskId !== "." ? inferredTaskId : undefined);

  const hostRunState = runtime.readHostRunState?.(params.outboxId);
  const hostRecord = hostRunState?.status === "ok" ? hostRunState.record : null;
  const resolvedGoalId = effectiveGoalId ?? hostRecord?.goal_id;
  const lifecycleOutboxId = params.lifecycleOutboxId ?? params.outboxId;
  const lifecycleReleased =
    resolvedGoalId !== undefined &&
    // R20-04 (A2 #4): verify release evidence strictly within this phase so base `notified` can never
    // authorize head custody (head ready-but-unreleased must not demand a non-existent head ledger).
    runtime.hasLifecycleNotifiedOrStart?.(resolvedGoalId, lifecycleOutboxId, params.phase) === true;
  const releaseAuthState = runtime.readReleaseAuthState?.(params.metaDir);

  let latestPidState = pidState;
  const currentReleaseEvidence = () =>
    evaluateReleaseEvidence({
      ...(hostRunState !== undefined ? { hostRunState } : {}),
      pidState: latestPidState,
      launcherState,
      ...(releaseAuthState !== undefined ? { releaseAuthState } : {}),
      lifecycleReleased,
      hasStartedEvent: params.hasStartedEvent === true,
      ...(runtime.hasMetaDir ? { metaDirExists: runtime.hasMetaDir(params.metaDir) } : {}),
    });
  const initialReleaseEvidence = currentReleaseEvidence();
  const requireCustodyLedger = () => currentReleaseEvidence().custodyRequired;
  const expectedRootPid = () =>
    (latestPidState.status === "ok" ? latestPidState.record.leader_pid : undefined) ?? hostRecord?.leader_pid;
  const hostWriteConfinement: "seatbelt" | "none" = "none";

  const stopRes = await stopAndConfirmGroupB({
    processControl: pc,
    outboxId: params.outboxId,
    pidRecord: pidState.status === "ok" ? pidState.record : null,
    pidRecordCorrupt: pidState.status === "corrupt",
    launcherRecord: launcherState.status === "ok" ? launcherState.record : null,
    launcherRecordCorrupt: launcherState.status === "corrupt",
    hostRecordCorrupt: initialReleaseEvidence.hostStateCorrupt || initialReleaseEvidence.releaseAuthCorrupt,
    ...(initialReleaseEvidence.detail !== undefined
      ? { hostRecordCorruptDetail: initialReleaseEvidence.detail }
      : {}),
    hasLauncherOnly: pidState.status === "missing" && launcherState.status === "ok",
    ...(runtime.readReviewPidState
      ? {
          rereadPidRecord: () => {
            latestPidState = runtime.readReviewPidState!(params.metaDir);
            return latestPidState;
          },
        }
      : {}),
    ...(runtime.readTrackedDescendants
      ? {
          readTrackedDescendants: () => {
            const req = requireCustodyLedger();
            const rootPid = expectedRootPid();
            return runtime.readTrackedDescendants!(params.metaDir, {
              outboxId: params.outboxId,
              ...(rootPid !== undefined ? { expectedRootPid: rootPid } : {}),
              writeConfinement: hostWriteConfinement,
              requireLedger: req,
              requireDrained: req,
            });
          },
        }
      : {}),
    writeConfinement: hostWriteConfinement,
    graceMs: 0,
    directSigkill: true,
    ...(params.allowGracefulLauncherDrainMs !== undefined
      ? { allowGracefulLauncherDrainMs: params.allowGracefulLauncherDrainMs }
      : requireCustodyLedger()
        ? { allowGracefulLauncherDrainMs: 380 }
        : {}),
    ...(params.deadlineMonoMs !== undefined
      ? { deadlineMonoMs: params.deadlineMonoMs }
      : { deadlineMs: params.deadlineMs ?? (Date.now() + (params.isKill ? 850 : 2500)) }),
    singleScanTimeoutMs: params.isKill ? 550 : 900,
    ...(effectiveGoalId && effectiveTaskId
      ? {
          onSignalSent: (signal, pgid, meta) =>
            runtime.recordSignalLifecycle?.({
              role: "review",
              goalId: effectiveGoalId,
              taskId: effectiveTaskId,
              outboxId: lifecycleOutboxId,
              pgid,
              signal,
              ...(params.phase !== undefined ? { phase: params.phase } : {}),
              ...(meta ? { monotonicMs: meta.monotonicMs, wallTs: meta.wallTs } : {}),
            }),
          persistSignalAuditDebt: (entries) => {
            for (const e of entries) {
              runtime.recordSignalLifecycleDebt?.({
                role: "review",
                goalId: effectiveGoalId,
                taskId: effectiveTaskId,
                outboxId: lifecycleOutboxId,
                pgid: e.pgid,
                signal: e.signal,
                ...(params.phase !== undefined ? { phase: params.phase } : {}),
                monotonicMs: e.meta.monotonicMs,
                wallTs: e.meta.wallTs,
              });
            }
          },
        }
      : {}),
  });
  return { confirmedGone: stopRes.confirmedGone };
}

async function readAuthoritativeTaskStarts(
  read: FsReviewMetaConfig["authoritativeTaskStarts"] | TrustedReviewRunnerConfig["authoritativeTaskStarts"],
  goalId: string,
): Promise<
  | { readonly status: "absent" }
  | { readonly status: "ok"; readonly records: readonly { readonly taskId: string; readonly outboxId: string; readonly started: boolean }[] }
  | { readonly status: "unreadable"; readonly detail?: string }
> {
  if (!read) return { status: "absent" };
  try {
    const value = await read(goalId);
    if (Array.isArray(value)) return { status: "ok", records: value };
    if (
      value &&
      typeof value === "object" &&
      "status" in value &&
      value.status === "ok" &&
      "starts" in value &&
      Array.isArray(value.starts)
    ) {
      return { status: "ok", records: value.starts };
    }
    const detail =
      value && typeof value === "object" && "detail" in value && typeof value.detail === "string"
        ? value.detail
        : undefined;
    return { status: "unreadable", ...(detail !== undefined ? { detail } : {}) };
  } catch (err) {
    return {
      status: "unreadable",
      detail: err instanceof Error ? err.message : "authoritative task starts unreadable",
    };
  }
}

export function createFsReviewMetaPort(cfg: FsReviewMetaConfig): ReviewMetaPort {
  const runtime = createFsExecutionRuntime(cfg.dataDir, undefined, {
    warn: (event, fields) => cfg.logger?.warn(event, fields),
  });
  const requireAuthoritativeTaskStarts = true;
  const pc =
    cfg.processControl ??
    createProcessControl(cfg.pythonBinary !== undefined ? { pythonBinary: cfg.pythonBinary } : undefined);

  return {
    writeReleaseAuth(metaDir, run, authorizedAt) {
      runtime.writeReleaseAuth(metaDir, run, authorizedAt);
    },
    hasReleaseAuth(metaDir) {
      return runtime.hasReleaseAuth(metaDir);
    },
    readReleaseAuthState(metaDir) {
      return runtime.readReleaseAuthState
        ? runtime.readReleaseAuthState(metaDir)
        : runtime.hasReleaseAuth(metaDir)
          ? { status: "present" }
          : { status: "missing" };
    },
    readHostRunState(outboxId) {
      return runtime.readHostRunState
        ? runtime.readHostRunState(outboxId)
        : { status: "missing" as const };
    },
    writeReviewTestGlobs(metaDir, testGlobs) {
      runtime.writeReviewTestGlobs?.(metaDir, testGlobs);
    },
    readReviewTestGlobsState(metaDir) {
      return runtime.readReviewTestGlobsState
        ? runtime.readReviewTestGlobsState(metaDir)
        : { status: "missing" };
    },
    hasLifecycleStart(goalId, outboxId, phase) {
      const state = readLifecycleStateFromDir(cfg.dataDir, goalId);
      if (state.status === "corrupt") {
        throw new Error(`unreadable lifecycle evidence: ${state.detail}`);
      }
      if (state.status === "missing") return false;
      return state.records.some(
        (row) =>
          row.kind === "start" &&
          row.outbox_id === outboxId &&
          (phase === undefined || (row.phase ?? "base") === phase),
      );
    },
    hasLifecycleNotified(goalId, outboxId, phase) {
      const state = readLifecycleStateFromDir(cfg.dataDir, goalId);
      if (state.status === "corrupt") {
        throw new Error(`unreadable lifecycle evidence: ${state.detail}`);
      }
      if (state.status === "missing") return false;
      return state.records.some(
        (row) =>
          row.kind === "notified" &&
          row.outbox_id === outboxId &&
          (phase === undefined || (row.phase ?? "base") === phase),
      );
    },
    async hasActiveGoalProcess(goalId, excludeOutboxId, context) {
      // R24-01: always verify local lifecycle records + OS scan. An optional callback may add
      // evidence that something is still live; it must never skip or replace this clearance.
      const auth = await readAuthoritativeTaskStarts(cfg.authoritativeTaskStarts, goalId);
      if (auth.status === "unreadable") return true;
      if (auth.status === "absent" && requireAuthoritativeTaskStarts) return true;
      const taskIds = [...(context?.taskIds ?? [])];
      const outboxIds = [...(context?.outboxIds ?? [])];
      const startedOutboxIds = [...(context?.startedOutboxIds ?? [])];
      if (auth.status === "ok") {
        for (const rec of auth.records) {
          if (!taskIds.includes(rec.taskId)) taskIds.push(rec.taskId);
          if (!outboxIds.includes(rec.outboxId)) outboxIds.push(rec.outboxId);
          if (rec.started && !startedOutboxIds.includes(rec.outboxId)) startedOutboxIds.push(rec.outboxId);
        }
      }
      const noActive = await checkGoalHasNoActiveProcesses({
        dataDir: cfg.dataDir,
        goalId,
        excludeOutboxId,
        ...(taskIds.length > 0 ? { taskIds } : {}),
        ...(outboxIds.length > 0 ? { outboxIds } : {}),
        ...(startedOutboxIds.length > 0 ? { startedOutboxIds } : {}),
        processControl: pc,
      });
      if (!noActive) return true;
      if (cfg.hasActiveGoalProcess) {
        return cfg.hasActiveGoalProcess(goalId, excludeOutboxId);
      }
      return false;
    },
    async stopReviewGroupB(params) {
      const headPhaseOnly =
        isReviewHeadCustodyOutboxId(params.outboxId) ||
        params.metaDir.endsWith(`${path.sep}${REVIEW_HEAD_PHASE_DIRNAME}`);
      if (headPhaseOnly) {
        return stopReviewGroupBOnePhase(runtime, pc, { ...params, phase: "head" });
      }
      if (params.phases === "base") {
        return stopReviewGroupBOnePhase(runtime, pc, { ...params, phase: "base" });
      }
      // R20-04 (A1 #3 / A2 #4): reserve stop budget for BOTH phases so phase 1 (base) can never exhaust
      // the shared deadline and leave phase 2 (head) with zero budget. Each phase verifies & stops
      // independently; the cleared conclusion is the conjunction.
      const sharedDeadlineMono =
        params.deadlineMonoMs ?? hostMonotonicMs() + (params.isKill ? 850 : 2500);
      // R30-06 (A1 #1 runtime): decide the head obligation FIRST (cheap local reads, no signals). When
      // there is NO head custody obligation, base gets the FULL shared budget instead of a needless half
      // — a slow base scan/kill under default-concurrency load must not exhaust a halved budget and return
      // unconfirmed (the r9-01 retry-vs-complete race). Only split the budget when head truly needs it.
      const headMetaDir = reviewHeadMetaDir(params.metaDir);
      const headReleaseAuth =
        runtime.readReleaseAuthState?.(headMetaDir) ?? (runtime.hasReleaseAuth(headMetaDir) ? { status: "present" as const } : { status: "missing" as const });
      const lc = params.goalId
        ? readLifecycleStateFromDir(cfg.dataDir, params.goalId)
        : ({ status: "missing" } as const);
      const headLcOk = lc.status === "ok" || lc.status === "missing";
      const headLcRecords = lc.status === "ok" ? lc.records : [];
      const headObligated = reviewHeadCustodyObligationPresent(cfg.dataDir, params.metaDir, params.outboxId, {
        headLifecycleNotified:
          headLcOk &&
          headLcRecords.some(
            (row) => row.kind === "notified" && row.outbox_id === params.outboxId && (row.phase ?? "base") === "head",
          ),
        headLifecycleStart:
          headLcOk &&
          headLcRecords.some(
            (row) => row.kind === "start" && row.outbox_id === params.outboxId && (row.phase ?? "base") === "head",
          ),
        headReleaseAuthorized: headReleaseAuth.status === "present",
      });
      if (!headObligated) {
        return stopReviewGroupBOnePhase(runtime, pc, {
          ...params,
          phase: "base",
          deadlineMonoMs: sharedDeadlineMono,
        });
      }
      const baseBudgetMono = hostMonotonicMs() + Math.max(120, Math.floor((sharedDeadlineMono - hostMonotonicMs()) / 2));
      const base = await stopReviewGroupBOnePhase(runtime, pc, {
        ...params,
        phase: "base",
        deadlineMonoMs: Math.min(sharedDeadlineMono, baseBudgetMono),
      });
      const headRemainMono = Math.max(0, sharedDeadlineMono - hostMonotonicMs());
      const head = await stopReviewGroupBOnePhase(runtime, pc, {
        ...params,
        phase: "head",
        metaDir: reviewHeadMetaDir(params.metaDir),
        outboxId: reviewHeadCustodyOutboxId(params.outboxId),
        hasStartedEvent: false,
        lifecycleOutboxId: params.outboxId,
        deadlineMonoMs: Math.min(sharedDeadlineMono, hostMonotonicMs() + headRemainMono),
      });
      return { confirmedGone: base.confirmedGone && head.confirmedGone };
    },
    readPendingTerminalRejection(outboxId: string): PendingTerminalRejectionRead {
      if (outboxId.includes("/") || outboxId.includes("\\") || outboxId.includes("..")) {
        return { kind: "corrupt", error: "unsafe_outbox_id" };
      }
      const file = path.join(cfg.dataDir, ".host-review-recovery", `${outboxId}.json`);
      // R28-04 / R29-04: anchored bounded read. ENOENT is `missing`; any other read failure is `corrupt`
      // (fail closed to retry upstream) — NEVER fabricated as a snapshot_mismatch rejection.
      const read = readBoundedRegularFileWithin(cfg.dataDir, file, 64 * 1024);
      if (!read.ok) {
        if (read.code === "ENOENT") return { kind: "missing" };
        return { kind: "corrupt", error: read.code };
      }
      try {
        const parsed = JSON.parse(Buffer.from(read.bytes).toString("utf8")) as { pending_terminal?: unknown };
        if (parsed.pending_terminal === "snapshot_mismatch") {
          return { kind: "valid", reason: "snapshot_mismatch" };
        }
        return { kind: "corrupt", error: "unexpected_pending_terminal" };
      } catch {
        return { kind: "corrupt", error: "invalid_json" };
      }
    },
    clearPendingTerminalRejection(outboxId: string): void {
      if (outboxId.includes("/") || outboxId.includes("\\") || outboxId.includes("..")) return;
      // R30-05 (A1 #4 / A2 #6): anchored deletion — a symlinked/swapped ancestor must never redirect the
      // unlink outside dataDir, and cleanup failures (identity drift / permission) must propagate rather
      // than be swallowed into a fabricated "complete".
      const file = path.join(cfg.dataDir, ".host-review-recovery", `${outboxId}.json`);
      safeUnlinkFileWithin(cfg.dataDir, file);
    },
    metaDirForReview(taskId, outboxId) {
      return runtime.metaDirForReview
        ? runtime.metaDirForReview(taskId, outboxId)
        : `${cfg.dataDir}/reviews/${taskId}/.cimedic/${outboxId}`;
    },
    // R21-05 (A2 #5): enumerate ALL Goal host-run records for prepare/snapshot startedOutbox admission.
    enumerateGoalHostStartRecords(goalId: string) {
      return listHostRunRecordsForGoal(cfg.dataDir, goalId);
    },
    // R23-06 / R24-01 / R25-01: authoritative sibling start records.
    // A confirmed read may be empty. An omitted source is unreadable when Goal clearance requires it,
    // and must not fall back to local host records. Other meta-port callers keep the local fallback.
    async enumerateGoalAuthoritativeTaskStarts(goalId: string): Promise<AuthoritativeTaskStartsRead> {
      const auth = await readAuthoritativeTaskStarts(cfg.authoritativeTaskStarts, goalId);
      if (auth.status === "absent") {
        if (requireAuthoritativeTaskStarts) {
          return { status: "unreadable", detail: "authoritative task starts omitted" };
        }
        return listHostRunRecordsForGoal(cfg.dataDir, goalId).map((rec) => ({ ...rec, started: true }));
      }
      if (auth.status !== "ok") {
        return {
          status: "unreadable",
          ...(auth.detail !== undefined ? { detail: auth.detail } : {}),
        };
      }
      return { status: "ok", starts: auth.records };
    },
  };
}

export function createDefaultReviewTrustVerifier(
  cfg: FixtureTrustConfig,
): (
  goal: GoalSnapshot,
  baseCommit: string,
  headCommit: string,
  cwd?: string,
  baseKind?: "fixture" | "integration",
) => Promise<{ readonly ok: boolean; readonly reason?: string; readonly trustedBinding?: TrustedReviewBinding }> {
  return async (goal, baseCommit, _headCommit, cwd, baseKind) => {
    const bundle = resolveTrustedFixtureBundle(goal, baseCommit, cfg, baseKind ?? "fixture");
    if (!bundle.ok) {
      return { ok: false, reason: bundle.reason };
    }
    if (cwd) {
      const asBase = verifyWorkCopy(
        bundle.lockEntry as Parameters<typeof verifyWorkCopy>[0],
        bundle.scenario,
        cwd,
        "base",
      );
      const asHead = asBase.ok
        ? asBase
        : verifyWorkCopy(
            bundle.lockEntry as Parameters<typeof verifyWorkCopy>[0],
            bundle.scenario,
            cwd,
            "head",
          );
      if (!asHead.ok) {
        return { ok: false, reason: "tree_mismatch" };
      }
    }
    return {
      ok: true,
      trustedBinding: {
        lockEntry: bundle.lockEntry,
        manifestBytes: bundle.manifestBytes,
        scenario: bundle.scenario,
        commandId: bundle.commandId,
        argvSha256: bundle.argvSha256,
        ...(bundle.testGlobs !== undefined ? { testGlobs: bundle.testGlobs } : {}),
      },
    };
  };
}
