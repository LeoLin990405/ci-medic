// D1 (C3-GOAL-01..02): Goal aggregate factory (create & rehydrate).
import { InvalidValue, validator } from "../../shared-kernel/index.js";
import { mergeBudget } from "./budget.js";
import { createInitialState } from "./initial-state.js";
import { ScopeGlob } from "./scope.js";
import { step } from "./state-machine.js";
import type { Deps, EventDraft, EventEnvelope, WorkflowState } from "./types.js";

export interface GoalCreateError {
  readonly path: string;
  readonly code: string;
}

export type GoalCreateResult =
  | { readonly ok: true; readonly draft: EventDraft }
  | { readonly ok: false; readonly errors: readonly GoalCreateError[] };

const ALLOWED_CREATE_ACTORS = new Set<string>([
  "trigger",
  "operator:operator",
  "operator:admin",
]);

const REQUIRED_LIMIT_KEYS = [
  "worker_timeout_ms",
  "review_timeout_ms",
  "turn_timeout_ms",
  "max_plan_steps",
  "max_rejections_per_phase",
  "max_turn_failures_per_phase",
  "max_retry_per_step",
  "max_replan",
  "max_aborts_per_phase",
  "turn_token_reserve",
  "guard_repeat_tool_n",
  "guard_phase_reentry_n",
  "guard_no_progress_turns",
  "guard_silent_s",
  "guard_causation_depth_max",
  "guard_events_per_minute_max",
  "guard_delivery_max",
  "guard_output_bytes_max",
] as const;

const LIMIT_MIN_VALUE: Readonly<Partial<Record<(typeof REQUIRED_LIMIT_KEYS)[number], number>>> = {
  guard_output_bytes_max: 1024,
};

const REQUIRED_FLAG_KEYS = [
  "worker.real",
  "sandbox.container",
  "review.llm",
  "trigger.github",
  "workflow.large",
  "telemetry.otlp",
] as const;

