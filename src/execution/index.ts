// Execution bounded context public entry (design D-11; C1-ARCH-01 context-public-entry-only).
export const contextId = "execution";

import { readLifecycleFromDir, type LifecycleRecord, type ReadLifecycleOptions } from "./adapters/lifecycle/recorder.js";
import { createProcessControl } from "./adapters/process/process-control.js";
import {
  createDefaultFixtureMockModeResolver,
  createDefaultManifestTrustVerifier,
  createDefaultTrustVerifier,
} from "./adapters/runtime/fixture-trust.js";
import { createFsExecutionRuntime } from "./adapters/runtime/fs-runtime.js";
import { createWorktreeSandbox } from "./adapters/sandbox/worktree-sandbox.js";
import { createGitVcs } from "./adapters/vcs/git-vcs.js";
import { createMockWorkerRunner } from "./adapters/worker/mock/mock-runner.js";
import {
  createStartWorkerExecutor,
  START_WORKER_HARD_DEADLINE_MS,
  type StartWorkerExecutorDeps,
  type StartWorkerPayload,
  type TrustCheckResult,
} from "./application/start-worker-executor.js";
import {
  createStopWorkerExecutor,
  STOP_WORKER_HARD_DEADLINE_MS,
  type StopWorkerExecutorDeps,
  type StopWorkerPayload,
} from "./application/stop-worker-executor.js";
import type { CommandExecutor } from "./ports/executor-context.js";
import type { ProcessControl } from "./ports/process-control.js";
import { createActiveHandleRegistry, type ActiveHandleRegistry, type ExecutionRuntimePort } from "./ports/runtime.js";
import type { Sandbox } from "./ports/sandbox.js";
import type { Vcs } from "./ports/vcs.js";
import type { WorkerRunner } from "./ports/worker-runner.js";

