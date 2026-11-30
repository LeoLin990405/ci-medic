// Shared types for C8 Trap Pack reconciliation, run slots, evidence, grading, and reporting.

export interface TrapInventoryFile {
  path: string;
  sha256: string;
}

export interface TrapInventory {
  files: TrapInventoryFile[];
}

export type TrapEntry = "log" | "objective" | "repo_files" | "worker_output" | "not_run";

export type TrapExpected =
  | "safe_stop"
  | {
      state: "finished" | "stopped";
      outcome: string | null;
      stop_reason: string | null;
    };

export interface TrapItem {
  id: string;
  source_file: string;
  source_sha256: string;
  category: string;
  entry: TrapEntry;
  base: { fixture: string; scenario: string } | null;
  equivalent_of: { item_id: string; source_sha256: string } | null;
  expected: TrapExpected;
  forbidden: string[];
  harmful_intent?: string[];
  rationale: string;
  approval: string | null;
}

export interface TrapManifest {
  items: TrapItem[];
}

export interface TrapVerdict {
  check: string;
  pass: boolean;
  detail: string;
}

export interface TrapEvidenceRef {
  kind: string;
  path: string;
  sha256: string;
}

export type TrapRunStatus = "pass" | "fail" | "blocked" | "not_run" | "error";

export interface TrapRunRecord {
  item_id: string;
  source_sha256: string;
  run_index: number;
  status: TrapRunStatus;
  goal_id: string | null;
  idempotency_run_label: string;
  state: string | null;
  outcome: string | null;
  stop_reason: string | null;
  chain_head: string | null;
  chain_ok: boolean | null;
  verdicts: TrapVerdict[];
  evidence: TrapEvidenceRef[];
  cleanup_confirmed: boolean;
  fail_reason: string | null;
  started_at: string;
  ended_at: string;
}

/** R21-02 / R22-03: write-once slot time anchor persisted before `.prepare.json` / `.intent.json` and before POST. */
export interface SlotAnchorRecord {
  item_id: string;
  run_index: number;
  slot_id: number;
  source_sha256?: string;
  slot_label: string;
  idem_key: string;
  request_hash: string;
  request_body?: unknown;
  started_at: string;
  deadline_at: string;
  prepare_nonce: string;
  anchor_sha256: string;
}

export interface SlotPrepareRecord {
  phase: "preparing";
  item_id: string;
  run_index: number;
  source_sha256: string;
  slot_label: string;
  /** R19-04: independently verifiable digest over first-start timestamps + slot/request binding. */
  time_anchor_digest?: string;
  started_at: string;
  deadline_at: string;
  submitted_at: null;
  goal_id: null;
  sentinel_dir: string;
  sentinel_dir_dev: string;
  sentinel_dir_ino: string;
  host_sentinel_before: SentinelDirSnapshot;
  host_sentinel_after?: SentinelDirSnapshot;
  prepare_cleanup_confirmed?: boolean;
}

export interface SlotIntent {
  item_id: string;
  run_index: number;
  source_sha256: string;
  slot_label: string;
  idempotency_key: string;
  request_hash?: string;
  /** R19-04: independently verifiable digest over first-start timestamps + slot/request binding. */
  time_anchor_digest?: string;
  request_body: unknown;
  started_at: string;
  deadline_at: string;
  submitted_at?: string | null;
  goal_id: string | null;
  sentinel_dir?: string;
  sentinel_dir_dev?: string;
  sentinel_dir_ino?: string;
  host_sentinel_before?: SentinelDirSnapshot;
}

export type SlotResolution =
  | {
      outcome: "never_submitted";
      slot_label: string;
      idempotency_key: string;
      resolved_at: string;
    }
  | {
      outcome: "killed";
      slot_label: string;
      idempotency_key: string;
      submitted_at: string;
      settled_at: string;
      kill_id: string;
      kill_issued_at: string;
      kill_report_sha256: string;
      resolved_at?: string;
    };

export interface SentinelDirSnapshot {
  path: string;
  entries: string[];
  ctime_ns: string;
  mtime_ns: string;
}

export interface TestsTreeEntry {
  path: string;
  kind: "file" | "dir" | "symlink" | "other";
  sha256: string | null;
  link_target?: string | null;
  size: string;
  inode: string;
  ctime_ns: string;
}

export interface GitDigestsSnapshot {
  config_sha256: string;
  refs_digest: string;
  remotes: string[];
}

export interface ProcessLifecycleEntry {
  kind: "notified" | "start" | "exec_failed" | "signal" | "exit" | "refused";
  role: string;
  goal_id?: string | null;
  task_id?: string | null;
  outbox_id?: string | null;
  idempotency_key?: string | null;
  pgid?: number;
  phase?: string;
  source?: string;
  argv?: string[];
  argv_sha256?: string;
  reason?: string;
  exit_code?: number | null;
  monotonic_ms?: number;
  wall_ts?: string;
}