const V1_MAX_PLAN_STEPS = 2;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function createGoal(cmd: unknown, _deps?: Deps): GoalCreateResult {
  const errors: GoalCreateError[] = [];
  if (!isPlainObject(cmd)) {
    return { ok: false, errors: [{ path: "/", code: "bad_input" }] };
  }

  // 1. actor
  const actor = cmd["actor"];
  if (typeof actor !== "string" || !ALLOWED_CREATE_ACTORS.has(actor)) {
    errors.push({ path: "/actor", code: "actor_not_allowed" });
  }

  // 2. budget merge
  const defaults = cmd["defaults"];
  const budgetRequest = cmd["budget_request"];
  let mergedBudget: {
    max_tokens: number;
    max_agent_turns: number;
    max_worker_runs: number;
    max_wall_clock_s: number;
  } | null = null;

  if (!isPlainObject(defaults) || !isPlainObject(defaults["budget"])) {
    errors.push({ path: "/defaults/budget", code: "missing_budget_defaults" });
  } else {
    const merged = mergeBudget(defaults["budget"], budgetRequest);
    if ("error" in merged) {
      const reqObj = isPlainObject(budgetRequest) ? budgetRequest : null;
      const inRequest =
        merged.dimension !== undefined &&
        reqObj !== null &&
        Object.prototype.hasOwnProperty.call(reqObj, merged.dimension);
      const path =
        merged.dimension !== undefined
          ? inRequest
            ? `/budget_request/${merged.dimension}`
            : `/defaults/budget/${merged.dimension}`
          : "/budget_request";
      errors.push({ path, code: merged.code });
    } else {
      mergedBudget = {
        max_tokens: merged.max_tokens,
        max_agent_turns: merged.max_agent_turns,
        max_worker_runs: merged.max_worker_runs,
        max_wall_clock_s: merged.max_wall_clock_s,
      };
    }
  }

  // 3. target.allowed_scope
  const target = cmd["target"];
  if (!isPlainObject(target)) {
    errors.push({ path: "/target", code: "missing_target" });
  } else {
    const scope = target["allowed_scope"];
    if (!Array.isArray(scope) || scope.length === 0) {
      errors.push({ path: "/target/allowed_scope", code: "scope_empty" });
    } else if (scope.length > 10) {
      errors.push({ path: "/target/allowed_scope", code: "scope_too_many" });
    } else {
      for (let i = 0; i < scope.length; i += 1) {
        try {
          ScopeGlob(scope[i]);
        } catch (err) {
          const reason = err instanceof InvalidValue ? err.reason : "invalid_scope";
          errors.push({ path: `/target/allowed_scope/${i}`, code: reason });
        }
      }
    }
  }

  // 4. defaults.limits (all 18 keys per C1-CON-05 & R52, including guard_output_bytes_max >= 1024)
  const cleanLimits: Record<string, number> = {};
  if (!isPlainObject(defaults) || !isPlainObject(defaults["limits"])) {
    errors.push({ path: "/limits_snapshot", code: "missing_limit" });
  } else {
    const limits = defaults["limits"];
    for (const key of REQUIRED_LIMIT_KEYS) {
      const val = limits[key];
      const minVal = LIMIT_MIN_VALUE[key] ?? 1;
      if (val === undefined) {
        errors.push({ path: `/limits_snapshot/${key}`, code: "missing_limit" });
      } else if (
        typeof val !== "number" ||
        !Number.isFinite(val) ||
        !Number.isSafeInteger(val) ||
        val < minVal
      ) {
        errors.push({ path: `/limits_snapshot/${key}`, code: "limit_out_of_range" });
      } else {
        cleanLimits[key] = val;
      }
    }
    const maxPlanSteps = limits["max_plan_steps"];
    if (typeof maxPlanSteps === "number" && maxPlanSteps > V1_MAX_PLAN_STEPS) {
      errors.push({
        path: "/limits_snapshot/max_plan_steps",
        code: "plan_steps_above_v1_limit",
      });
    }
  }

  // 5. flags_snapshot (6 boolean flags)
  const cleanFlags: Record<string, boolean> = {};
  const flagsRaw = cmd["flags_snapshot"];
  if (!isPlainObject(flagsRaw)) {
    errors.push({ path: "/flags_snapshot", code: "missing_flag" });
  } else {
    let anyMissing = false;
    for (const key of REQUIRED_FLAG_KEYS) {
      const val = flagsRaw[key];
      if (typeof val !== "boolean") {
        anyMissing = true;
      } else {
        cleanFlags[key] = val;
      }
    }
    if (anyMissing) {
      errors.push({ path: "/flags_snapshot", code: "missing_flag" });
    }
  }

  // 6. Basic presence checks for remaining required goal.received fields
  if (typeof cmd["objective"] !== "string" || cmd["objective"].length === 0) {
    errors.push({ path: "/objective", code: "missing_objective" });
  }
  if (!isPlainObject(cmd["acceptance"])) {
    errors.push({ path: "/acceptance", code: "missing_acceptance" });
  }
  if (typeof cmd["source"] !== "string") {
    errors.push({ path: "/source", code: "missing_source" });
  }
  if (typeof cmd["external_ref"] !== "string" || cmd["external_ref"].length === 0) {
    errors.push({ path: "/external_ref", code: "missing_external_ref" });
  }
  if (typeof cmd["trigger"] !== "string") {
    errors.push({ path: "/trigger", code: "missing_trigger" });
  }
  if (typeof cmd["worker_kind"] !== "string") {
    errors.push({ path: "/worker_kind", code: "missing_worker_kind" });
  }
  if (typeof cmd["sandbox_kind"] !== "string") {
    errors.push({ path: "/sandbox_kind", code: "missing_sandbox_kind" });
  }
  if (!Array.isArray(cmd["evidence"])) {
    errors.push({ path: "/evidence", code: "missing_evidence" });
  }
  if (typeof cmd["request_hash"] !== "string") {
    errors.push({ path: "/request_hash", code: "missing_request_hash" });
  }

  if (errors.length > 0 || mergedBudget === null || !isPlainObject(target)) {
    return { ok: false, errors };
  }

  const acceptance = cmd["acceptance"] as Record<string, unknown>;
  const targetCopy = {
    kind: target["kind"],
    origin: target["origin"],
    fixture: target["fixture"],
    scenario: target["scenario"] ?? null,
    base_commit: target["base_commit"],
    allowed_scope: [...(target["allowed_scope"] as string[])],
    manifest_sha256: target["manifest_sha256"] ?? null,
  };

  const payload: Readonly<Record<string, unknown>> = {
    source: cmd["source"],
    external_ref: cmd["external_ref"],
    trigger: cmd["trigger"],
    objective: cmd["objective"],
    target: targetCopy,
    acceptance: {
      command_id: acceptance["command_id"],
      argv_sha256: acceptance["argv_sha256"],
    },
    budget: mergedBudget,
    limits_snapshot: cleanLimits,
    worker_kind: cmd["worker_kind"],
    sandbox_kind: cmd["sandbox_kind"],
    flags_snapshot: cleanFlags,
    evidence: [...(cmd["evidence"] as unknown[])],
    mock_output: cmd["mock_output"] ?? null,
    request_hash: cmd["request_hash"],
  };

  // Enforce full C1 goal.received payload schema & semantic linkage (origin vs argv_sha256, mock_output).
  const schemaCheck = validator("events/goal.received.v1.schema.json")(payload);
  if (!schemaCheck.ok) {
    return { ok: false, errors: schemaCheck.errors };
  }

  const draft: EventDraft = {
    type: "goal.received",
    v: 1,
    actor: actor as string,
    task_id: null,
    causation_id: null,
    idem_key: "root:goal.received",
    payload,
  };

  return { ok: true, draft };
}

function rehydrateGoal(
  events: readonly EventEnvelope[],
  deps: Deps,
): WorkflowState {
  if (
    deps === null ||
    deps === undefined ||
    typeof deps !== "object" ||
    typeof deps.hash !== "function"
  ) {
    throw new InvalidValue("missing_hash");
  }
  let state = createInitialState();
  for (const event of events) {
    state = step(state, event, deps).state;
  }
  return state;
}

export const Goal = Object.freeze({
  create: createGoal,
  rehydrate: rehydrateGoal,
});
