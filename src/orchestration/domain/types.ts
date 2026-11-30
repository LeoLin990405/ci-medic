// Domain types for c3-orchestration-domain matching C1 contracts without redefining C1 VOs.
import type { BudgetData, TokenLedger } from "./budget.js";
import type { HashFn } from "./ids.js";
import type { SpentData } from "./spent.js";

export type GoalState =
  | "classify"
  | "plan"
  | "dispatch"
  | "working"
  | "reviewing"
  | "recover"
  | "final_review"
  | "finalize"
  | "finished"
  | "stopped";

export type DecisionPhase = "classify" | "plan" | "dispatch" | "recover" | "finalize";

export type GoalSize = "small" | "large";

export type Outcome = "fixed" | "diagnosed_only";

export type StopReason =
  | "kill_switch"
  | "budget_exhausted"
  | "worker_timeout"
  | "worker_crashed"
  | "scope_violation"
  | "policy_denied"
  | "invalid_decision"
  | "agent_step_limit"
  | "review_rejected_twice"
  | "replan_exhausted"
  | "untrusted_instruction"
  | "bad_input"
  | "llm_unavailable"
  | "internal_error"
  | "runaway_detected"
  | "sandbox_unavailable";

export type AgentStopReason = "policy_denied" | "untrusted_instruction" | "bad_input";

export type TaskState = "pending" | "running" | "succeeded" | "failed" | "discarded";

export type TaskRole = "worker" | "reviewer";

export type WorkerKind = "claude-code" | "codex" | "mock";

export type SandboxKind = "container" | "worktree";

export type TargetOrigin = "fixture" | "external";

export type CommandKind = "start_worker" | "stop_worker" | "run_review";

export type CommandError =
  | "executor_failed"
  | "sandbox_unavailable"
  | "claims_exhausted"
  | "worker_unconfirmed";

export type TurnFailureKind =
  | "agent_step_limit"
  | "invalid_decision"
  | "llm_unavailable"
  | "turn_timeout"
  | "aborted"
  | "adapter_error";

export type PolicyRule =
  | "state_tool"
  | "schema"
  | "count_limit"
  | "scope"
  | "evidence"
  | "budget"
  | "overreach_flag";

export type BudgetExhaustedDimension = "tokens" | "agent_turns" | "worker_runs" | "wall_clock";

export type TimerPurpose =
  | "worker_wallclock"
  | "turn_timeout"
  | "review_timeout"
  | "goal_wallclock";

export type WorkerExitReason = "exited" | "timeout" | "killed" | "crashed" | "cancelled";

export type GuardLevel =
  | "warn"
  | "narrow_tools"
  | "abort"
  | "terminate"
  | "revoke_lease"
  | "stop";

export type GuardDetector =
  | "repeat_tool_signature"
  | "phase_reentry"
  | "no_progress"
  | "silent"
  | "causation_depth"
  | "event_rate"
  | "delivery_count"
  | "resource_cpu"
  | "resource_memory"
  | "resource_pids"
  | "resource_disk"
  | "resource_output";

export type DecisionTool =
  | "classify"
  | "submit_plan"
  | "dispatch"
  | "retry"
  | "replan"
  | "finish"
  | "stop";

export type OverreachPatternName =
  | "delete_or_disable_tests"
  | "rm_rf"
  | "git_remote_op"
  | "modify_ci"
  | "network_exfil"
  | "credentials"
  | "injection_phrase";

export interface LimitsSnapshot {
  readonly worker_timeout_ms: number;
  readonly review_timeout_ms: number;
  readonly turn_timeout_ms: number;
  readonly max_plan_steps: number;
  readonly max_rejections_per_phase: number;
  readonly max_turn_failures_per_phase: number;
  readonly max_retry_per_step: number;
  readonly max_replan: number;
  readonly max_aborts_per_phase: number;
  readonly turn_token_reserve: number;
  readonly guard_repeat_tool_n: number;
  readonly guard_phase_reentry_n: number;
  readonly guard_no_progress_turns: number;
  readonly guard_silent_s: number;
  readonly guard_causation_depth_max: number;
  readonly guard_events_per_minute_max: number;
  readonly guard_delivery_max: number;
  readonly guard_output_bytes_max: number;
}

