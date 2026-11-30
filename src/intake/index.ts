export const contextId = "intake";

export type {
  CommandRunner,
  CommandRunRequest,
  CommandRunResult,
  ConfinementProbeResult,
} from "./ports/command-runner.js";

export {
  assertNoSymlinkInPath,
  assertNoTargetFsGitEntry,
  assertNoUntrustedSymlinkInAncestors,
  isGitMetadataAlias,
  readRegularFileNoFollow,
  removeReadOnlyTree,
  resolveTrustedGitBinary,
  sanitizeTrustedPathEnv,
  scanSourceTreeSafety,
} from "./application/git-safety.js";
export type { SafeReadResult } from "./application/git-safety.js";
export { writeUtf8BufferFully } from "./application/utf8-fsync-write.js";
export type { WriteBufferSyncFn } from "./application/utf8-fsync-write.js";

export { applyFixturePatches, resolvePatchTargetLockPath } from "./application/apply-patches.js";
export type { AppliedPatchStep, ApplyFixturePatchesOptions } from "./application/apply-patches.js";

export {
  buildFixtureGitEnv,
  copyRegularTree,
  FIXTURE_GIT_AUTHOR_EMAIL,
  FIXTURE_GIT_AUTHOR_NAME,
  FIXTURE_GIT_DATE,
  resetFixture,
} from "./application/reset-fixture.js";
export type { GitCommandResult, ResetFixtureOptions, ResetFixtureResult } from "./application/reset-fixture.js";

export {
  checkFixturesLock,
  computeAllFixturesStatic,
  validateTrustedLockDocument,
  writeStaticFixturesLock,
} from "./application/fixtures-lock.js";
export type {
  CheckFixturesLockResult,
  TrustedLockFile,
  TrustedLockFixture,
  TrustedLockScenario,
  ValidateTrustedLockOptions,
  ValidateTrustedLockResult,
} from "./application/fixtures-lock.js";

export {
  buildLinuxBwrapArgs,
  buildSeatbeltCustodyOnlyProfile,
  buildSeatbeltCustodyTag,
  buildSeatbeltProfile,
  CommandRunnerFactory,
  defaultConfinementProbe,
  DARWIN_PROCARGS2_SCANNER_PY,
  DARWIN_SEATBELT_CUSTODY_HELPERS_PY,
  DARWIN_SEATBELT_CUSTODY_SCANNER_PY,
  DARWIN_SUPERVISED_SEATBELT_PROBE_PY,
  defaultGetProcessPgid,
  defaultGetProcessStartTime,
  defaultInspectProcessGroup,
  defaultScanRunIdDescendants,
  defaultScanSeatbeltCustodyDescendants,
  defaultVerifyDescendantIdentity,
  defaultVerifySeatbeltCustody,
  ensureAnchoredSafeStateDir,
  isSafePrecheckRunId,
  LINUX_SUBREAPER_PY,
  MINIMAL_SCANNER_ENV,
  reconcilePendingPrecheckCleanups,
  resolveTrustedBwrapBinary,
  stageRuntimeFileReadOnly,
  runLiveSeatbeltPositiveAttributionProbe,
  runSupervisedSeatbeltPositiveAttributionProbe,
  scanDirectoryForUnixSocketsStrict,
  TRUSTED_BWRAP_SYSTEM_PATHS,
  TRUSTED_DARWIN_PYTHON,
  verifySeatbeltPositiveAttributionControl,
} from "./adapters/local-ci/command-runner-factory.js";
export type {
  BlockedCleanupEntry,
  CustodyBoundaryProbeResult,
  DescendantIdentityStatus,
  DescendantScanOptions,
  DescendantScanResult,
  FakeCommandRunnerConfig,
  HostCommandRunnerConfig,
  LiveSeatbeltProbeOptions,
  ProcessGroupInspectResult,
  ProcessGroupMember,
  ProcessGroupOps,
  ReconcilePrecheckCleanupOps,
  ReconcilePrecheckCleanupResult,
  ResolveTrustedBwrapOptions,
  ScannerExecOptions,
  SeatbeltProbeChildHandle,
  SeatbeltProbeSupervisorOps,
  SeatbeltProbeSupervisorResult,
} from "./adapters/local-ci/command-runner-factory.js";

export {
  buildFrozenObjective,
  deriveLocalCiIdempotencyKey,
  normalizeCiLog,
  resolveLocalCiConfig,
  runLocalCi,
} from "./adapters/local-ci/trigger.js";
export type {
  LocalCiResolvedConfig,
  LocalCiSubmitResult,
  NormalizedCiLog,
  RunLocalCiOptions,
} from "./adapters/local-ci/trigger.js";
