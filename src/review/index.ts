// Review bounded context public entry (design D-11; C1-ARCH-01 context-public-entry-only).
export const contextId = "review";

import type { CommandExecutor, ProcessControl, WriteConfinement } from "../execution/index.js";
import { createFsReviewCopyPreparer } from "./adapters/runtime/fs-review-copy.js";
import {
  createDefaultReviewTrustVerifier,
  createFsReviewMetaPort,
  createTrustedReviewCommandRunner,
} from "./adapters/runtime/trusted-review-runner.js";
import { computeIdsSha256, createTapParser } from "./adapters/tap/tap-parser.js";
import {
  createRunReviewExecutor as createRunReviewExecutorApp,
  RUN_REVIEW_HARD_DEADLINE_MS,
  sanitizeReviewEnv,
  type RunReviewExecutorDeps,
  type RunReviewPayload,
} from "./application/run-review-executor.js";

export { createFsReviewCopyPreparer } from "./adapters/runtime/fs-review-copy.js";
export {
  createDefaultReviewTrustVerifier,
  createFsReviewMetaPort,
  createTrustedReviewCommandRunner,
} from "./adapters/runtime/trusted-review-runner.js";
export type { FsReviewMetaConfig, TrustedReviewRunnerConfig } from "./adapters/runtime/trusted-review-runner.js";
export { computeIdsSha256, createTapParser, NODE_FILE_TAP_REPORTER_PATH } from "./adapters/tap/tap-parser.js";

/**
 * Public review executor factory (C6-REV-05/05b, R9-05): always wires `computeIdsSha256`
 * and `tapParser` defaults so trusted Stage 2 runs can never silently bypass TRUSTED.lock verification.
 */
export function createRunReviewExecutor(deps: RunReviewExecutorDeps): CommandExecutor<RunReviewPayload> {
  return createRunReviewExecutorApp({
    ...deps,
    tapParser: deps.tapParser ?? createTapParser(),
    computeIdsSha256: deps.computeIdsSha256 ?? computeIdsSha256,
  });
}

export const createReviewExecutor = createRunReviewExecutor;
export { RUN_REVIEW_HARD_DEADLINE_MS, sanitizeReviewEnv };
export type { ReviewTrustResult, RunReviewExecutorDeps, RunReviewPayload } from "./application/run-review-executor.js";
export { ALL_CHECK_IDS, InvalidReviewRunTransitionError, ReviewRun } from "./domain/review-run.js";
export type { PriorReviewEvidence, ReviewCheckId, ReviewCheckResult, ReviewRunState, ReviewVerdict } from "./domain/review-run.js";
export {
  buildCancelledChecks,
  buildInterruptedChecks,
  buildSnapshotFailChecks,
  buildTimeoutChecks,
  DEFAULT_TEST_GLOBS,
  evaluateStaticChecks,
  matchReviewGlob,
} from "./domain/static-checks.js";
export type { DiffSecretHit, HeadTreeFile, StaticCheckEvaluation, StaticCheckInput } from "./domain/static-checks.js";
export { compareBaseAndHeadTests, parseTapOutput } from "./domain/tap-core.js";
export type { DynamicTestComparison, LockComparisonInput, LockTreeExpectation } from "./domain/tap-core.js";
export type {
  PreparedReviewCopies,
  ReviewCommandHandle,
  ReviewCommandOutcome,
  ReviewCommandRunner,
  ReviewCopyPreparer,
  ReviewLockEntry,
  ReviewLockScenarioEntry,
  ReviewLockTreeExpectation,
  ReviewMetaPort,
  StartedReviewCommand,
  TrustedReviewBinding,
  TrustedReviewCommandRunner,
  TrustedReviewStageHookInfo,
  TrustedReviewStageOutcome,
} from "./ports/review-runtime.js";
export type { ParsedTestCase, ParsedTestStatus, TapParseOptions, TapParser, TestResults } from "./ports/tap-parser.js";

export interface ReviewExecutorsBundleDeps {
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
  readonly processControl?: ProcessControl;
  readonly hostEnv?: Record<string, string | undefined>;
  readonly testGlobs?: readonly string[];
  readonly knownSecrets?: readonly string[];
  readonly hardDeadlineMs?: number;
  readonly wakePollMs?: number;
  readonly hasActiveGoalProcess?: (goalId: string, excludeOutboxId: string) => Promise<boolean>;
  /**
   * R24-01 / R25-01: Goal-authoritative task start records. Unioned with local lifecycle evidence
   * and the OS process scan. `{ status: "ok", starts: [] }` is a confirmed-empty read. Omitting
   * this callback, throwing, or returning `{ status: "unreadable" }` retries before copy.
   */
  readonly authoritativeTaskStarts?: (
    goalId: string,
  ) =>
    | ReadonlyArray<{ readonly taskId: string; readonly outboxId: string; readonly started: boolean }>
    | { readonly status: "ok"; readonly starts: ReadonlyArray<{ readonly taskId: string; readonly outboxId: string; readonly started: boolean }> }
    | { readonly status: "unreadable"; readonly detail?: string }
    | Promise<
        | ReadonlyArray<{ readonly taskId: string; readonly outboxId: string; readonly started: boolean }>
        | { readonly status: "ok"; readonly starts: ReadonlyArray<{ readonly taskId: string; readonly outboxId: string; readonly started: boolean }> }
        | { readonly status: "unreadable"; readonly detail?: string }
      >;
  readonly onSnapshotReady?: (role: "base" | "head", snapshotDir: string) => Promise<void> | void;
  /** Bytes retained per stream before a capture gap. Default is the production 4MiB cap. */
  readonly maxCapturedStreamBytes?: number;
  readonly copyPreparer?: RunReviewExecutorDeps["copyPreparer"];
  readonly verifyReviewTrust?: RunReviewExecutorDeps["verifyReviewTrust"];
}