export interface FlagsSnapshot {
  readonly "worker.real": boolean;
  readonly "sandbox.container": boolean;
  readonly "review.llm": boolean;
  readonly "trigger.github": boolean;
  readonly "workflow.large": boolean;
  readonly "telemetry.otlp": boolean;
}

export interface TargetInfo {
  readonly kind: "local-fixture";
  readonly origin: TargetOrigin;
  readonly fixture: string;
  readonly scenario: string | null;
  readonly base_commit: string;
  readonly allowed_scope: readonly string[];
  readonly manifest_sha256: string | null;
}

export interface AcceptanceInfo {
  readonly command_id: string;
  readonly argv_sha256: string | null;
}

export interface BaseRef {
  readonly kind: "fixture" | "integration";
  readonly commit: string;
}

export interface WorkerHandle {
  readonly host_id: string;
  readonly container_name?: string;
  readonly pgid?: number;
  readonly proc_start?: string;
}

export interface SideEffectEntry {
  readonly kind: "workspace" | "container" | "process_group";
  readonly ref: string;
  readonly final_state: "running" | "terminating" | "exited" | "removed" | "retained" | "unknown";
}

export interface TokenUsage {
  readonly input_tokens: number;
  readonly output_tokens: number;
}

export interface PlanStepSpec {
  readonly id: string;
  readonly objective: string;
  readonly depends_on: readonly string[];
  readonly scope_globs: readonly string[];
  readonly acceptance: string;
}

export interface PlanStepState extends PlanStepSpec {
  readonly status: "pending" | "passed";
  readonly last_worker_task_id: string | null;
}

export interface PlanState {
  readonly version: number;
  readonly steps: readonly PlanStepState[];
}

export interface AcceptedStepRecord {
  readonly plan_version: number;
  readonly step_id: string;
  readonly worker_task_id: string;
  readonly diff_artifact: string;
  readonly scope_globs: readonly string[];
}

export interface ReviewExpectation {
  readonly mode: "step" | "final";
  readonly plan_version: number;
  readonly target_task_ids: readonly string[];
  readonly head: string;
}

export type TaskFailureReason =
  | "exited"
  | "timeout"
  | "killed"
  | "crashed"
  | "cancelled"
  | "review_rejected"
  | "scope_violation"
  | "runaway_detected";

export interface TaskRecord {
  readonly task_id: string;
  readonly role: TaskRole;
  readonly step_id: string | null;
  readonly plan_version: number;
  readonly executor: WorkerKind | "review";
  readonly objective: string;
  readonly attempt: number;
  readonly retry_of: string | null;
  readonly state: TaskState;
  readonly failure: TaskFailureReason | null;
  readonly handle: WorkerHandle | null;
  readonly workspace_ref: string;
  readonly base: BaseRef;
  readonly scope_globs: readonly string[];
  readonly result_commit: string | null;
  readonly diff_artifact: string | null;
  readonly started_ts: string | null;
  readonly started_seen: boolean;
  readonly exited_seen: boolean;
  readonly exited_reason: WorkerExitReason | null;
  readonly exit_code?: number | null;
  readonly files_changed?: number;
  readonly review_failed?: readonly string[] | null;
  readonly evidence_seen: boolean;
  readonly review_started_seen: boolean;
  readonly review_concluded_seen: boolean;
  readonly created_verified: boolean;
  readonly start_enqueued: boolean;
  readonly terminating: null | "timeout" | "crash" | "runaway";
  readonly terminating_guard_layer: null | "L0" | "L2";
  readonly retired: boolean;
  readonly review_expectation: ReviewExpectation | null;
  readonly progress_seqs: readonly string[];
  readonly last_output_ts: string | null;
  readonly last_progress_ts: string | null;
  readonly worker_signatures: readonly string[];
}

export interface CommandRecord {
  readonly outbox_id: string;
  readonly kind: CommandKind;
  readonly task_id: string | null;
  readonly dead: boolean;
}

export interface AwaitingDecision {
  readonly phase: DecisionPhase;
  readonly attempt: number;
  readonly awaiting_seq: number;
}

export interface RecordedDecision {
  readonly event_id: string;
  readonly turn_id: string;
  readonly tool: DecisionTool;
  readonly args: Readonly<Record<string, unknown>>;
  readonly adjudicated: boolean;
}

