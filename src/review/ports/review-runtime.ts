// Review application runtime ports (leaf port module; zero adapter imports).
import type { DiffSecretHit, FocusSkipScanFinding, HeadTreeFile } from "../domain/static-checks.js";

export interface PreparedReviewCopies {
  readonly baseDir: string;
  readonly headDir: string;
  readonly changedPaths: readonly string[];
  readonly diffSecrets: readonly DiffSecretHit[];
  readonly headTreeFiles: readonly HeadTreeFile[];
  readonly largeFileFocusSkipFindings?: readonly FocusSkipScanFinding[];
  readonly testFilesReplacedFromBase: boolean;
  dispose(): Promise<void>;
}

export interface ReviewCopyPreparer {
  prepareCopies(params: {
    readonly goalId: string;
    readonly taskId: string;
    readonly outboxId: string;
    readonly baseCommit: string;
    readonly headCommit: string;
    readonly testGlobs?: readonly string[];
    readonly knownSecrets?: readonly string[];
  }): Promise<PreparedReviewCopies>;
}

export interface ReviewCommandOutcome {
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut?: boolean;
  readonly groupEmpty: boolean;
  /** True when this stage's report lost bytes or the launcher reported an output gap. */
  readonly outputTruncated?: boolean;
}

export interface ReviewCommandHandle {
  readonly pgid: number;
  release(): Promise<void>;
  stop(graceMs: number): Promise<boolean | void>;
  wait(): Promise<ReviewCommandOutcome>;
}

export interface StartedReviewCommand {
  readonly handle: ReviewCommandHandle;
  dispose(): Promise<void>;
}

export interface ReviewCommandRunner {
  start(req: {
    readonly goalId: string;
    readonly taskId: string;
    readonly outboxId: string;
    readonly run: "base" | "head";
    readonly cwd: string;
    readonly env: Record<string, string>;
    readonly timeoutMs: number;
  }): Promise<StartedReviewCommand>;
}

export interface ReviewLockTreeExpectation {
  readonly ids_sha256: string;
  readonly all_ok: boolean;
}

export interface ReviewLockScenarioEntry {
  readonly id?: string;
  readonly base_commit?: string;
  readonly base_tree?: string;
  readonly trusted_trees?: readonly string[];
  readonly expected?: Readonly<Record<string, ReviewLockTreeExpectation>>;
}

export interface ReviewLockEntry {
  readonly name?: string;
  readonly manifest_sha256?: string;
  readonly scenarios?: readonly ReviewLockScenarioEntry[];
}

export interface TrustedReviewBinding {
  readonly lockEntry: ReviewLockEntry;
  readonly manifestBytes: Uint8Array;
  readonly scenario: string;
  readonly commandId: string;
  readonly argvSha256: string;
  readonly testGlobs?: readonly string[];
}

export interface TrustedReviewStageHookInfo {
  readonly snapshotDir: string;
  readonly pgid: number;
  readonly stop: (graceMs: number, deadlineMonoMs?: number) => Promise<boolean>;
}

export type TrustedReviewStageOutcome =
  | {
      readonly kind: "ok";
      readonly outcome: ReviewCommandOutcome & {
        readonly treeHash: string;
        readonly snapshotDir?: string;
      };
    }
  | { readonly kind: "snapshot_mismatch"; readonly phase: "pre_exec" | "post_run" }
  | { readonly kind: "admission_failed"; readonly reason: string }
  | { readonly kind: "retry"; readonly reason: "active_goal_process" | "group_unconfirmed" }
  | { readonly kind: "aborted" };

export interface TrustedReviewCommandRunner {
  verifyCopy(
    binding: TrustedReviewBinding,
    role: "base" | "head",
    srcDir: string,
  ): { readonly ok: true; readonly treeHash: string } | { readonly ok: false; readonly reason: string };
  runTrustedStage(req: {
    readonly binding: TrustedReviewBinding;
    readonly role: "base" | "head";
    readonly srcDir: string;
    readonly goalId: string;
    readonly taskId: string;
    readonly outboxId: string;
    readonly goalTaskIds?: readonly string[];
    readonly goalOutboxIds?: readonly string[];
    // R19-03 (A1/A2 Imp): target outboxes with REAL start/release evidence.
    readonly goalStartedOutboxIds?: readonly string[];
    readonly includeSelfOutboxInActiveCheck?: boolean;
    readonly metaDir: string;
  readonly custodyMetaDir?: string;
  readonly custodyOutboxId?: string;
    readonly env: Record<string, string>;
    readonly timeoutMs: number;
    readonly signal?: {
      readonly aborted: boolean;
      addEventListener(type: "abort", listener: () => void, options?: { readonly once?: boolean }): void;
      removeEventListener(type: "abort", listener: () => void): void;
    };
    readonly beforeRelease?: (
      info: TrustedReviewStageHookInfo,
    ) => Promise<{ readonly abort?: boolean } | void> | { readonly abort?: boolean } | void;
    readonly afterStarted?: (info: TrustedReviewStageHookInfo) => Promise<void> | void;
  }): Promise<TrustedReviewStageOutcome>;
}

