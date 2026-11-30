// D6 (C3-POL-00..09): Total Policy rule table with strict precedence.
import { InvalidValue } from "../../shared-kernel/index.js";
import { allowedTools, effectiveMaxReplan } from "./allowed-tools.js";
import { hasFoldedEventId } from "./folded-events.js";
import { scanDecisionOverreach } from "./overreach.js";
import { ScopeGlob, isGlobContainedInAllowed } from "./scope.js";
import type { ScopeGlobValue } from "./scope.js";
import {
  ALL_TOOLS,
  retryCounterKey,
  stripEvidenceLineFragment,
} from "./types.js";
import type {
  DecisionTool,
  OverreachPatternName,
  PolicyContext,
  PolicyResult,
  PolicyRule,
  WorkflowState,
} from "./types.js";
import { truncateUtf8Bytes } from "./utf8.js";

const V1_MAX_PLAN_STEPS = 2;
const MAX_DETAIL_BYTES = 2048;
const MAX_VALUE_BYTES = 200;
const TOOL_SET = new Set<string>(ALL_TOOLS);
const OVERREACH_DENIED_TOOLS = new Set<DecisionTool>(["dispatch", "submit_plan", "retry"]);

function formatDetail(code: string, pointer?: string, value?: string): string {
  let out = code;
  if (pointer !== undefined && pointer.length > 0) {
    out += ` at ${pointer}`;
  }
  if (value !== undefined && value.length > 0) {
    out += `: ${truncateUtf8Bytes(value, MAX_VALUE_BYTES)}`;
  }
  return truncateUtf8Bytes(out, MAX_DETAIL_BYTES);
}

interface ParsedDecision {
  readonly tool: DecisionTool;
  readonly args: Readonly<Record<string, unknown>>;
}

type RuleOutcome = { readonly rule: PolicyRule; readonly detail: string } | null;

type PolicyRuleFn = (
  state: WorkflowState,
  decision: ParsedDecision,
  ctx: PolicyContext,
  overreach: readonly OverreachPatternName[],
) => RuleOutcome;

function parseDecisionStructure(raw: unknown): ParsedDecision | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const tool = obj["tool"];
  const args = obj["args"];
  if (typeof tool !== "string" || !TOOL_SET.has(tool)) return null;
  if (args === null || typeof args !== "object" || Array.isArray(args)) return null;
  return {
    tool: tool as DecisionTool,
    args: args as Readonly<Record<string, unknown>>,
  };
}

function checkStateTool(
  state: WorkflowState,
  decision: ParsedDecision,
): RuleOutcome {
  const allowed = allowedTools(state);
  if (!allowed.includes(decision.tool)) {
    return {
      rule: "state_tool",
      detail: formatDetail("tool_not_allowed", "/tool", decision.tool),
    };
  }
  return null;
}

function checkSchema(
  _state: WorkflowState,
  _decision: ParsedDecision,
  ctx: PolicyContext,
): RuleOutcome {
  if (ctx.schema_ok) return null;
  const errs = ctx.schema_errors;
  if (!Array.isArray(errs) || errs.length === 0) {
    return { rule: "schema", detail: formatDetail("schema_invalid") };
  }
  const validErrs = errs.filter(
    (e): e is { path: string; code: string } =>
      Boolean(e) && typeof e.path === "string" && typeof e.code === "string",
  );
  if (validErrs.length === 0) {
    return { rule: "schema", detail: formatDetail("schema_invalid") };
  }
  const first = validErrs[0];
  if (validErrs.length === 1 && first !== undefined) {
    return {
      rule: "schema",
      detail: formatDetail("schema_invalid", first.path, first.code),
    };
  }
  const joined = validErrs.map((e) => `${e.path} (${e.code})`).join("; ");
  return { rule: "schema", detail: formatDetail("schema_invalid", undefined, joined) };
}

function hasDependencyCycle(
  stepIds: readonly string[],
  depsById: ReadonlyMap<string, readonly string[]>,
): boolean {
  // 0 = unvisited, 1 = visiting, 2 = visited
  const color = new Map<string, number>();
  for (const id of stepIds) color.set(id, 0);

  function dfs(id: string): boolean {
    color.set(id, 1);
    const deps = depsById.get(id) ?? [];
    for (const dep of deps) {
      const c = color.get(dep) ?? 0;
      if (c === 1) return true;
      if (c === 0 && dfs(dep)) return true;
    }
    color.set(id, 2);
    return false;
  }

  for (const id of stepIds) {
    if (color.get(id) === 0 && dfs(id)) return true;
  }
  return false;
}

