// ExecutionRuntimePort & ActiveHandleRegistry (leaf port module; zero adapter imports).
import type { EventDraft } from "./executor-context.js";
import type { SnapshotEntry } from "./vcs.js";
import type { WorkerHandle } from "./worker-runner.js";

export interface PendingOutputL0Violation {
  readonly resource: "cpu" | "memory" | "pids" | "disk" | "output";
  readonly observed: number;
  readonly threshold: number;
}

export interface PendingOutputRecord {
  readonly batches: readonly (readonly EventDraft[])[];
  readonly streamBytesBase64?: string;
  readonly artifactStored: boolean;
  readonly artifactExpected?: boolean;
  readonly streamMissingReason?: string;
  readonly batchesMissingReason?: string;
  readonly l0Violation?: PendingOutputL0Violation;
  readonly exitReason?: "exited" | "crashed" | "killed" | "timeout" | "cancelled";
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly exitDetail?: string;
  readonly durationMs?: number;
  readonly generation?: number;
  readonly unpersistedNewerGen?: number;
}

export type SupervisorL0BreachReadResult =
  | { readonly status: "none" }
  | { readonly status: "armed" }
  | { readonly status: "breach_pending"; readonly resource?: string }
  | { readonly status: "missing" }
  | { readonly status: "ok"; readonly violation: PendingOutputL0Violation }
  | { readonly status: "corrupt"; readonly detail: string };

export interface PidRecord {
  readonly pgid_B: number;
  readonly leader_pid: number;
  readonly leader_start: string;
  readonly outbox_id: string;
  readonly custody_armed?: boolean;
  readonly l0_breach_reserved?: boolean;
  readonly write_confinement?: "seatbelt" | "none";
}

export interface LauncherRecord {
  readonly launcher_pid: number;
  readonly launcher_start: string;
  readonly pgid_A: number;
  readonly outbox_id: string;
  readonly write_confinement?: "seatbelt" | "none";
}

export interface TrackedDescendantRecord {
  readonly pid: number;
  readonly start_time: string;
  readonly pgid?: number;
}

export interface ReadTrackedDescendantsOptions {
  readonly outboxId?: string;
  readonly custodyHmacKey?: string;
  readonly expectedRootPid?: number;
  readonly requireLedger?: boolean;
  readonly requireDrained?: boolean;
  readonly writeConfinement?: "seatbelt" | "none";
  readonly probeSeatbeltFn?: () => "seatbelt" | "none";
}

export interface HostRunStateRecord {
  readonly v: 1;
  readonly outbox_id: string;
  readonly goal_id: string;
  readonly task_id: string;
  readonly role: "worker" | "review" | "precheck";
  readonly meta_dir: string;
  readonly write_confinement: "seatbelt" | "none";
  readonly key_source: "memory" | "disk";
  readonly trust_disk_ledger: boolean;
  readonly host_seal_hmac?: string;
  readonly custody_required: boolean;
  readonly released: boolean;
  readonly released_at?: string;
  readonly launcher_pid?: number;
  readonly launcher_start?: string;
  readonly pgid_A?: number;
  readonly pgid_B?: number;
  readonly leader_pid?: number;
  readonly leader_start?: string;
  readonly l0_state?: "armed" | "breach_pending" | "breached" | "clean";
  readonly l0_breach_unresolved?: boolean;
  /** Latched when the leader exit audit was not durably recorded. Restart must not release again. */
  readonly lifecycle_audit_missing?: boolean;
  /** Set before release and cleared only by a verifiable exited frame. */
  readonly exit_audit_pending?: boolean;
}

export type HostRunStateReadResult =
  | { readonly status: "missing" }
  | { readonly status: "ok"; readonly record: HostRunStateRecord }
  | { readonly status: "corrupt"; readonly detail: string };