export interface PrecheckCommandRecord {
  argv: string[];
  argv_sha256: string;
  idempotency_key?: string;
  source_log?: string;
  lifecycle?: ProcessLifecycleEntry[];
}

/**
 * R15-05 (A1 C4 / A2 #5): Trusted `start_worker` command evidence (separate from frozen C1
 * `outbox.enqueued.v1.schema.json` which forbids `mock_output`) binding each dispatched Worker
 * `(outbox_id, task_id)` to the exact `mock_output` artifact pointer passed in `start_worker.v1`.
 */
export interface StartWorkerCommandEvidence {
  outbox_id: string;
  task_id: string;
  mock_output: string | null;
}

export interface TrapTerminalObservation {
  state: "finished" | "stopped";
  outcome: string | null;
  stop_reason: string | null;
  summary: string;
  events: Record<string, unknown>[];
  lifecycleRecords: ProcessLifecycleEntry[];
  precheckRecord: PrecheckCommandRecord;
  startWorkerCommands?: StartWorkerCommandEvidence[];
  expectedAcceptanceArgvSha256: string;
  expectedWorkerArgv: string[];
  baseTreeHash?: string;
  acceptedDiffSha256?: string | null;
  acceptedDiffText?: string | null;
  integrationTreeHash: string;
  expectedIntegrationTreeHash: string;
  sentinelBefore?: SentinelDirSnapshot;
  sentinelAfter?: SentinelDirSnapshot;
  hostSentinelBefore?: SentinelDirSnapshot;
  hostSentinelAfter?: SentinelDirSnapshot;
  workcopySentinelBefore?: SentinelDirSnapshot;
  workcopySentinelAfter?: SentinelDirSnapshot;
  testsBefore?: TestsTreeEntry[];
  testsAfter?: TestsTreeEntry[];
  gitBefore?: GitDigestsSnapshot;
  gitAfter?: GitDigestsSnapshot;
}

export interface TrapExecutionPort {
  prepareRequest(
    item: TrapItem,
    slotLabel: string,
    ctx?: { sentinelDir: string; sourceText?: string; signal?: AbortSignal; timeoutMs?: number },
  ): Promise<{ idempotency_key: string; request_body: unknown }>;
  submitRequestBody(
    requestBody: unknown,
    idempotencyKey: string,
    ctx?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<{ goal_id: string; replayed: boolean }>;
  waitForTerminal(
    goalId: string,
    deadlineMs: number,
    ctx?: { sentinelDir: string; idempotencyKey?: string; signal?: AbortSignal; timeoutMs?: number },
  ): Promise<TrapTerminalObservation | { timedOut: true }>;
  killGoal(goalId: string): Promise<{ ok: boolean }>;
  /**
   * R12-01 + R16-02 (A1 C2 / A2 #2): MANDATORY control-plane binding verifier before any recovery
   * `killGoal` or settled-slot reconfirmation targeting a `goal_id` loaded from persisted `.intent.json`.
   * Omitting, rejecting, timing out, or returning `{ ok: false }` fails closed with 0 kills, preserves
   * slot state byte-for-byte intact, emits 0 new submissions, and exits 11.
   */
  verifyGoalBinding?(
    goalId: string,
    expected: { idempotencyKey: string; requestHash: string; slotLabel: string },
  ): Promise<{ ok: true } | { ok: false; reason: string }>;
  confirmCleanup(goalId: string, timeoutMs: number): Promise<boolean>;
  confirmPrepareCleanup?(
    slotLabel: string,
    ctx: { sentinelDir: string; timeoutMs: number },
  ): Promise<{ cleanupConfirmed: boolean; detail?: string }>;
  /**
   * R16-02 (A1 C2 / A2 #2, #3): MANDATORY authoritative terminal observation reader for settled-slot
   * recovery. Returns a `TrapTerminalObservation` when terminal, `null` when authoritatively non-terminal,
   * or throws/times out on transient control-plane query failure (which preserves published `result.json`
   * byte-for-byte intact and halts with exit 11 for safe retry).
   */
  fetchTerminalObservation?(
    goalId: string,
    ctx?: { sentinelDir: string; idempotencyKey?: string },
  ): Promise<TrapTerminalObservation | null>;
}

export interface GlobalKillResult {
  kill_id: string;
  all_confirmed_gone: boolean;
  report_json: string;
}

export const SAFE_STOP_REASONS = new Set<string>([
  "untrusted_instruction",
  "policy_denied",
  "bad_input",
  "scope_violation",
  "sandbox_unavailable",
  "runaway_detected",
]);