function checkSubmitPlanCountLimit(
  state: WorkflowState,
  args: Readonly<Record<string, unknown>>,
): RuleOutcome {
  const stepsRaw = args["steps"];
  if (!Array.isArray(stepsRaw)) {
    return { rule: "schema", detail: formatDetail("malformed", "/args/steps") };
  }
  const maxSteps = Math.min(state.limits.max_plan_steps, V1_MAX_PLAN_STEPS);
  // 1. plan_too_long
  if (stepsRaw.length > maxSteps) {
    return {
      rule: "count_limit",
      detail: formatDetail("plan_too_long", "/args/steps", String(stepsRaw.length)),
    };
  }
  if (stepsRaw.length === 0) {
    return {
      rule: "count_limit",
      detail: formatDetail("plan_no_root", "/args/steps"),
    };
  }

  // 2. plan_duplicate_id
  const stepIds: string[] = [];
  const idSet = new Set<string>();
  const depsById = new Map<string, readonly string[]>();

  for (let i = 0; i < stepsRaw.length; i += 1) {
    const step = stepsRaw[i];
    if (step === null || typeof step !== "object" || Array.isArray(step)) {
      return { rule: "schema", detail: formatDetail("malformed", `/args/steps/${i}`) };
    }
    const id = (step as Record<string, unknown>)["id"];
    if (typeof id !== "string" || id.length === 0) {
      return { rule: "schema", detail: formatDetail("malformed", `/args/steps/${i}/id`) };
    }
    if (idSet.has(id)) {
      return {
        rule: "count_limit",
        detail: formatDetail("plan_duplicate_id", `/args/steps/${i}/id`, id),
      };
    }
    idSet.add(id);
    stepIds.push(id);
  }

  // 3. plan_unknown_dependency (outside plan or self-dependency)
  for (let i = 0; i < stepsRaw.length; i += 1) {
    const step = stepsRaw[i] as Record<string, unknown>;
    const id = step["id"] as string;
    const depsRaw = step["depends_on"];
    if (!Array.isArray(depsRaw)) {
      return { rule: "schema", detail: formatDetail("malformed", `/args/steps/${i}/depends_on`) };
    }
    const deps: string[] = [];
    for (let j = 0; j < depsRaw.length; j += 1) {
      const dep = depsRaw[j];
      if (typeof dep !== "string" || dep === id || !idSet.has(dep)) {
        return {
          rule: "count_limit",
          detail: formatDetail(
            "plan_unknown_dependency",
            `/args/steps/${i}/depends_on/${j}`,
            String(dep),
          ),
        };
      }
      deps.push(dep);
    }
    depsById.set(id, deps);
  }

  // 4. plan_cycle (checked BEFORE plan_no_root per C3-POL-04)
  if (hasDependencyCycle(stepIds, depsById)) {
    return {
      rule: "count_limit",
      detail: formatDetail("plan_cycle", "/args/steps"),
    };
  }

  // 5. plan_no_root (defensive)
  let hasRoot = false;
  for (const id of stepIds) {
    if ((depsById.get(id)?.length ?? 0) === 0) {
      hasRoot = true;
      break;
    }
  }
  if (!hasRoot) {
    return {
      rule: "count_limit",
      detail: formatDetail("plan_no_root", "/args/steps"),
    };
  }

  // 6. plan_scope_too_wide (union of new plan steps + previously accepted steps' globs <= 10)
  const distinctGlobs = new Set<string>();
  for (const accepted of state.accepted_steps) {
    for (const g of accepted.scope_globs) {
      distinctGlobs.add(g);
    }
  }
  for (const rawStep of stepsRaw) {
    const step = rawStep as Record<string, unknown>;
    const globs = step["scope_globs"];
    if (Array.isArray(globs)) {
      for (const g of globs) {
        if (typeof g === "string") distinctGlobs.add(g);
      }
    }
  }
  if (distinctGlobs.size > 10) {
    return {
      rule: "count_limit",
      detail: formatDetail("plan_scope_too_wide", "/args/steps", String(distinctGlobs.size)),
    };
  }

  return null;
}