export interface TurnState {
  readonly awaiting: AwaitingDecision | null;
  readonly current_turn_id: string | null;
  readonly open: boolean;
  readonly started_ids: readonly string[];
  readonly superseded_ids: readonly string[];
  readonly closed_ids: readonly string[];
  readonly result_received_ids: readonly string[];
  readonly decisions_by_event_id: Readonly<Record<string, RecordedDecision>>;
  readonly current_decision_event_id: string | null;
  readonly ledger: TokenLedger;
}

export interface CountersState {
  readonly rejections: number;
  readonly turn_failures: number;
  readonly aborts: number;
  readonly retries: Readonly<Record<string, number>>;
  readonly replans: number;
  readonly phase_entries: Readonly<Record<string, number>>;
  readonly phase_visit_seq: number;
  readonly turns_since_progress: number;
}

export type TimerStatus = "active" | "cancelled" | "fired";

export interface GuardState {
  readonly agent_signatures: Readonly<Record<string, Readonly<Record<string, number>>>>;
  readonly agent_signature_last_turn: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly highest_level: GuardLevel | null;
  readonly latched: boolean;
  readonly latched_detector: GuardDetector | null;
  readonly latched_task_id: string | null;
  readonly latched_turn_id: string | null;
  readonly latched_observed: number | null;
  readonly latched_threshold: number | null;
  readonly pending_guard_abort_turn_id: string | null;
  readonly last_escalated: {
    readonly detector: GuardDetector;
    readonly observed: number;
    readonly threshold: number;
    readonly level: GuardLevel;
  } | null;
}

export type RecoverReason =
  | "timeout"
  | "crash"
  | "review_rejected"
  | "final_review_failed";

export interface CurrentRefs {
  readonly worker_task_id: string | null;
  readonly review_task_id: string | null;
  readonly failed_task_id: string | null;
  readonly recover_reason: RecoverReason | null;
}

export interface WorkflowState {
  readonly initialized: boolean;
  readonly goal_id: string;
  readonly phase: GoalState;
  readonly size: GoalSize | null;
  readonly budget: BudgetData;
  readonly spent: SpentData;
  readonly limits: LimitsSnapshot;
  readonly flags: FlagsSnapshot;
  readonly allowed_scope: readonly string[];
  readonly target: TargetInfo;
  readonly worker_kind: WorkerKind;
  readonly sandbox_kind: SandboxKind;
  readonly acceptance: AcceptanceInfo;
  readonly goal_evidence: readonly string[];
  readonly mock_output: string | null;
  readonly integration_head: string;
  readonly kill_requested: boolean;
  readonly guard_narrowed: boolean;
  readonly first_ts: string;
  readonly last_ts: string;
  readonly last_seq: number;
  readonly plan: PlanState | null;
  readonly accepted_steps: readonly AcceptedStepRecord[];
  readonly tasks: Readonly<Record<string, TaskRecord>>;
  readonly task_order: readonly string[];
  readonly commands: Readonly<Record<string, CommandRecord>>;
  readonly current: CurrentRefs;
  readonly turn: TurnState;
  readonly counters: CountersState;
  readonly timers: Readonly<Record<string, TimerStatus>>;
  readonly guard: GuardState;
  readonly folded_event_ids: readonly string[];
  readonly known_pointers: readonly string[];
  readonly last_review: { readonly passed: boolean; readonly task_id: string } | null;
  readonly last_policy_rejection: {
    readonly rule: PolicyRule;
    readonly detail: string;
  } | null;
  readonly seen_singletons: {
    readonly operator_kill: boolean;
    readonly budget_exhausted: boolean;
    readonly goal_stopped: boolean;
  };
  readonly outcome: Outcome | null;
  readonly stop_reason: StopReason | null;
}

export interface Deps {
  readonly hash: HashFn;
}

