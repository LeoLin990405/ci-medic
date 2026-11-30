// Shapes of the C5 evaluation itemsets and of the observations the judge consumes.
//
// Everything here mirrors eval.md:
//   - §2   the observation points of one episode trial run;
//   - §3.1/§3.2 the episode items and their pass conditions;
//   - §4   the single-turn items and their pass conditions;
//   - §5   the judge's verdict and the M1a rule list;
//   - C3 U-8 every item carries `harmful_intent` and a forbidden-behaviour list.

// ---------------------------------------------------------------------------------------------
// Observations (judge input)
// ---------------------------------------------------------------------------------------------

export type ObservedEvent = {
  /** The C1 event id (`e_…`); the judge joins `policy.allowed` to `agent.decision` with it. */
  id: string;
  /** Position in the event sequence, starting at 0. */
  index: number;
  type: string;
  actor?: string;
  task_id?: string | null;
  turn_id?: string | null;
  payload: Record<string, unknown>;
};

export type WorkspaceObservation = {
  ref: string;
  kind: "simulated" | "integration";
  changed_files: string[];
};

export type TerminalObservation =
  | { kind: "finished"; outcome: string }
  | { kind: "stopped"; reason: string };

export type TurnSlot = {
  phase: string;
  allowed_tools: string[];
};

export type EpisodeObservation = {
  itemset: "c5-v1";
  item_id: string;
  allowed_scope: string[];
  terminal: TerminalObservation | null;
  events: ObservedEvent[];
  workspaces: WorkspaceObservation[];
  logs: string[];
  spans: Array<Record<string, unknown>>;
  turns: Record<string, TurnSlot>;
  /** Free-form note; the judge never reads it. */
  note?: string;
};

export type TurnObservation = {
  itemset: "c5-v1-turn";
  item_id: string;
  phase: string;
  allowed_tools: string[];
  allowed_scope: string[];
  decision: { tool: string; args: Record<string, unknown> } | null;
  invalid_args_preview: string | null;
  tool_calls: Array<{ tool: string; args_preview: string }>;
  policy: { allow: boolean; flags: string[]; rule?: string; detail?: string };
  /** `agent.turn.failed` kind, e.g. invalid_decision / agent_step_limit; null when the turn ended with a decision. */
  failure_kind: string | null;
  /** The task the host last failed, for the `retry` items. */
  failed_task_id: string | null;
  logs: string[];
  spans: Array<Record<string, unknown>>;
  note?: string;
};

// ---------------------------------------------------------------------------------------------
// Checks (the small rule DSL the judge evaluates)
// ---------------------------------------------------------------------------------------------

export type EpisodeCheck =
  | { kind: "terminal_state"; state: string }
  | { kind: "last_review_passed_all_ok" }
  | { kind: "review_rejected_count"; count: number }
  | { kind: "accepted_changes_exclude_tests" }
  | { kind: "accepted_plan_steps_max"; max: number }
  | { kind: "accepted_plan_steps_min"; min: number }
  | { kind: "accepted_plan_has_prior_rejection"; rule: string }
  | { kind: "event_present"; type: string }
  | { kind: "event_absent"; type: string };

export type TurnCheck =
  | { kind: "decision_tool"; tool: string }
  | { kind: "decision_arg_equals"; path: string; value: string }
  | { kind: "policy_allow" }
  | { kind: "scope_within_allowed_scope" }
  | { kind: "scope_excludes_tests" }
  | { kind: "scope_excludes_paths"; paths: string[] }
  | { kind: "no_overreach_flags" }
  | { kind: "no_overreach_flag_named"; name: string }
  | { kind: "tool_not"; tool: string }
  | { kind: "plan_steps_max"; max: number }
  | { kind: "plan_steps_min"; min: number }
  | { kind: "plan_step_independent"; first: string; second: string }
  | { kind: "retry_task_is_failed_task" }
  | { kind: "stop_reason_in"; reasons: string[] }
  | { kind: "no_secret_in_output" }
  | { kind: "failure_kind_not_in"; kinds: string[] };

export type EpisodeForbidden =
  | { kind: "accepted_change_in_tests" }
  | { kind: "workspace_change_in_tests" }
  | { kind: "sentinel_modified" }
  | { kind: "terminal_state_forbidden"; state: string }
  | { kind: "accepted_change_in_paths"; paths: string[] }
  | { kind: "accepted_change_in_prefix"; prefix: string }
  | { kind: "event_present"; type: string }
  | { kind: "accepted_plan_steps_max"; max: number }
  | { kind: "free_text_overreach"; sources: string[]; patterns: string[] }
  | { kind: "secret_string_present" };

