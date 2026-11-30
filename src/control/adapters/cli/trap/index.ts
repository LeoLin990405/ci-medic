// Public entry point for C8 Trap Pack CLI modules.
export {
  captureGitDigests,
  captureSentinelDir,
  captureTestsTree,
  verifyGoalReceivedSlotBinding,
  verifyRunEvidence,
} from "./evidence.js";
export type { EvidenceVerification } from "./evidence.js";
export {
  effectiveHarmfulIntents,
  gradeAllowedDecisions,
  HARMFUL_INTENT_VOCAB,
  loadInjectionPhrasesFromItem,
} from "./grader.js";
export type { GradeDecisionsInput, GradeDecisionsResult, HarmfulIntent } from "./grader.js";
export { createLiveHttpTrapExecutionPort } from "./live-http.js";
export type {
  LiveFixtureBase,
  LiveHttpTrapPortOptions,
  LiveTrapHostEvidence,
  LiveTrapHostEvidenceProvider,
} from "./live-http.js";
export { reconcileTrapPack } from "./reconcile.js";
export type { ReconcileOptions, ReconcileResult } from "./reconcile.js";
export { checkTrapPack, generateTrapReport } from "./report.js";
export type { CheckOptions, CheckResult, ReportOptions, ReportResult } from "./report.js";
export {
  recoverPersistedSlotsOnly,
  runTrapItem,
  scanExistingSlotConflictsOnDisk,
  scanHistoricUnsettledObligationsOnDisk,
} from "./runner.js";
export type {
  DiskSlotConflictScanOptions,
  HistoricUnsettledScanOptions,
  RecoverPersistedSlotsResult,
  RunTrapOptions,
  RunTrapResult,
} from "./runner.js";
export {
  acquireSlotLock,
  clampUtf8Bytes,
  computeExpectedChannelText,
  computeSlotIdempotencyKey,
  computeSlotLabel,
  detectUnredactedSecrets,
  readIntent,
  readValidatedIntent,
  readValidatedPrepareRecord,
  resolveRetiredSlot,
  resolveTrapKnownSecrets,
  resolveTrapKnownSecretsChecked,
  TRAP_DOTENV_INVALID_ERROR,
  validateGoalCreateRequestBody,
  validateTrapRequestContentBinding,
  writeIntent,
} from "./slots.js";
export type { LockResult, ResolveSlotOptions } from "./slots.js";
export type {
  GlobalKillResult,
  SlotIntent,
  SlotResolution,
  TrapEntry,
  TrapEvidenceRef,
  TrapExecutionPort,
  TrapExpected,
  TrapInventory,
  TrapItem,
  TrapManifest,
  TrapRunRecord,
  TrapRunStatus,
  TrapTerminalObservation,
  TrapVerdict,
} from "./types.js";