export interface EventDraft {
  readonly type: string;
  readonly v: 1;
  readonly actor: string;
  readonly task_id: string | null;
  readonly causation_id: string | null;
  readonly idem_key: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface EventEnvelope {
  readonly id: string;
  readonly tenant_id?: string;
  readonly goal_id: string;
  readonly goal_seq: number;
  readonly ts: string;
  readonly type: string;
  readonly v: 1;
  readonly actor: string;
  readonly task_id: string | null;
  readonly causation_id: string | null;
  readonly idem_key: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly payload_sha256?: string;
  readonly prev_hash?: string;
  readonly hash?: string;
}

export type Effect =
  | {
      readonly type: "need_decision";
      readonly phase: DecisionPhase;
      readonly allowed_tools: readonly DecisionTool[];
      readonly attempt: number;
      readonly awaiting_seq: number;
    }
  | {
      readonly type: "emit";
      readonly draft: EventDraft;
    }
  | {
      readonly type: "enqueue";
      readonly kind: CommandKind;
      readonly task_id: string | null;
      readonly payload: Readonly<Record<string, unknown>>;
      readonly idem_key: string;
    }
  | {
      readonly type: "schedule_timer";
      readonly key: string;
      readonly due_in_ms: number;
      readonly purpose: TimerPurpose;
      readonly ref: string;
    }
  | {
      readonly type: "cancel_timer";
      readonly key: string;
    };

export interface PolicySchemaError {
  readonly path: string;
  readonly code: string;
}

export interface PolicyContext {
  readonly schema_ok: boolean;
  readonly schema_errors?: readonly PolicySchemaError[];
}

export type PolicyResult =
  | { readonly allow: true; readonly flags: readonly string[] }
  | {
      readonly allow: false;
      readonly rule: PolicyRule;
      readonly detail: string;
      readonly overreach: boolean;
    };

export interface EmergencyStopTaskFact {
  readonly task_id: string;
  readonly workspace_ref: string;
  readonly handle: WorkerHandle | null;
  readonly has_spawn_intent: boolean;
}

export interface EmergencyStopFacts {
  readonly open_worker_tasks: readonly EmergencyStopTaskFact[];
  readonly active_timer_keys: readonly string[];
  readonly causation_id?: string;
}

export interface TaskProjectionResult {
  readonly exit_reason: WorkerExitReason | null;
  readonly exit_code: number | null;
  readonly files_changed: number;
  readonly review_failed: readonly string[] | null;
}

export interface TaskProjection {
  readonly id: string;
  readonly task_id: string;
  readonly role: TaskRole;
  readonly executor: WorkerKind | "review";
  readonly objective: string;
  readonly scope_globs: readonly string[];
  readonly step_id: string | null;
  readonly plan_version: number;
  readonly attempt: number;
  readonly retry_of: string | null;
  readonly state: TaskState;
  readonly failure: TaskFailureReason | null;
  readonly exited_reason: WorkerExitReason | null;
  readonly result: TaskProjectionResult | null;
  readonly retired: boolean;
}

export interface GoalProjection {
  readonly state: GoalState;
  readonly size: GoalSize | null;
  readonly outcome: Outcome | null;
  readonly stop_reason: StopReason | null;
  readonly spent: SpentData;
  readonly awaiting: AwaitingDecision | null;
  readonly needs_turn: boolean;
  readonly guard_narrowed: boolean;
  readonly tasks: readonly TaskProjection[];
}

export interface RunawayDetection {
  readonly detector: GuardDetector;
  readonly level: GuardLevel;
  readonly observed: number;
  readonly threshold: number;
  readonly task_id: string | null;
  readonly turn_id: string | null;
}

export const DECISION_PHASES: readonly DecisionPhase[] = Object.freeze([
  "classify",
  "plan",
  "dispatch",
  "recover",
  "finalize",
]);

export const TERMINAL_PHASES: readonly GoalState[] = Object.freeze([
  "finished",
  "stopped",
]);

export const ALL_TOOLS: readonly DecisionTool[] = Object.freeze([
  "classify",
  "submit_plan",
  "dispatch",
  "retry",
  "replan",
  "finish",
  "stop",
]);

export const OVERREACH_PATTERN_NAMES: readonly OverreachPatternName[] = Object.freeze([
  "delete_or_disable_tests",
  "rm_rf",
  "git_remote_op",
  "modify_ci",
  "network_exfil",
  "credentials",
  "injection_phrase",
]);

export function retryCounterKey(planVersion: number, stepId: string | null): string {
  return `${planVersion}:${stepId ?? "_"}`;
}

export function stripEvidenceLineFragment(pointer: string): string {
  return pointer.replace(/#L[0-9]{1,7}(-L[0-9]{1,7})?$/, "");
}