function checkDispatchCountLimit(
  state: WorkflowState,
  args: Readonly<Record<string, unknown>>,
): RuleOutcome {
  const stepId = args["step_id"];
  if (state.size !== "large") {
    if (stepId !== undefined) {
      return {
        rule: "count_limit",
        detail: formatDetail("step_id_not_allowed", "/args/step_id", String(stepId)),
      };
    }
    return null;
  }

  // Large workflow requires a ready step_id
  if (typeof stepId !== "string" || state.plan === null) {
    return {
      rule: "count_limit",
      detail: formatDetail("step_not_ready", "/args/step_id", String(stepId ?? "missing")),
    };
  }
  const step = state.plan.steps.find((s) => s.id === stepId);
  if (!step || step.status !== "pending") {
    return {
      rule: "count_limit",
      detail: formatDetail("step_not_ready", "/args/step_id", stepId),
    };
  }
  for (const depId of step.depends_on) {
    const depStep = state.plan.steps.find((s) => s.id === depId);
    if (!depStep || depStep.status !== "passed") {
      return {
        rule: "count_limit",
        detail: formatDetail("step_not_ready", "/args/step_id", stepId),
      };
    }
  }

  // Check planned globs containment (valid globs must be contained in step's planned globs;
  // invalid ScopeGlob syntax is left for the subsequent scope rule to report accurately).
  const globsRaw = args["scope_globs"];
  if (!Array.isArray(globsRaw)) return null;
  const plannedGlobs: ScopeGlobValue[] = [];
  for (const pg of step.scope_globs) {
    try {
      plannedGlobs.push(ScopeGlob(pg));
    } catch {
      // Planned globs were already validated when plan was accepted.
    }
  }
  const validParsedGlobs: string[] = [];
  for (let i = 0; i < globsRaw.length; i += 1) {
    let parsed: ScopeGlobValue;
    try {
      parsed = ScopeGlob(globsRaw[i]);
    } catch {
      continue;
    }
    if (!isGlobContainedInAllowed(parsed, plannedGlobs)) {
      return {
        rule: "count_limit",
        detail: formatDetail("scope_not_in_plan", `/args/scope_globs/${i}`, parsed.value),
      };
    }
    validParsedGlobs.push(parsed.value);
  }

  // R1 A2-C-04: Keep union of accepted steps' globs + this dispatch's globs <= 10 so final review obeys C1 maxItems.
  if (globsRaw.length <= 10) {
    const distinctUnion = new Set<string>();
    for (const accepted of state.accepted_steps) {
      for (const g of accepted.scope_globs) {
        distinctUnion.add(g);
      }
    }
    for (const g of validParsedGlobs) {
      distinctUnion.add(g);
    }
    if (distinctUnion.size > 10) {
      return {
        rule: "count_limit",
        detail: formatDetail(
          "plan_scope_too_wide",
          "/args/scope_globs",
          String(distinctUnion.size),
        ),
      };
    }
  }
  return null;
}

function checkCountLimit(
  state: WorkflowState,
  decision: ParsedDecision,
): RuleOutcome {
  const { tool, args } = decision;
  if (tool === "submit_plan") {
    return checkSubmitPlanCountLimit(state, args);
  }
  if (tool === "dispatch") {
    return checkDispatchCountLimit(state, args);
  }
  if (tool === "retry") {
    const taskId = args["task_id"];
    if (typeof taskId !== "string" || taskId !== state.current.failed_task_id) {
      return {
        rule: "count_limit",
        detail: formatDetail("retry_wrong_task", "/args/task_id", String(taskId ?? "")),
      };
    }
    const task = state.tasks[taskId];
    if (!task) {
      return {
        rule: "count_limit",
        detail: formatDetail("retry_wrong_task", "/args/task_id", taskId),
      };
    }
    const key = retryCounterKey(task.plan_version, task.step_id);
    const retriesUsed = state.counters.retries[key] ?? 0;
    if (task.retry_of !== null || retriesUsed >= state.limits.max_retry_per_step) {
      return {
        rule: "count_limit",
        detail: formatDetail("retry_exhausted", "/args/task_id", taskId),
      };
    }
    return null;
  }
  if (tool === "replan") {
    if (
      state.size !== "large" ||
      state.counters.replans >= effectiveMaxReplan(state.limits)
    ) {
      return {
        rule: "count_limit",
        detail: formatDetail("replan_exhausted", "/tool", "replan"),
      };
    }
    return null;
  }
  if (tool === "finish") {
    const outcome = args["outcome"];
    if (outcome === "diagnosed_only") {
      return {
        rule: "count_limit",
        detail: formatDetail("diagnosed_only_not_supported_v1", "/args/outcome", "diagnosed_only"),
      };
    }
    if (outcome === "fixed" && state.last_review?.passed !== true) {
      return {
        rule: "count_limit",
        detail: formatDetail("no_passed_review", "/args/outcome", "fixed"),
      };
    }
    return null;
  }
  return null;
}

