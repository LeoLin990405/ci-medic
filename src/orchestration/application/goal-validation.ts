// Raw GoalCreate validation, structural secret rejection, budget merge (C3-BUD-01 defaults),
// and limits_snapshot assembly (R52 18th key guard_output_bytes_max held per H-18 / Q-C7-D-17:
// never hardcoded here; must be injected explicitly via limitsDefaults or fails closed with not_ready).
import { redact } from "../../shared-kernel/index.js";
import {
  GoalServiceError,
  type BudgetValue,
  type LimitsSnapshot,
} from "../ports/goal-service-ports.js";

export const DEFAULT_BUDGET: Readonly<BudgetValue> = Object.freeze({
  max_tokens: 300_000,
  max_agent_turns: 16,
  max_worker_runs: 6,
  max_wall_clock_s: 1_800,
});

// 17 non-R52 frozen defaults; 18th key `guard_output_bytes_max` (R52) is held under H-18 (Q-C7-D-17)
// and MUST be supplied explicitly by the caller via `limitsDefaults.guard_output_bytes_max`.
export const DEFAULT_LIMITS: Readonly<Omit<LimitsSnapshot, "guard_output_bytes_max">> = Object.freeze({
  worker_timeout_ms: 600_000,
  review_timeout_ms: 300_000,
  turn_timeout_ms: 120_000,
  max_plan_steps: 2,
  max_rejections_per_phase: 2,
  max_turn_failures_per_phase: 2,
  max_retry_per_step: 1,
  max_replan: 1,
  max_aborts_per_phase: 3,
  turn_token_reserve: 60_000,
  guard_repeat_tool_n: 8,
  guard_phase_reentry_n: 6,
  guard_no_progress_turns: 5,
  guard_silent_s: 120,
  guard_causation_depth_max: 64,
  guard_events_per_minute_max: 240,
  guard_delivery_max: 5,
});

export interface LimitsAssemblyOptions {
  readonly limitsDefaults?: { readonly guard_output_bytes_max?: number };
}

export interface ValidatedEvidenceInline {
  kind: "ci_log" | "worker_output";
  content: string;
}

export interface ValidatedGoalCreate {
  objective: string;
  target: {
    kind: "local-fixture";
    fixture: string;
    scenario?: string;
    base_commit: string;
    allowed_scope: string[];
  };
  acceptance: {
    command_id: string;
  };
  evidence_inline: ValidatedEvidenceInline[];
  budget: BudgetValue;
  trigger: "local-ci" | "manual";
}

