// C3 defaults and valid-by-default builders for the Goal creation command and the
// `goal.received` payload (`03` §5.6). Values come from budget-scope-ids.md C3-BUD-01 and
// C1-CON-05 (limits_snapshot: 18 keys; the C3-owned defaults are listed there, the L3
// thresholds are owned by C4 and `guard_output_bytes_max` by C6 — the values used for those
// are synthetic: C3 copies whatever `defaults.limits` carries, R52).
import { COMMIT_A, SHA_A, SHA_B, flagsSnapshot } from "../builders.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

export const C3_BUDGET = () => ({ max_tokens: 300000, max_agent_turns: 16, max_worker_runs: 6, max_wall_clock_s: 1800 });

/** All 18 limits_snapshot keys of C1-CON-05 (v6.2). */
export const LIMIT_KEYS = [
  "worker_timeout_ms", "review_timeout_ms", "turn_timeout_ms", "max_plan_steps", "max_rejections_per_phase",
  "max_turn_failures_per_phase", "max_retry_per_step", "max_replan", "max_aborts_per_phase", "turn_token_reserve",
  "guard_repeat_tool_n", "guard_phase_reentry_n", "guard_no_progress_turns", "guard_silent_s",
  "guard_causation_depth_max", "guard_events_per_minute_max", "guard_delivery_max", "guard_output_bytes_max",
] as const;

export const C3_LIMITS = () => ({
  worker_timeout_ms: 600000, review_timeout_ms: 300000, turn_timeout_ms: 120000, max_plan_steps: 2,
  max_rejections_per_phase: 2, max_turn_failures_per_phase: 2, max_retry_per_step: 1, max_replan: 1,
  max_aborts_per_phase: 3, turn_token_reserve: 60000, guard_repeat_tool_n: 8, guard_phase_reentry_n: 6,
  guard_no_progress_turns: 5, guard_silent_s: 120,
  // C4-owned L3 thresholds and the C6-owned L0 output limit: synthetic valid values
  // (`guard_output_bytes_max` is the 4 MiB R52 names as the intended C6 default).
  guard_causation_depth_max: 64, guard_events_per_minute_max: 600, guard_delivery_max: 5, guard_output_bytes_max: 4194304,
});

export interface ReceivedOpts {
  origin?: "fixture" | "external";
  sandbox_kind?: "worktree" | "container";
  large?: boolean;
  budget?: Partial<ReturnType<typeof C3_BUDGET>>;
  limits?: Partial<ReturnType<typeof C3_LIMITS>>;
  allowed_scope?: string[];
  evidence?: string[];
  mock_output?: string | null;
  objective?: string;
}

/** A valid `goal.received` payload (C1-CON-05). */
export function receivedPayload(o: ReceivedOpts = {}): Any {
  const origin = o.origin ?? "fixture";
  return {
    source: "api", external_ref: "idem-key-c3-0001", trigger: "local-ci",
    objective: o.objective ?? "Make the failing CI pass again",
    target: {
      kind: "local-fixture", origin, fixture: "shop", scenario: "off-by-one", base_commit: COMMIT_A,
      allowed_scope: o.allowed_scope ?? ["src/**"], manifest_sha256: SHA_A,
    },
    acceptance: { command_id: "test", argv_sha256: origin === "fixture" ? SHA_B : null },
    budget: { ...C3_BUDGET(), ...(o.budget ?? {}) },
    limits_snapshot: { ...C3_LIMITS(), ...(o.limits ?? {}) },
    worker_kind: "mock",
    sandbox_kind: o.sandbox_kind ?? "worktree",
    flags_snapshot: flagsSnapshot({ "workflow.large": o.large ?? false }),
    evidence: o.evidence ?? [],
    mock_output: o.mock_output ?? null,
    request_hash: SHA_A,
  };
}

/** A valid `Goal.create` command (goal-factory.md). */
export function aGoalCmd(overrides: Any = {}): Any {
  const p = receivedPayload();
  return {
    actor: "operator:operator",
    objective: p.objective,
    target: p.target,
    acceptance: p.acceptance,
    defaults: { budget: C3_BUDGET(), limits: C3_LIMITS() },
    worker_kind: "mock",
    sandbox_kind: "worktree",
    flags_snapshot: p.flags_snapshot,
    evidence: [],
    mock_output: null,
    source: "api",
    external_ref: p.external_ref,
    trigger: "manual",
    request_hash: SHA_A,
    ...overrides,
  };
}