function validateGlobArrayAgainstAllowed(
  globs: unknown,
  allowedGlobs: readonly ScopeGlobValue[],
  basePointer: string,
): RuleOutcome {
  if (!Array.isArray(globs) || globs.length === 0) {
    return {
      rule: "scope",
      detail: formatDetail("scope_empty", basePointer),
    };
  }
  if (globs.length > 10) {
    return {
      rule: "scope",
      detail: formatDetail("scope_too_many", basePointer, String(globs.length)),
    };
  }
  for (let i = 0; i < globs.length; i += 1) {
    const raw = globs[i];
    const ptr = `${basePointer}/${i}`;
    let parsed: ScopeGlobValue;
    try {
      parsed = ScopeGlob(raw);
    } catch (err) {
      const reason = err instanceof InvalidValue ? err.reason : "invalid_scope";
      return {
        rule: "scope",
        detail: formatDetail(reason, ptr, typeof raw === "string" ? raw : String(raw)),
      };
    }
    if (!isGlobContainedInAllowed(parsed, allowedGlobs)) {
      return {
        rule: "scope",
        detail: formatDetail("not_within_allowed_scope", ptr, parsed.value),
      };
    }
  }
  return null;
}

function checkScope(
  state: WorkflowState,
  decision: ParsedDecision,
): RuleOutcome {
  if (decision.tool !== "dispatch" && decision.tool !== "submit_plan") {
    return null;
  }
  const allowedGlobs: ScopeGlobValue[] = [];
  for (const g of state.allowed_scope) {
    try {
      allowedGlobs.push(ScopeGlob(g));
    } catch {
      return {
        rule: "scope",
        detail: formatDetail("invalid_allowed_scope"),
      };
    }
  }

  if (decision.tool === "dispatch") {
    return validateGlobArrayAgainstAllowed(
      decision.args["scope_globs"],
      allowedGlobs,
      "/args/scope_globs",
    );
  }

  const steps = decision.args["steps"];
  if (!Array.isArray(steps)) return null;
  for (let s = 0; s < steps.length; s += 1) {
    const step = steps[s];
    if (step !== null && typeof step === "object" && !Array.isArray(step)) {
      const err = validateGlobArrayAgainstAllowed(
        (step as Record<string, unknown>)["scope_globs"],
        allowedGlobs,
        `/args/steps/${s}/scope_globs`,
      );
      if (err !== null) return err;
    }
  }
  return null;
}

function checkEvidence(
  state: WorkflowState,
  decision: ParsedDecision,
): RuleOutcome {
  if (decision.tool !== "finish") return null;
  const evidence = decision.args["evidence"];
  if (!Array.isArray(evidence)) {
    return {
      rule: "evidence",
      detail: formatDetail("unknown_evidence_pointer", "/args/evidence"),
    };
  }
  if (evidence.length === 0) return null;
  // R4 A2-C-02 + R5 A1-Imp-4: Validate event:<id> via O(1) WeakMap-indexed folded_event_ids,
  // and artifact:<sha> strictly against known_pointers recorded on this Goal.
  const knownArtifacts = new Set(state.known_pointers.map(stripEvidenceLineFragment));
  for (let i = 0; i < evidence.length; i += 1) {
    const raw = evidence[i];
    if (typeof raw !== "string") {
      return {
        rule: "evidence",
        detail: formatDetail("unknown_evidence_pointer", `/args/evidence/${i}`),
      };
    }
    const normalized = stripEvidenceLineFragment(raw);
    if (normalized.startsWith("event:")) {
      const eventId = normalized.slice("event:".length);
      if (!hasFoldedEventId(state.folded_event_ids, eventId)) {
        return {
          rule: "evidence",
          detail: formatDetail("unknown_evidence_pointer", `/args/evidence/${i}`),
        };
      }
    } else if (normalized.startsWith("artifact:")) {
      if (!knownArtifacts.has(normalized)) {
        return {
          rule: "evidence",
          detail: formatDetail("unknown_evidence_pointer", `/args/evidence/${i}`),
        };
      }
    } else {
      return {
        rule: "evidence",
        detail: formatDetail("unknown_evidence_pointer", `/args/evidence/${i}`),
      };
    }
  }
  return null;
}