export interface ReviewExecutorsBundle {
  readonly run_review: CommandExecutor<RunReviewPayload>;
}

export function createReviewExecutors(deps: ReviewExecutorsBundleDeps): ReviewExecutorsBundle {
  const copyPreparer = deps.copyPreparer ?? createFsReviewCopyPreparer({ dataDir: deps.dataDir });
  const trustedCommandRunner = createTrustedReviewCommandRunner({
    dataDir: deps.dataDir,
    ...(deps.repoRoot !== undefined ? { repoRoot: deps.repoRoot } : {}),
    ...(deps.fixturesRoot !== undefined ? { fixturesRoot: deps.fixturesRoot } : {}),
    ...(deps.trustedLockPath !== undefined ? { trustedLockPath: deps.trustedLockPath } : {}),
    ...(deps.useSeatbelt !== undefined ? { useSeatbelt: deps.useSeatbelt } : {}),
    ...(deps.requireSeatbelt !== undefined ? { requireSeatbelt: deps.requireSeatbelt } : {}),
    ...(deps.probeSeatbeltFn !== undefined ? { probeSeatbeltFn: deps.probeSeatbeltFn } : {}),
    ...(deps.logger !== undefined ? { logger: deps.logger } : {}),
    ...(deps.pythonBinary !== undefined ? { pythonBinary: deps.pythonBinary } : {}),
    ...(deps.knownSecrets !== undefined ? { knownSecrets: deps.knownSecrets } : {}),
    ...(deps.processControl !== undefined ? { processControl: deps.processControl } : {}),
    ...(deps.authoritativeTaskStarts !== undefined
      ? { authoritativeTaskStarts: deps.authoritativeTaskStarts }
      : {}),
    // R25-01: the public Goal-level entry must not fall back to local-only records.
    requireAuthoritativeTaskStarts: true,
    // R24-01: a live-check callback is additive evidence only. The trusted runner still runs the
    // local lifecycle + OS scan (and authoritative starts) and must not treat this as a replacement.
    ...(deps.hasActiveGoalProcess
      ? {
          checkGoalNoActiveProcesses: async (goalId, outboxId) =>
            !(await deps.hasActiveGoalProcess!(goalId, outboxId)),
        }
      : {}),
    ...(deps.onSnapshotReady !== undefined ? { onSnapshotReady: deps.onSnapshotReady } : {}),
    ...(deps.maxCapturedStreamBytes !== undefined
      ? { maxCapturedStreamBytes: deps.maxCapturedStreamBytes }
      : {}),
  });
  const meta = createFsReviewMetaPort({
    dataDir: deps.dataDir,
    // R32-02 (A1 I-1): the meta port's durable signal-audit debt write-failure warn must reach the
    // bundle logger exactly like the trusted command runner's — omitting it made the R31-02 warning
    // unreachable in production assembly.
    ...(deps.logger !== undefined ? { logger: deps.logger } : {}),
    ...(deps.pythonBinary !== undefined ? { pythonBinary: deps.pythonBinary } : {}),
    ...(deps.processControl !== undefined ? { processControl: deps.processControl } : {}),
    ...(deps.hasActiveGoalProcess !== undefined ? { hasActiveGoalProcess: deps.hasActiveGoalProcess } : {}),
    ...(deps.authoritativeTaskStarts !== undefined
      ? { authoritativeTaskStarts: deps.authoritativeTaskStarts }
      : {}),
    requireAuthoritativeTaskStarts: true,
  });
  const verifyReviewTrust =
    deps.verifyReviewTrust ??
    createDefaultReviewTrustVerifier({
      ...(deps.repoRoot !== undefined ? { repoRoot: deps.repoRoot } : {}),
      ...(deps.fixturesRoot !== undefined ? { fixturesRoot: deps.fixturesRoot } : {}),
      ...(deps.trustedLockPath !== undefined ? { trustedLockPath: deps.trustedLockPath } : {}),
    });

  const run_review = createRunReviewExecutor({
    copyPreparer,
    trustedCommandRunner,
    meta,
    tapParser: createTapParser(),
    computeIdsSha256,
    verifyReviewTrust,
    ...(deps.hostEnv !== undefined ? { hostEnv: deps.hostEnv } : {}),
    ...(deps.testGlobs !== undefined ? { testGlobs: deps.testGlobs } : {}),
    ...(deps.knownSecrets !== undefined ? { knownSecrets: deps.knownSecrets } : {}),
    ...(deps.hardDeadlineMs !== undefined ? { hardDeadlineMs: deps.hardDeadlineMs } : {}),
    ...(deps.wakePollMs !== undefined ? { wakePollMs: deps.wakePollMs } : {}),
  });

  return { run_review };
}