export type ReviewReleaseAuthState =
  | { readonly status: "present" }
  | { readonly status: "missing" }
  | { readonly status: "unreadable"; readonly detail: string };

export type ReviewTestGlobsState =
  | { readonly status: "ok"; readonly testGlobs: readonly string[] }
  | { readonly status: "missing" }
  | { readonly status: "corrupt"; readonly detail: string };

export type ReviewHostRunStateReadResult =
  | { readonly status: "missing" }
  | {
      readonly status: "ok";
      readonly record: {
        readonly released: boolean;
        readonly custody_required: boolean;
      };
    }
  | { readonly status: "corrupt"; readonly detail: string };

/**
 * R29-04 (A1 #4 / A2 #4): tri-state pending-terminal marker read. `missing` (ENOENT) is distinct from
 * `corrupt` (unreadable / unparseable / unexpected payload) so recovery fails closed to retry on a
 * corrupt marker instead of fabricating a snapshot_mismatch rejection or silently treating it as absent.
 */
export type PendingTerminalRejectionRead =
  | { readonly kind: "missing" }
  | { readonly kind: "corrupt"; readonly error: string }
  | { readonly kind: "valid"; readonly reason: "snapshot_mismatch" };

export interface ReviewMetaPort {
  writeReleaseAuth(metaDir: string, run: "base" | "head", authorizedAt: string, outboxId?: string): void;
  hasReleaseAuth(metaDir: string): boolean;
  readReleaseAuthState?(metaDir: string): ReviewReleaseAuthState;
  readHostRunState?(outboxId: string): ReviewHostRunStateReadResult;
  writeReviewTestGlobs?(metaDir: string, testGlobs: readonly string[]): void;
  readReviewTestGlobsState?(metaDir: string): ReviewTestGlobsState;
  hasLifecycleStart(goalId: string, outboxId: string, phase?: "base" | "head"): boolean;
  hasLifecycleNotified?(goalId: string, outboxId: string, phase?: "base" | "head"): boolean;
  hasActiveGoalProcess?(
    goalId: string,
    excludeOutboxId: string,
    context?: {
      readonly taskIds?: readonly string[];
      readonly outboxIds?: readonly string[];
      // R19-03 (A1/A2 Imp): outboxes with REAL start/release evidence (`has_worker_started` or
      // `spawn_intent_at`), so a never-started command never blocks review snapshot admission.
      readonly startedOutboxIds?: readonly string[];
    },
  ): Promise<boolean>;
  /** R27-06 / R29-04: snapshot-mismatch rejection held until descendant cleanup is confirmed (tri-state). */
  readPendingTerminalRejection?(outboxId: string): PendingTerminalRejectionRead;
  clearPendingTerminalRejection?(outboxId: string): void;
  stopReviewGroupB(params: {
    readonly metaDir: string;
    readonly outboxId: string;
    readonly isKill: boolean;
    readonly goalId?: string;
    readonly taskId?: string;
    readonly hasStartedEvent?: boolean;
    readonly deadlineMs?: number;
    readonly deadlineMonoMs?: number;
    readonly allowGracefulLauncherDrainMs?: number;
    /** R19b: default `both`; `base` verifies only the top-level review metaDir (pre-head gate). */
    readonly phases?: "base" | "both";
  }): Promise<{ readonly confirmedGone: boolean }>;
  metaDirForReview(taskId: string, outboxId: string): string;
  /** R21-05: authoritative per-Goal host-run start records (all tasks). */
  enumerateGoalHostStartRecords?(goalId: string): ReadonlyArray<{ readonly taskId: string; readonly outboxId: string }>;
  /**
   * R23-06 / R24-01 (C6-SBX-02a[j], R44b①): authoritative Goal/task start records for ALL sibling Tasks,
   * including ones whose ONLY evidence lives in the authoritative store (zero local host-run files,
   * unmarked processes). `started` marks real start evidence so clearance fails closed before snapshot.
   * `{ status: "ok", starts: [] }` means the store was read and confirmed empty.
   * `{ status: "unreadable" }` means the store was omitted, threw, or could not be read.
   * Callers must retry on unreadable and must not copy, snapshot, or beginSpawn.
   */
  enumerateGoalAuthoritativeTaskStarts?(
    goalId: string,
  ): AuthoritativeTaskStartsRead | Promise<AuthoritativeTaskStartsRead>;
}

export interface AuthoritativeTaskStartRecord {
  readonly taskId: string;
  readonly outboxId: string;
  readonly started: boolean;
}

export type AuthoritativeTaskStartsRead =
  | readonly AuthoritativeTaskStartRecord[]
  | { readonly status: "ok"; readonly starts: readonly AuthoritativeTaskStartRecord[] }
  | { readonly status: "unreadable"; readonly detail?: string };