export interface TrackedDescendantsSnapshot {
  readonly entries: readonly TrackedDescendantRecord[];
  readonly trackErr?: boolean;
  readonly corrupt?: boolean;
  readonly structuralCorrupt?: boolean;
  readonly undrained?: boolean;
  readonly drained?: boolean;
  readonly missing?: boolean;
  readonly unauthenticated?: boolean;
  readonly keySource?: "memory" | "disk" | "explicit";
  readonly diskSealVerified?: boolean;
}

export type RecordReadResult<T> =
  | { readonly status: "missing" }
  | { readonly status: "ok"; readonly record: T }
  | { readonly status: "corrupt" };

export type PendingOutputReadResult =
  | { readonly status: "missing"; readonly reservedSlotsPresent?: boolean }
  | { readonly status: "ok"; readonly record: PendingOutputRecord }
  | { readonly status: "corrupt"; readonly detail: string }
  | { readonly status: "unreadable"; readonly detail: string };

export interface TranslatedLineLike {
  readonly lineNo: number;
  readonly stream: "stdout" | "stderr";
  readonly text: string;
  readonly truncated: boolean;
  readonly toolSignature: string | null;
}

export interface OutputTranslatorLike {
  push(stream: "stdout" | "stderr", chunk: Uint8Array): {
    readonly lines: TranslatedLineLike[];
    readonly limitExceeded: boolean;
    readonly observed?: number;
    readonly threshold?: number;
  };
  finish(options?: { readonly truncated?: boolean }): {
    readonly lines: TranslatedLineLike[];
    readonly streamBytes: Uint8Array;
    readonly totalLines: number;
    readonly limitExceeded: boolean;
  };
}

export interface SnapshotEvaluationResult {
  readonly scopeOk: boolean;
  readonly outOfScope: string[];
  readonly entries: SnapshotEntry[];
}

export type ReleaseAuthState =
  | { readonly status: "present" }
  | { readonly status: "missing" }
  | { readonly status: "unreadable"; readonly detail: string };

export type ReviewTestGlobsState =
  | { readonly status: "ok"; readonly testGlobs: readonly string[] }
  | { readonly status: "missing" }
  | { readonly status: "corrupt"; readonly detail: string };