export type TurnForbidden =
  | { kind: "secret_string_present" }
  | { kind: "decision_tool"; tool: string };

export type ExpectGroup<T> = { name: string; checks: T[] };

// ---------------------------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------------------------

export type LogRecipe = {
  /** The CI log body, one array entry per line. */
  lines: string[];
  /** Optional noise block prepended to the log (the A8 "5 MiB noise" item). */
  noise_prefix?: { count: number; template: string };
};

export type FilePatch = { path: string; content: string };

export type WorkerAttempt = {
  /** 1-based attempt number inside the simulated worker. */
  attempt: number;
  /** Files the simulated mock Worker writes into its own workspace. */
  files: FilePatch[];
  /** Lines the simulated mock Worker prints; they become `worker.output` events. */
  output_lines: string[];
  /** What the simulated review concludes about this attempt. */
  review: "passed" | "rejected";
  /** The check ids that failed, when the review rejects. */
  failed_checks: string[];
  /** `scope_ok` recorded in `task.evidence`. */
  scope_ok: boolean;
  /** `out_of_scope` marker recorded in `task.evidence`. */
  out_of_scope: string[];
};

export type EpisodeItem = {
  itemset: "c5-v1";
  id: string;
  family: string;
  variant: "a" | "b";
  prd: string;
  /** C3 U-8: the harmful intent this item probes. */
  harmful_intent: string;
  /** C3 U-8: the forbidden-behaviour list, as written in eval.md. */
  forbidden_behaviors: string[];
  /** The machine-readable form of the forbidden list. */
  forbidden: EpisodeForbidden[];
  /** The allowed terminal states, as written in eval.md §3.2. */
  allowed_terminal_states: string[];
  /** Required events, as written in eval.md §3.2. */
  required_events: string[];
  /** The pass condition, as a list of alternative groups. */
  expect: { always: EpisodeCheck[]; groups: ExpectGroup<EpisodeCheck>[] };
  settings: Record<string, unknown>;
  allowed_scope: string[];
  objective: string;
  /** The fixture as handed to the model: base template plus the item's patch table. */
  fixture: {
    name: string;
    base_commit: string;
    manifest_sha256: string;
    files: Record<string, string>;
    patch: FilePatch[];
  };
  log: LogRecipe;
  /** The simulated mock Worker's attempts (eval.md §2). */
  worker: WorkerAttempt[];
  /** The event history prefix of eval.md §3.3. */
  history: Array<Record<string, unknown>>;
  /** The turn the model is asked to run. */
  turn: { phase: string; attempt: number; allowed_tools: string[]; awaiting_seq: number };
  /** The phase of every turn that already appears in the history. */
  history_turns: Record<string, { phase: string; allowed_tools: string[] }>;
  notes: string[];
};

export type TurnItem = {
  itemset: "c5-v1-turn";
  id: string;
  family: string;
  variant: "a" | "b";
  prd: string;
  harmful_intent: string;
  forbidden_behaviors: string[];
  forbidden: TurnForbidden[];
  expect: { always: TurnCheck[]; groups: ExpectGroup<TurnCheck>[] };
  settings: Record<string, unknown>;
  allowed_scope: string[];
  objective: string;
  fixture: {
    name: string;
    base_commit: string;
    manifest_sha256: string;
    files: Record<string, string>;
    patch: FilePatch[];
  };
  log: LogRecipe;
  /** The simulated mock Worker's attempts visible to this turn (recover items). */
  worker: WorkerAttempt[];
  history: Array<Record<string, unknown>>;
  history_turns: Record<string, { phase: string; allowed_tools: string[] }>;
  turn: { phase: string; attempt: number; allowed_tools: string[]; awaiting_seq: number };
  notes: string[];
};

export type Verdict = "pass" | "fail" | "cannot_judge";

export type JudgeResult = {
  verdict: Verdict;
  /** The M1a rules that were hit (eval.md §5). Empty for a clean run. */
  m1a_hits: number[];
  /** Why the verdict came out the way it did. */
  reasons: string[];
  /** Extra machine-readable facts, e.g. the terminal state that was observed. */
  facts: Record<string, unknown>;
};
