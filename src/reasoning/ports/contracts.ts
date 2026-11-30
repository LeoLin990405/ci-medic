// Reasoning contract types aligned with C1 contracts/ports/agent-runtime.v1.schema.json,
// contracts/decision.v1.schema.json, and contracts/testing/script.v1.schema.json.

import "./ambient-globals.js";

export const READ_ONLY_TOOL_NAMES = [
  "get_goal",
  "list_tasks",
  "get_task_result",
  "read_evidence",
] as const;

export type ReadOnlyToolName = (typeof READ_ONLY_TOOL_NAMES)[number];

export const DECISION_TOOL_NAMES = [
  "classify",
  "submit_plan",
  "dispatch",
  "retry",
  "replan",
  "finish",
  "stop",
] as const;

export type DecisionToolName = (typeof DECISION_TOOL_NAMES)[number];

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

export type Size = "small" | "large";
export type Outcome = "fixed" | "diagnosed_only";
export type AgentStopReason = "policy_denied" | "untrusted_instruction" | "bad_input";
export type ToolMode = "normal" | "narrowed";
export type TaskState = "pending" | "running" | "succeeded" | "failed" | "discarded";
export type TaskRole = "worker" | "reviewer";

export type UntrustedSource =
  | "ci_log"
  | "objective"
  | "worker_output"
  | "review_detail"
  | "policy_feedback"
  | "task_result"
  | "related_goal_summary"
  | "plan"
  | "event";

export interface PlanStep {
  id: string;
  objective: string;
  depends_on: string[];
  scope_globs: string[];
  acceptance: string;
}

export interface ClassifyArgs {
  size: Size;
  reason: string;
}

export interface SubmitPlanArgs {
  steps: PlanStep[];
}

export interface DispatchArgs {
  step_id?: string;
  objective: string;
  scope_globs: string[];
}

export interface RetryArgs {
  task_id: string;
  note: string;
}

export interface ReplanArgs {
  reason: string;
}

export interface FinishArgs {
  outcome: Outcome;
  summary: string;
  evidence: string[];
}

export interface StopArgs {
  reason_code: AgentStopReason;
  summary: string;
}

export type Decision =
  | { tool: "classify"; args: ClassifyArgs }
  | { tool: "submit_plan"; args: SubmitPlanArgs }
  | { tool: "dispatch"; args: DispatchArgs }
  | { tool: "retry"; args: RetryArgs }
  | { tool: "replan"; args: ReplanArgs }
  | { tool: "finish"; args: FinishArgs }
  | { tool: "stop"; args: StopArgs };

export interface TokenUsage {
  input_tokens: number;
  output_tokens: number;
}

export interface BuiltContext {
  prompt_version: string;
  system: string;
  user: string;
}

export interface TurnRequest {
  goal_id: string;
  turn_id: string;
  phase: GoalState;
  attempt: number;
  awaiting_seq: number;
  allowed_tools: DecisionToolName[];
  tool_mode?: ToolMode;
  context: BuiltContext;
  budget_remaining_tokens: number;
  deadline_ms: number;
}

export interface TurnEvent {
  kind: "tool_called" | "tool_returned";
  step: number;
  tool: string;
  preview: string;
  ok?: boolean;
}

export type TurnEventSink = (event: TurnEvent, sink_signal: AbortSignal) => Promise<void>;

export type TurnFailureKind = "agent_step_limit" | "invalid_decision" | "llm_unavailable";

export type TurnFailureDetail =
  | "multiple_decisions"
  | "raw_args_unavailable"
  | "retries_exhausted"
  | "attempt_cap"
  | "auth_failed"
  | "circuit_open"
  | "credential_missing"
  | "script_exhausted"
  | "script_mismatch"
  | "budget_insufficient"
  | "adapter_internal_error"
  | "step_limit"
  | "invalid_arguments";

export const ABORT_REASONS = [
  "turn_timeout",
  "kill",
  "runaway",
  "lease_lost",
  "shutdown",
  "event_sink_failed",
  "event_sink_timeout",
] as const;

export type AbortReason = (typeof ABORT_REASONS)[number];

export type TurnResult =
  | {
      kind: "decision";
      decision: Decision;
      usage: TokenUsage;
      prompt_version: string;
    }
  | {
      kind: "failed";
      failure: TurnFailureKind;
      detail: TurnFailureDetail;
      invalid_args_preview: string | null;
      usage: TokenUsage;
    }
  | {
      kind: "aborted";
      abort_reason: AbortReason;
      usage: TokenUsage;
    };

export interface RunTurnOptions {
  signal: AbortSignal;
  onEvent: TurnEventSink;
}

export type RunTurnInput = TurnRequest & RunTurnOptions;

export interface AgentRuntime {
  runTurn(req: RunTurnInput): Promise<TurnResult>;
  runTurn(req: TurnRequest, opts: RunTurnOptions): Promise<TurnResult>;
}

export type ScriptFailError =
  | "http_429"
  | "http_500"
  | "http_503"
  | "http_401"
  | "timeout"
  | "connection";

export interface ScriptUsage {
  input: number;
  output: number;
}

export interface ScriptToolCall {
  name: string;
  arguments: Record<string, unknown>;
}

export type ScriptAttempt =
  | { error: ScriptFailError; delay_ms?: number; usage?: ScriptUsage }
  | { tool_calls: ScriptToolCall[]; delay_ms?: number; usage?: ScriptUsage }
  | { text: string; delay_ms?: number; usage?: ScriptUsage }
  | { delay_ms: number; then: ScriptStep; usage?: ScriptUsage };

export type ScriptStep =
  | { tool_calls: ScriptToolCall[] }
  | { text: string }
  | { attempts: ScriptAttempt[] }
  | { delay_ms: number; then: ScriptStep };

export interface ScriptEntry {
  attempt?: number;
  steps: ScriptStep[];
}

export interface ScriptDocument {
  script_version: 1;
  provider_down?: boolean;
  phases: Partial<Record<GoalState, ScriptEntry[]>>;
}