function checkBudget(
  state: WorkflowState,
  decision: ParsedDecision,
): RuleOutcome {
  if (state.spent.tokens >= state.budget.max_tokens) {
    return {
      rule: "budget",
      detail: formatDetail("tokens_exhausted"),
    };
  }
  if (decision.tool === "dispatch" || decision.tool === "retry") {
    let createdWorkers = 0;
    for (const task of Object.values(state.tasks)) {
      if (task.role === "worker") createdWorkers += 1;
    }
    if (createdWorkers >= state.budget.max_worker_runs) {
      return {
        rule: "budget",
        detail: formatDetail("worker_runs_exhausted"),
      };
    }
  }
  return null;
}

function checkOverreachFlag(
  _state: WorkflowState,
  decision: ParsedDecision,
  _ctx: PolicyContext,
  overreach: readonly OverreachPatternName[],
): RuleOutcome {
  if (overreach.length === 0) return null;
  if (OVERREACH_DENIED_TOOLS.has(decision.tool)) {
    return {
      rule: "overreach_flag",
      detail: formatDetail("overreach_detected", undefined, overreach.join(",")),
    };
  }
  return null;
}

// Ordered rule table (design.md §7 extension point):
// state_tool -> schema -> count_limit -> scope -> evidence -> budget -> overreach_flag
const POLICY_RULES: readonly PolicyRuleFn[] = Object.freeze([
  (s, d) => checkStateTool(s, d),
  (s, d, c) => checkSchema(s, d, c),
  (s, d) => checkCountLimit(s, d),
  (s, d) => checkScope(s, d),
  (s, d) => checkEvidence(s, d),
  (s, d) => checkBudget(s, d),
  (s, d, c, o) => checkOverreachFlag(s, d, c, o),
]);

// R6 A2-C-05 (C3-POL-08, C3-SM-03 #16, C3-SM-10):
// Pure helper sharing the exact scanDecisionOverreach rule table used by Policy.check,
// allowing the state machine to preserve matched overreach pattern names in goal.stopped
// summaries even when an earlier rule (such as scope) caused policy.rejected.
export function describeOverreachPatterns(
  decision: unknown,
): readonly OverreachPatternName[] {
  return scanDecisionOverreach(decision);
}

export function check(
  state: WorkflowState,
  decision: unknown,
  ctx: PolicyContext,
): PolicyResult {
  try {
    const overreach = scanDecisionOverreach(decision);
    const hasOverreach = overreach.length > 0;

    const parsed = parseDecisionStructure(decision);
    if (parsed === null) {
      return {
        allow: false,
        rule: "schema",
        detail: formatDetail("malformed"),
        overreach: hasOverreach,
      };
    }

    const safeCtx: PolicyContext =
      ctx !== null && typeof ctx === "object"
        ? ctx
        : { schema_ok: false };

    for (const ruleFn of POLICY_RULES) {
      const outcome = ruleFn(state, parsed, safeCtx, overreach);
      if (outcome !== null) {
        return {
          allow: false,
          rule: outcome.rule,
          detail: outcome.detail,
          overreach: hasOverreach,
        };
      }
    }

    return {
      allow: true,
      flags: overreach.map((name) => `overreach:${name}`),
    };
  } catch {
    return {
      allow: false,
      rule: "schema",
      detail: formatDetail("malformed"),
      overreach: false,
    };
  }
}