const NAME64_RE = /^[a-z0-9-]{1,64}$/;
const HEX40_RE = /^[0-9a-f]{40}$/;
const CMD_ID_RE = /^[a-z0-9-]{1,32}$/;
const SCOPE_GLOB_RE = /^[A-Za-z0-9._/*?-]{1,200}$/;
export const MAX_EVIDENCE_BYTES = 1_048_576;

const TOP_KEYS = new Set(["objective", "target", "acceptance", "evidence_inline", "budget", "trigger"]);
const TARGET_KEYS = new Set(["kind", "fixture", "scenario", "base_commit", "allowed_scope"]);
const ACCEPTANCE_KEYS = new Set(["command_id"]);
const EVIDENCE_KEYS = new Set(["kind", "content"]);
const BUDGET_KEYS = new Set(["max_tokens", "max_agent_turns", "max_worker_runs", "max_wall_clock_s"]);
const ALLOWED_LIMIT_OVERRIDES = new Set([
  "worker_timeout_ms",
  "guard_repeat_tool_n",
  "guard_silent_s",
  "guard_no_progress_turns",
]);

function bad(path: string): never {
  throw new GoalServiceError("bad_input", undefined, { path });
}

function asRecord(value: unknown, path: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) bad(path);
  return value as Record<string, unknown>;
}

function assertAllowedKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>, basePath: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) bad(basePath || "/");
  }
}

function checkNoSecret(value: string, knownSecrets: readonly string[], path: string): void {
  const checked = redact(value, knownSecrets);
  if (checked.text !== value) bad(path);
}

function isSafeScopeGlob(glob: string): boolean {
  if (!SCOPE_GLOB_RE.test(glob)) return false;
  if (glob.startsWith("/") || glob.endsWith("/") || glob.includes("\\")) return false;
  const segments = glob.split("/");
  for (const seg of segments) {
    if (seg === "" || seg === "." || seg === "..") return false;
  }
  return true;
}

export function mergeGoalBudget(defaults: Readonly<BudgetValue>, requested: unknown): BudgetValue {
  if (requested === undefined) return { ...defaults };
  const obj = asRecord(requested, "/budget");
  assertAllowedKeys(obj, BUDGET_KEYS, "/budget");
  const out: BudgetValue = { ...defaults };
  for (const dim of ["max_tokens", "max_agent_turns", "max_worker_runs", "max_wall_clock_s"] as const) {
    if (!Object.prototype.hasOwnProperty.call(obj, dim)) continue;
    const raw = obj[dim];
    if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1 || raw > defaults[dim]) {
      bad(`/budget/${dim}`);
    }
    out[dim] = raw;
  }
  return out;
}

export function validateGoalCreateBody(
  rawBody: unknown,
  knownSecrets: readonly string[],
): ValidatedGoalCreate {
  const root = asRecord(rawBody, "/");
  assertAllowedKeys(root, TOP_KEYS, "");

  const objective = root["objective"];
  if (typeof objective !== "string" || objective.length < 1 || objective.length > 4000) {
    bad("/objective");
  }

  const trigger = root["trigger"];
  if (trigger !== "local-ci" && trigger !== "manual") {
    bad("/trigger");
  }

  const targetObj = asRecord(root["target"], "/target");
  assertAllowedKeys(targetObj, TARGET_KEYS, "/target");
  if (targetObj["kind"] !== "local-fixture") bad("/target/kind");

  const fixture = targetObj["fixture"];
  if (typeof fixture !== "string" || !NAME64_RE.test(fixture)) bad("/target/fixture");
  checkNoSecret(fixture, knownSecrets, "/target/fixture");

  let scenario: string | undefined;
  if (Object.prototype.hasOwnProperty.call(targetObj, "scenario") && targetObj["scenario"] !== undefined) {
    const rawScenario = targetObj["scenario"];
    if (typeof rawScenario !== "string" || !NAME64_RE.test(rawScenario)) bad("/target/scenario");
    checkNoSecret(rawScenario, knownSecrets, "/target/scenario");
    scenario = rawScenario;
  }

  const baseCommit = targetObj["base_commit"];
  if (typeof baseCommit !== "string" || !HEX40_RE.test(baseCommit)) bad("/target/base_commit");
  checkNoSecret(baseCommit, knownSecrets, "/target/base_commit");

  const rawScope = targetObj["allowed_scope"];
  if (!Array.isArray(rawScope) || rawScope.length < 1 || rawScope.length > 10) bad("/target/allowed_scope");
  const allowedScope: string[] = [];
  rawScope.forEach((entry, idx) => {
    if (typeof entry !== "string" || !isSafeScopeGlob(entry)) bad(`/target/allowed_scope/${idx}`);
    checkNoSecret(entry, knownSecrets, `/target/allowed_scope/${idx}`);
    allowedScope.push(entry);
  });

  const accObj = asRecord(root["acceptance"], "/acceptance");
  assertAllowedKeys(accObj, ACCEPTANCE_KEYS, "/acceptance");
  const commandId = accObj["command_id"];
  if (typeof commandId !== "string" || !CMD_ID_RE.test(commandId)) bad("/acceptance/command_id");
  checkNoSecret(commandId, knownSecrets, "/acceptance/command_id");

  const evidenceInline: ValidatedEvidenceInline[] = [];
  if (Object.prototype.hasOwnProperty.call(root, "evidence_inline") && root["evidence_inline"] !== undefined) {
    const rawEvidence = root["evidence_inline"];
    if (!Array.isArray(rawEvidence) || rawEvidence.length > 5) bad("/evidence_inline");
    let workerOutputCount = 0;
    rawEvidence.forEach((item, idx) => {
      const rec = asRecord(item, `/evidence_inline/${idx}`);
      assertAllowedKeys(rec, EVIDENCE_KEYS, `/evidence_inline/${idx}`);
      const kind = rec["kind"];
      if (kind !== "ci_log" && kind !== "worker_output") bad(`/evidence_inline/${idx}/kind`);
      if (kind === "worker_output") {
        workerOutputCount += 1;
        if (workerOutputCount > 1) bad(`/evidence_inline/${idx}/kind`);
      }
      const content = rec["content"];
      if (typeof content !== "string" || Buffer.byteLength(content, "utf8") > MAX_EVIDENCE_BYTES) {
        bad(`/evidence_inline/${idx}/content`);
      }
      evidenceInline.push({ kind, content });
    });
  }

  const budget = mergeGoalBudget(DEFAULT_BUDGET, root["budget"]);

  const target: ValidatedGoalCreate["target"] = {
    kind: "local-fixture",
    fixture,
    base_commit: baseCommit,
    allowed_scope: allowedScope,
  };
  if (scenario !== undefined) target.scenario = scenario;

  return {
    objective,
    target,
    acceptance: { command_id: commandId },
    evidence_inline: evidenceInline,
    budget,
    trigger,
  };
}

/**
 * Assembles C1's 18-key `limits_snapshot` and applies trusted manifest `limits_override` in `NODE_ENV=test` only.
 * Refuses production submissions whose scenario carries `limits_override` (C1-CON-15 v6.1).
 * R52 (`guard_output_bytes_max`, H-18 / Q-C7-D-17):
 * - Fails closed with `GoalServiceError("not_ready")` (HTTP 503) if `limitsDefaults.guard_output_bytes_max`
 *   is not explicitly configured.
 * - Unconditionally fails closed with `GoalServiceError("not_ready")` (HTTP 503) if a scenario carries
 *   `limits_override.guard_output_bytes_max` (held under H-18 pending Owner ruling; no test-override flag).
 */
export function buildLimitsSnapshot(
  manifestBytes: string | null,
  scenarioId: string | undefined,
  nodeEnv: string | undefined,
  opts?: LimitsAssemblyOptions,
): LimitsSnapshot {
  const configuredR52 = opts?.limitsDefaults?.guard_output_bytes_max;
  if (typeof configuredR52 !== "number" || !Number.isSafeInteger(configuredR52) || configuredR52 < 1024) {
    throw new GoalServiceError("not_ready");
  }
  const out: LimitsSnapshot = {
    ...DEFAULT_LIMITS,
    guard_output_bytes_max: configuredR52,
  };
  if (!manifestBytes || !scenarioId) return out;
  let parsed: { scenarios?: Array<{ id?: string; limits_override?: Record<string, unknown> }> };
  try {
    parsed = JSON.parse(manifestBytes) as typeof parsed;
  } catch {
    return out;
  }
  const sc = parsed.scenarios?.find((item) => item.id === scenarioId);
  const overrides = sc?.limits_override;
  if (!overrides || typeof overrides !== "object") return out;
  const keys = Object.keys(overrides);
  if (keys.length === 0) return out;

  if (Object.prototype.hasOwnProperty.call(overrides, "guard_output_bytes_max")) {
    throw new GoalServiceError("not_ready");
  }

  if (nodeEnv !== "test") {
    bad("/target/scenario");
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (!ALLOWED_LIMIT_OVERRIDES.has(key)) {
      bad("/target/scenario");
    }
    const defaultVal = out[key as keyof LimitsSnapshot];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > defaultVal) {
      bad("/target/scenario");
    }
    out[key as keyof LimitsSnapshot] = value;
  }
  return out;
}