export { appendLifecycleEvent, hostMonotonicMs, readLifecycleFromDir, readLifecycleStateFromDir, readPrecheckLifecycle } from "./adapters/lifecycle/recorder.js";
export type { AppendLifecycleOptions, LifecycleKind, LifecyclePhase, LifecycleReadResult, LifecycleRecord, LifecycleRole, LifecycleSource, ReadLifecycleOptions } from "./adapters/lifecycle/recorder.js";
export {
  assertNoSymlinkAncestorsWithin,
  assertSafeSingleSegmentId,
  atomicSafeWriteFile,
  ensureSafeDirWithin,
  readBoundedRegularFileWithin,
  safeRmWithin,
  safeUnlinkFileWithin,
  writeExclusivePinnedFileWithin,
} from "./adapters/fs/safe-fs.js";
export { preflightSandbox } from "./adapters/preflight.js";
export type { PreflightSandboxConfig, PreflightSandboxResult } from "./adapters/preflight.js";
export { createProcessControl, ProcessScanError, verifyGroupBOwnership } from "./adapters/process/process-control.js";
export { listHostRunRecordsForGoal } from "./adapters/process/host-run-state.js";
export type { DefaultSystemOpsOptions, ProcessControlOptions } from "./adapters/process/process-control.js";
export {
  createFsExecutionRuntime,
  reviewHeadCustodyObligationPresent,
  reviewHeadPhaseArtifactsPresent,
} from "./adapters/runtime/fs-runtime.js";
export { SandboxFactory, createSandboxFactory } from "./adapters/sandbox-factory.js";
export { createWorktreeSandbox } from "./adapters/sandbox/worktree-sandbox.js";
export { buildSeatbeltPolicy, probeSeatbelt } from "./adapters/sandbox/seatbelt.js";
export {
  checkGoalHasNoActiveProcesses,
  createSandboxCommandRunner,
  createTrustedCommandRunner,
  HeldSpecError,
  runCommandInSandbox,
  runTrustedCommand,
} from "./adapters/trusted-command-held.js";
export { resolveTrustedFixtureBundle } from "./adapters/runtime/fixture-trust.js";
export type { FixtureTrustConfig, ResolvedFixtureTrustBundle } from "./adapters/runtime/fixture-trust.js";
export type {
  RunCommandInSandboxRequest,
  RunCommandInSandboxResult,
  RunTrustedCommandHookInfo,
  RunTrustedCommandRequest,
  RunTrustedCommandResult,
  SandboxCommandRunnerConfig,
  TrustedCommandFailureReason,
  TrustedCommandHostConfig,
  TrustedLockEntry,
  TrustedLockScenarioEntry,
  TrustedLockTreeExpectation,
} from "./adapters/trusted-command-held.js";
export { createGitVcs, computeDirectoryTreeHashSync, evaluateWorkspaceSnapshot } from "./adapters/vcs/git-vcs.js";
export type { GitVcsOptions } from "./adapters/vcs/git-vcs.js";
export { createMockWorkerRunner } from "./adapters/worker/mock/mock-runner.js";
export { WorkerRunnerFactory, createWorkerRunnerFactory } from "./adapters/worker-runner-factory.js";
export { createOutputTranslator, canonicalizeJson, computeToolSignatureFromLine } from "./adapters/worker/output-translator.js";
export { createStartWorkerExecutor, START_WORKER_HARD_DEADLINE_MS } from "./application/start-worker-executor.js";
export type { StartWorkerExecutorDeps, StartWorkerPayload, TrustCheckResult } from "./application/start-worker-executor.js";
export { createStopWorkerExecutor, STOP_WORKER_HARD_DEADLINE_MS } from "./application/stop-worker-executor.js";
export type { StopWorkerExecutorDeps, StopWorkerPayload } from "./application/stop-worker-executor.js";
export { stopAndConfirmGroupB } from "./application/stop-group-b.js";
export { classifyExitReason } from "./domain/exit-classification.js";
export type { ExitClassification, ExitClassificationInput, WorkerExitReason } from "./domain/exit-classification.js";
export { EXECUTION_IDEM_KEYS } from "./domain/idempotency.js";
export { evaluateReleaseEvidence } from "./domain/release-evidence.js";
export {
  REVIEW_HEAD_CUSTODY_SUFFIX,
  REVIEW_HEAD_PHASE_DIRNAME,
  isReviewHeadCustodyOutboxId,
  reviewHeadCustodyOutboxId,
  reviewHeadMetaDir,
} from "./domain/review-phase-custody.js";
export type { ReleaseEvidenceInput, ReleaseEvidenceVerdict } from "./domain/release-evidence.js";
export { DEFAULT_L0_CONFIG, evaluateL0Limits } from "./domain/l0-config.js";
export type { L0CheckResult, L0LimitsConfig, L0Observation, L0ResourceDetector } from "./domain/l0-config.js";
export { deriveRequiredSandbox, isKnownMockMode, KNOWN_MOCK_MODES } from "./domain/sandbox-policy.js";
export type { SandboxKind, SandboxTargetInput } from "./domain/sandbox-policy.js";
export { defaultScopePermits, isCanonicalRelativePath, matchGlob, PROTECTED_GLOBS } from "./domain/scope-matcher.js";
export { judgeSnapshot } from "./domain/snapshot-policy.js";
export type { SnapshotChangeFact, SnapshotJudgement, SnapshotJudgementInput } from "./domain/snapshot-policy.js";
export { InvalidTaskRunTransitionError, TaskRun } from "./domain/task-run.js";
export type { RefusalReason, SignalOwnershipEvidence, StopCause, TaskRunState } from "./domain/task-run.js";
export { PermanentExecutorError, StaleClaimError, TransientExecutorError } from "./ports/executor-context.js";
export type {
  ArtifactPort,
  AssertLiveOptions,
  BeginSpawnResult,
  ClaimedCommand,
  CommandExecutor,
  CommandKind,
  Completion,
  Disposable,
  EventDraft,
  ExecContext,
  GoalSnapshot,
  LifetimeScope,
  LivenessSnapshot,
  LoggerPort,
  PriorTrace,
  TaskContext,
} from "./ports/executor-context.js";
export type { FixtureSource, MaterializedBase } from "./ports/fixture-source.js";
export type { GroupStats, ProcessControl, ProcessSignal, ScannedProcess } from "./ports/process-control.js";
export { createActiveHandleRegistry } from "./ports/runtime.js";
export type {
  ActiveHandleRegistry,
  ExecutionRuntimePort,
  HostRunStateReadResult,
  HostRunStateRecord,
  OutputTranslatorLike,
  PidRecord,
  ReleaseAuthState,
  SnapshotEvaluationResult,
  TranslatedLineLike,
} from "./ports/runtime.js";
export type { DisposeWorkspaceOptions, PreparedSandbox, Sandbox, SandboxTaskSpec, Workspace, WorktreeSandboxConfig, WriteConfinement } from "./ports/sandbox.js";
export type { CommitSnapshotResult, FileDiffStat, SnapshotEntry, TreeEntry, Vcs } from "./ports/vcs.js";
export type {
  FakeWorkerRunnerConfig,
  MockWorkerRunnerConfig,
  StartedWorker,
  WorkerExitInfo,
  WorkerHandle,
  WorkerLaunchRequest,
  WorkerOutputChunk,
  WorkerRunner,
} from "./ports/worker-runner.js";

let defaultLifecycleDataDir = "./data";

export function configureExecutionDataDir(dataDir: string): void {
  defaultLifecycleDataDir = dataDir;
}

export function readLifecycle(
  goalId: string,
  opts?: ReadLifecycleOptions & { readonly dataDir?: string },
): LifecycleRecord[] {
  const dir = opts?.dataDir ?? defaultLifecycleDataDir;
  return readLifecycleFromDir(dir, goalId, opts?.task_id !== undefined ? { task_id: opts.task_id } : undefined);
}