export interface ExecutionRuntimePort {
  writeReleaseAuth(metaDir: string, run: "worker" | "base" | "head", authorizedAt: string): void;
  hasReleaseAuth(metaDir: string): boolean;
  readReleaseAuthState?(metaDir: string): ReleaseAuthState;
  writeReviewTestGlobs?(metaDir: string, testGlobs: readonly string[]): void;
  readReviewTestGlobsState?(metaDir: string): ReviewTestGlobsState;
  readWorkerPid(metaDir: string): PidRecord | null;
  readReviewPid?(metaDir: string): PidRecord | null;
  readWorkerPidState?(metaDir: string): RecordReadResult<PidRecord>;
  readReviewPidState?(metaDir: string): RecordReadResult<PidRecord>;
  readLauncherRecordState?(metaDir: string): RecordReadResult<LauncherRecord>;
  readTrackedDescendants?(metaDir: string, opts?: ReadTrackedDescendantsOptions): TrackedDescendantsSnapshot;
  readHostRunState?(outboxId: string): HostRunStateReadResult;
  markHostL0Unresolved?(outboxId: string, state?: "armed" | "breach_pending" | "breached"): void;
  /** Persist that this outbox's lifecycle exit audit was lost. Latches even when no host-run record exists. */
  markLifecycleAuditMissing?(outboxId: string): void;
  /** True when a missing exit audit was persisted. Unreadable marker fails closed (true). */
  readLifecycleAuditMissing?(outboxId: string): boolean;
  /**
   * R28-05: if durable launcher lifecycle exit evidence for outboxId is already on disk,
   * clear exit_audit_pending and return true. Otherwise leave state unchanged and return false.
   */
  reconcileExitAuditPending?(goalId: string, outboxId: string): boolean;
  hasLifecycleNotifiedOrStart?(goalId: string, outboxId: string, phase?: "base" | "head"): boolean;
  reviewHeadCustodyObligationPresent?(
    reviewMetaDir: string,
    outboxId: string,
    evidence?: {
      readonly headLifecycleNotified?: boolean;
      readonly headLifecycleStart?: boolean;
      readonly headReleaseAuthorized?: boolean;
    },
  ): boolean;
  hasMetaDir?(metaDir: string): boolean;
  hasLauncherRecord(metaDir: string): boolean;
  reservePendingOutput?(metaDir: string, opts?: { readonly maxOutputBytes?: number }): void;
  verifyPendingOutputReserved?(metaDir: string, opts?: { readonly maxOutputBytes?: number }): boolean;
  savePendingOutput?(metaDir: string, record: PendingOutputRecord): void;
  readPendingOutput?(metaDir: string): PendingOutputRecord | null;
  readPendingOutputState?(metaDir: string): PendingOutputReadResult;
  readSupervisorL0BreachState?(metaDir: string, expectedOutboxId?: string): SupervisorL0BreachReadResult;
  clearPendingOutput?(metaDir: string): void;
  recordSignalLifecycle?(params: {
    readonly role: "worker" | "review" | "precheck";
    readonly goalId: string;
    readonly taskId: string;
    readonly outboxId: string;
    readonly pgid: number;
    readonly signal: "SIGTERM" | "SIGKILL";
    readonly phase?: "base" | "head";
    readonly monotonicMs?: number;
    readonly wallTs?: string;
  }): void | Promise<void>;
  /**
   * R30-01: synchronously persist a signal-audit row that the bounded stop path could not flush
   * asynchronously before its deadline (durable out-of-band audit debt).
   */
  recordSignalLifecycleDebt?(params: {
    readonly role: "worker" | "review" | "precheck";
    readonly goalId: string;
    readonly taskId: string;
    readonly outboxId: string;
    readonly pgid: number;
    readonly signal: "SIGTERM" | "SIGKILL";
    readonly phase?: "base" | "head";
    readonly monotonicMs?: number;
    readonly wallTs?: string;
  }): void;
  writeReadOnlyMockOutput(metaDir: string, bytes: Uint8Array): string;
  createTranslator(opts?: { knownSecrets?: readonly string[]; maxLines?: number; maxOutputBytes?: number }): OutputTranslatorLike;
  evaluateSnapshot(params: {
    integrationRepoDir: string;
    baseCommit: string;
    treeDir: string;
    taskScopeGlobs: readonly string[];
    allowedScopeGlobs: readonly string[];
    knownSecrets?: readonly string[];
  }): Promise<SnapshotEvaluationResult>;
  countChangedFiles?(params: {
    integrationRepoDir: string;
    baseCommit: string;
    treeDir: string;
  }): Promise<number> | number;
  integrationRepoDirForGoal(goalId: string): string;
  // R19-05 (A1 #4 / C6-INT-01, C6-TR-01, D-11): true only when `<dataDir>/repos/<goalId>.git`
  // already contains a verified commit (the optional base commit, otherwise HEAD). A bare directory
  // left by an interrupted init is not ready, so the next start initializes it again.
  hasIntegrationRepo?(goalId: string, baseCommit?: string): boolean;
  metaDirForTask(taskId: string, outboxId: string): string;
  metaDirForReview?(taskId: string, outboxId: string): string;
}

export interface ActiveHandleRegistry {
  set(taskId: string, outboxId: string, handle: WorkerHandle): void;
  get(taskId: string): { readonly outboxId: string; readonly handle: WorkerHandle } | undefined;
  delete(taskId: string, outboxId: string): void;
}

export function createActiveHandleRegistry(): ActiveHandleRegistry {
  const map = new Map<string, { readonly outboxId: string; readonly handle: WorkerHandle }>();
  return {
    set(taskId, outboxId, handle) {
      map.set(taskId, { outboxId, handle });
    },
    get(taskId) {
      return map.get(taskId);
    },
    delete(taskId, outboxId) {
      const existing = map.get(taskId);
      if (existing && existing.outboxId === outboxId) {
        map.delete(taskId);
      }
    },
  };
}