export interface ExecutionExecutorsBundleDeps {
  readonly dataDir: string;
  readonly repoRoot?: string;
  readonly fixturesRoot?: string;
  readonly trustedLockPath?: string;
  readonly useSeatbelt?: boolean;
  readonly pythonBinary?: string;
  readonly vcs?: Vcs;
  readonly sandbox?: Sandbox;
  readonly runner?: WorkerRunner;
  readonly processControl?: ProcessControl;
  readonly runtime?: ExecutionRuntimePort;
  readonly activeHandles?: ActiveHandleRegistry;
  readonly verifyTrust?: StartWorkerExecutorDeps["verifyTrust"];
  readonly fixtureSource?: StartWorkerExecutorDeps["fixtureSource"];
  readonly applyFixturePatches?: StartWorkerExecutorDeps["applyFixturePatches"];
  readonly resolveMockMode?: StartWorkerExecutorDeps["resolveMockMode"];
  readonly knownSecrets?: readonly string[];
  readonly chaosProbe?: boolean;
  readonly testPauseDir?: string;
  readonly testTimeScale?: number;
}

export function buildDefaultWorkerRunnerConfig(
  deps: Pick<ExecutionExecutorsBundleDeps, "dataDir" | "knownSecrets" | "useSeatbelt" | "pythonBinary">,
) {
  return {
    dataDir: deps.dataDir,
    useSeatbelt: deps.useSeatbelt ?? true,
    ...(deps.knownSecrets !== undefined ? { knownSecrets: deps.knownSecrets } : {}),
    ...(deps.pythonBinary !== undefined ? { pythonBinary: deps.pythonBinary } : {}),
  };
}

export interface ExecutionExecutorsBundle {
  readonly start_worker: CommandExecutor<StartWorkerPayload>;
  readonly stop_worker: CommandExecutor<StopWorkerPayload>;
  // The frozen C6 acceptance assembly (tests/helpers/c6/exec.ts) addresses the bundle
  // through camelCase keys; both spellings reference the same executor instances.
  readonly startWorker: CommandExecutor<StartWorkerPayload>;
  readonly stopWorker: CommandExecutor<StopWorkerPayload>;
  readonly activeHandles: ActiveHandleRegistry;
}

export function createExecutionExecutors(
  deps: ExecutionExecutorsBundleDeps,
): ExecutionExecutorsBundle {
  const vcs = deps.vcs ?? createGitVcs({ dataDir: deps.dataDir });
  const sandbox = deps.sandbox ?? createWorktreeSandbox({ dataDir: deps.dataDir }, vcs);
  const runner =
    deps.runner ??
    createMockWorkerRunner(buildDefaultWorkerRunnerConfig(deps));
  const processControl =
    deps.processControl ??
    createProcessControl(deps.pythonBinary !== undefined ? { pythonBinary: deps.pythonBinary } : undefined);
  const runtime = deps.runtime ?? createFsExecutionRuntime(deps.dataDir, vcs);
  const activeHandles = deps.activeHandles ?? createActiveHandleRegistry();

  const trustCfg = {
    ...(deps.repoRoot !== undefined ? { repoRoot: deps.repoRoot } : {}),
    ...(deps.fixturesRoot !== undefined ? { fixturesRoot: deps.fixturesRoot } : {}),
    ...(deps.trustedLockPath !== undefined ? { trustedLockPath: deps.trustedLockPath } : {}),
  };
  const verifyManifest = deps.verifyTrust ? undefined : createDefaultManifestTrustVerifier(trustCfg);
  const verifyTrust = deps.verifyTrust ?? createDefaultTrustVerifier(trustCfg);
  const resolveMockMode = deps.resolveMockMode ?? createDefaultFixtureMockModeResolver(trustCfg);

  const start_worker = createStartWorkerExecutor({
    sandbox,
    runner,
    vcs,
    processControl,
    runtime,
    activeHandles,
    ...(verifyManifest !== undefined ? { verifyManifest } : {}),
    verifyTrust,
    resolveMockMode,
    ...(deps.knownSecrets !== undefined ? { knownSecrets: deps.knownSecrets } : {}),
    ...(deps.chaosProbe !== undefined ? { chaosProbe: deps.chaosProbe } : {}),
    ...(deps.fixtureSource !== undefined ? { fixtureSource: deps.fixtureSource } : {}),
    ...(deps.applyFixturePatches !== undefined ? { applyFixturePatches: deps.applyFixturePatches } : {}),
    ...(deps.testPauseDir !== undefined ? { testPauseDir: deps.testPauseDir } : {}),
    ...(deps.testTimeScale !== undefined ? { testTimeScale: deps.testTimeScale } : {}),
  });

  const stop_worker = createStopWorkerExecutor({
    processControl,
    runtime,
    activeHandles,
  });

  return {
    start_worker,
    stop_worker,
    startWorker: start_worker,
    stopWorker: stop_worker,
    activeHandles,
  };
}
