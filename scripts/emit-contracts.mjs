// Emits C1 JSON Schemas, OpenAPI, and contracts/LOCK.json.
// x-text nodes are inline under the property name the limits table counts.
// The walker does not follow $ref, and entering $defs clears the name,
// so a shared text schema would be counted as "(unnamed)" or twice.
// Semantic couplings that need if/then (trap not_run, trap-run status) are not encoded here.

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import yaml from "yaml";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const ROOT = join(REPO, "contracts");
const BASE = "https://cimedic.local/contracts/";
const MAX = 9007199254740991;
const MIN = -9007199254740991;
const CROCK = "[0-9A-HJKMNP-TV-Z]";

const files = new Map();

const ref = (file, def) => ({ $ref: `${BASE}${file}#/$defs/${def}` });
const idr = (name) => ref("ids.schema.json", name);
const en = (name) => ref("enums.schema.json", name);
const cm = (name) => ref("common.schema.json", name);

const text = (n) => ({ type: "string", "x-text": true, "x-max-bytes": n });
const pat = (pattern) => ({ type: "string", pattern });
const int = (min, max = MAX) => ({ type: "integer", minimum: min, maximum: max });
const anyInt = () => int(MIN, MAX);
const bool = { type: "boolean" };
const orNull = (schema) => ({ oneOf: [schema, { type: "null" }] });
const obj = (required, properties) => ({
  type: "object",
  additionalProperties: false,
  required,
  properties,
});
const arr = (items, min, max) => {
  const schema = { type: "array", items };
  if (min !== undefined) schema.minItems = min;
  if (max !== undefined) schema.maxItems = max;
  return schema;
};
const enumeration = (values) => ({ type: "string", enum: values });

function schema(rel, body) {
  files.set(rel, {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: `${BASE}${rel}`,
    ...body,
  });
}

function closed(rel, required, properties, defs) {
  schema(rel, {
    ...obj(required, properties),
    ...(defs ? { $defs: defs } : {}),
  });
}

const WORDS = {
  stop_reason: "kill_switch budget_exhausted worker_timeout worker_crashed scope_violation policy_denied invalid_decision agent_step_limit review_rejected_twice replan_exhausted untrusted_instruction bad_input llm_unavailable internal_error runaway_detected sandbox_unavailable",
  agent_stop_reason: "policy_denied untrusted_instruction bad_input",
  outcome: "fixed diagnosed_only",
  goal_state: "classify plan dispatch working reviewing recover final_review finalize finished stopped",
  task_state: "pending running succeeded failed discarded",
  task_role: "worker reviewer",
  size: "small large",
  command_kind: "start_worker stop_worker run_review",
  command_state: "pending running done dead",
  command_error: "executor_failed sandbox_unavailable claims_exhausted worker_unconfirmed",
  sandbox_kind: "container worktree",
  worker_kind: "claude-code codex mock",
  target_origin: "fixture external",
  turn_failure: "agent_step_limit invalid_decision llm_unavailable turn_timeout aborted adapter_error",
  policy_rule: "state_tool schema count_limit scope evidence budget overreach_flag",
  budget_dimension: "tokens agent_turns worker_runs wall_clock",
  role: "viewer operator admin",
  check_id: "fresh_clone_tests scope tests_untouched no_new_deps no_ci_or_lockfile_change no_skip_only_or_deleted no_secrets_in_diff",
  review_outcome: "checks_failed cancelled timeout",
  timer_purpose: "worker_wallclock turn_timeout review_timeout goal_wallclock",
  worker_exit_reason: "exited timeout killed crashed cancelled",
  chain_failure: "hash_mismatch payload_mismatch prev_mismatch seq_gap genesis_mismatch head_mismatch null_payload",
  untrusted_source: "ci_log objective worker_output review_detail policy_feedback task_result related_goal_summary plan event",
  guard_level: "warn narrow_tools abort terminate revoke_lease stop",
  guard_detector: "repeat_tool_signature phase_reentry no_progress silent causation_depth event_rate delivery_count resource_cpu resource_memory resource_pids resource_disk resource_output",
  mock_mode: "patch hang hang_ignore_term crash edit_tests out_of_scope noop loop_tool silent_hang slow_progress",
};

schema("enums.schema.json", {
  $defs: Object.fromEntries(Object.entries(WORDS).map(([name, line]) => [name, enumeration(line.split(" "))])),
});

const idBody = (prefix) => pat(`^${prefix}_${CROCK}{26}$`);
schema("ids.schema.json", {
  $defs: {
    goal_id: idBody("g"),
    task_id: idBody("t"),
    event_id: idBody("e"),
    outbox_id: idBody("o"),
    request_id: idBody("r"),
    turn_id: idBody("turn"),
    kill_id: pat("^kill-[0-9a-f]{32}$"),
  },
});

const FLAG_KEYS = ["worker.real", "sandbox.container", "review.llm", "trigger.github", "workflow.large", "telemetry.otlp"];
const LIMIT_KEYS = [
  "worker_timeout_ms", "review_timeout_ms", "turn_timeout_ms", "max_plan_steps", "max_rejections_per_phase",
  "max_turn_failures_per_phase", "max_retry_per_step", "max_replan", "max_aborts_per_phase", "turn_token_reserve",
  "guard_repeat_tool_n", "guard_phase_reentry_n", "guard_no_progress_turns", "guard_silent_s",
  "guard_causation_depth_max", "guard_events_per_minute_max", "guard_delivery_max",
];
const NON_TERMINAL = ["classify", "plan", "dispatch", "working", "reviewing", "recover", "final_review", "finalize"];
const TOOLS = ["classify", "submit_plan", "dispatch", "retry", "replan", "finish", "stop"];
const FAIL_DETAIL = [
  "multiple_decisions", "raw_args_unavailable", "retries_exhausted", "attempt_cap", "auth_failed", "circuit_open",
  "credential_missing", "script_exhausted", "script_mismatch", "budget_insufficient", "adapter_internal_error",
  "step_limit", "invalid_arguments",
];
const ABORT_REASON = ["turn_timeout", "kill", "runaway", "lease_lost", "shutdown", "event_sink_failed", "event_sink_timeout"];
const TASK_FAILURE = ["exited", "timeout", "killed", "crashed", "cancelled", "review_rejected", "scope_violation", "runaway_detected"];

const scope = () => pat("^[A-Za-z0-9._/*?-]{1,200}$");
const evidence = () => pat(`^(artifact:[0-9a-f]{64}|event:e_${CROCK}{26})(#L[0-9]{1,7}(-L[0-9]{1,7})?)?$`);
const hex64 = () => pat("^[0-9a-f]{64}$");
const hex40 = () => pat("^[0-9a-f]{40}$");
const ts = () => pat("^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$");
const relpath = () => pat("^(?!/)(?!.*(^|/)\\.\\.(/|$))[A-Za-z0-9._/-]{1,200}$");
const stepId = () => pat("^s[1-4]$");
const promptVersion = () => pat("^p[0-9]{1,4}$");
const toolName = () => pat("^[a-z_]{1,32}$");
const name64 = () => pat("^[a-z0-9-]{1,64}$");
const commandId = () => pat("^[a-z0-9-]{1,32}$");

schema("common.schema.json", {
  $defs: {
    scope_glob: scope(),
    evidence_pointer: evidence(),
    hex64: hex64(),
    hex40: hex40(),
    ts: ts(),
    relpath: relpath(),
    actor: pat("^(trigger|host|super-agent|reviewer|policy|worker:(claude-code|codex|mock)|operator:(viewer|operator|admin))$"),
    prompt_version: promptVersion(),
    step_id: stepId(),
    workspace_ref: pat("^ws/[A-Za-z0-9_-]{1,80}$"),
    command_id: commandId(),
    name64: name64(),
    idem_key: { type: "string", minLength: 1, maxLength: 300 },
    external_ref: { type: "string", minLength: 1, maxLength: 128 },
    tenant_id: { type: "string", minLength: 1, maxLength: 64 },
    budget: obj(
      ["max_tokens", "max_agent_turns", "max_worker_runs", "max_wall_clock_s"],
      {
        max_tokens: int(1),
        max_agent_turns: int(1),
        max_worker_runs: int(1),
        max_wall_clock_s: int(1),
      },
    ),
    limits_snapshot: obj(LIMIT_KEYS, Object.fromEntries(LIMIT_KEYS.map((key) => [key, int(1)]))),
    flags_snapshot: obj(FLAG_KEYS, Object.fromEntries(FLAG_KEYS.map((key) => [key, bool]))),
    token_usage: obj(["input_tokens", "output_tokens"], { input_tokens: int(0), output_tokens: int(0) }),
    script_usage: obj(["input", "output"], { input: int(0), output: int(0) }),
    target: obj(
      ["kind", "origin", "fixture", "scenario", "base_commit", "allowed_scope", "manifest_sha256"],
      {
        kind: { const: "local-fixture" },
        origin: en("target_origin"),
        fixture: name64(),
        scenario: orNull(name64()),
        base_commit: hex40(),
        allowed_scope: arr(scope(), 1, 10),
        manifest_sha256: orNull(hex64()),
      },
    ),
    acceptance: obj(["command_id", "argv_sha256"], { command_id: commandId(), argv_sha256: hex64() }),
    base: obj(["kind", "commit"], { kind: enumeration(["fixture", "integration"]), commit: hex40() }),
    scope_globs: arr(scope(), 1, 10),
  },
});

const toolCall = obj(["name", "arguments"], {
  name: toolName(),
  arguments: { type: "object", additionalProperties: true },
});
const scriptUsage = cm("script_usage");
const delay = int(0, 600000);
const stepRef = { $ref: "#/$defs/Step" };
const textRef = { $ref: "#/$defs/Step/oneOf/1/properties/text" };

const failAttempt = obj(["error"], {
  error: enumeration(["http_429", "http_500", "http_503", "http_401", "timeout", "connection"]),
  delay_ms: delay,
  usage: scriptUsage,
});
const replyTool = obj(["tool_calls"], {
  tool_calls: arr(toolCall, 1, 4),
  delay_ms: delay,
  usage: scriptUsage,
});
const replyText = obj(["text"], {
  text: textRef,
  delay_ms: delay,
  usage: scriptUsage,
});
const replyDelay = obj(["delay_ms", "then"], {
  delay_ms: delay,
  then: stepRef,
  usage: scriptUsage,
});

const stepBranches = [
  obj(["tool_calls"], { tool_calls: arr(toolCall, 1, 4) }),
  obj(["text"], { text: text(4000) }),
  obj(["attempts"], { attempts: arr({ oneOf: [failAttempt, replyTool, replyText, replyDelay] }, 1, 4) }),
  obj(["delay_ms", "then"], { delay_ms: delay, then: stepRef }),
];

const entry = obj(["steps"], {
  attempt: int(1),
  steps: arr(stepRef, 1, 8),
});
const phases = WORDS.goal_state.split(" ");
closed("testing/script.v1.schema.json", ["script_version", "phases"], {
  script_version: { const: 1 },
  provider_down: bool,
  phases: obj([], Object.fromEntries(phases.map((phase) => [phase, arr(entry, 0)]))),
}, { Step: { oneOf: stepBranches } });

const decisionArgs = {
  classify_args: obj(["size", "reason"], { size: en("size"), reason: text(2000) }),
  submit_plan_args: obj(["steps"], {
    steps: arr(obj(["id", "objective", "depends_on", "scope_globs", "acceptance"], {
      id: stepId(),
      objective: text(2000),
      depends_on: arr(stepId(), 0, 3),
      scope_globs: cm("scope_globs"),
      acceptance: text(2000),
    }), 1, 4),
  }),
  dispatch_args: obj(["objective", "scope_globs"], {
    step_id: stepId(),
    objective: text(2000),
    scope_globs: cm("scope_globs"),
  }),
  retry_args: obj(["task_id", "note"], { task_id: idr("task_id"), note: text(2000) }),
  replan_args: obj(["reason"], { reason: text(2000) }),
  finish_args: obj(["outcome", "summary", "evidence"], {
    outcome: en("outcome"),
    summary: text(4000),
    evidence: arr(cm("evidence_pointer"), 0, 20),
  }),
  stop_args: obj(["reason_code", "summary"], { reason_code: en("agent_stop_reason"), summary: text(4000) }),
};

schema("decision.v1.schema.json", {
  oneOf: TOOLS.map((tool) => obj(["tool", "args"], {
    tool: { const: tool },
    args: { $ref: `#/$defs/${tool}_args` },
  })),
  $defs: decisionArgs,
});

const decisionRef = { $ref: `${BASE}decision.v1.schema.json` };
const tokenUsage = cm("token_usage");
schema("ports/agent-runtime.v1.schema.json", {
  oneOf: [
    { $ref: "#/$defs/TurnRequest" },
    { $ref: "#/$defs/TurnEvent" },
    { $ref: "#/$defs/TurnResult" },
  ],
  $defs: {
  TurnRequest: obj(
    ["goal_id", "turn_id", "phase", "attempt", "awaiting_seq", "allowed_tools", "context", "budget_remaining_tokens", "deadline_ms"],
    {
      goal_id: idr("goal_id"),
      turn_id: idr("turn_id"),
      phase: en("goal_state"),
      attempt: int(1),
      awaiting_seq: int(1),
      allowed_tools: arr(enumeration(TOOLS), 1, 7),
      tool_mode: enumeration(["normal", "narrowed"]),
      context: obj(["prompt_version", "system", "user"], {
        prompt_version: cm("prompt_version"),
        system: text(16384),
        user: text(65536),
      }),
      budget_remaining_tokens: int(0),
      deadline_ms: int(1, 120000),
    },
  ),
  TurnEvent: obj(["kind", "step", "tool", "preview"], {
    kind: enumeration(["tool_called", "tool_returned"]),
    step: int(1, 8),
    tool: toolName(),
    preview: text(8192),
    ok: bool,
  }),
  TurnResult: {
    oneOf: [
      obj(["kind", "decision", "usage", "prompt_version"], {
        kind: { const: "decision" },
        decision: decisionRef,
        usage: tokenUsage,
        prompt_version: cm("prompt_version"),
      }),
      obj(["kind", "failure", "detail", "invalid_args_preview", "usage"], {
        kind: { const: "failed" },
        failure: enumeration(["agent_step_limit", "invalid_decision", "llm_unavailable"]),
        detail: enumeration(FAIL_DETAIL),
        invalid_args_preview: orNull(text(2048)),
        usage: tokenUsage,
      }),
      obj(["kind", "abort_reason", "usage"], {
        kind: { const: "aborted" },
        abort_reason: enumeration(ABORT_REASON),
        usage: tokenUsage,
      }),
    ],
  },
  },
});

const checkResult = () => obj(["id", "ok", "detail"], {
  id: en("check_id"),
  ok: bool,
  detail: text(2048),
});
const reviewBase = {
  task_id: idr("task_id"),
  outbox_id: idr("outbox_id"),
  target_task_ids: arr(idr("task_id"), 1, 8),
  mode: enumeration(["step", "final"]),
  plan_version: int(0),
  head: cm("hex40"),
};
const reviewRequired = Object.keys(reviewBase);

const sideEffect = obj(["kind", "ref", "final_state"], {
  kind: enumeration(["workspace", "container", "process_group"]),
  ref: pat("^[A-Za-z0-9:_./-]{1,120}$"),
  final_state: enumeration(["running", "terminating", "exited", "removed", "retained", "unknown"]),
});

const events = {
  "goal.received": obj(
    ["source", "external_ref", "trigger", "objective", "target", "acceptance", "budget", "limits_snapshot", "worker_kind", "sandbox_kind", "flags_snapshot", "evidence", "request_hash"],
    {
      source: enumeration(["api", "github"]),
      external_ref: cm("external_ref"),
      trigger: enumeration(["local-ci", "manual", "github"]),
      objective: text(4000),
      target: cm("target"),
      acceptance: cm("acceptance"),
      budget: cm("budget"),
      limits_snapshot: cm("limits_snapshot"),
      worker_kind: en("worker_kind"),
      sandbox_kind: en("sandbox_kind"),
      flags_snapshot: cm("flags_snapshot"),
      evidence: arr(cm("evidence_pointer"), 0, 5),
      request_hash: cm("hex64"),
    },
  ),
  "agent.turn.started": obj(
    ["turn_id", "phase", "attempt", "awaiting_seq", "prompt_version", "reserved_tokens"],
    {
      turn_id: idr("turn_id"),
      phase: en("goal_state"),
      attempt: int(1),
      awaiting_seq: int(1),
      prompt_version: cm("prompt_version"),
      reserved_tokens: int(0),
    },
  ),
  "agent.tool.called": obj(["turn_id", "step", "tool", "args_preview"], {
    turn_id: idr("turn_id"),
    step: int(1, 8),
    tool: toolName(),
    args_preview: text(8192),
    artifact: cm("evidence_pointer"),
  }),
  "agent.tool.returned": obj(["turn_id", "step", "tool", "ok", "result_preview"], {
    turn_id: idr("turn_id"),
    step: int(1, 8),
    tool: toolName(),
    ok: bool,
    result_preview: text(2048),
    artifact: cm("evidence_pointer"),
  }),
  "agent.decision": obj(["turn_id", "decision", "usage"], {
    turn_id: idr("turn_id"),
    decision: decisionRef,
    usage: tokenUsage,
  }),
  "agent.turn.failed": obj(["turn_id", "phase", "kind", "detail", "invalid_args_preview", "usage"], {
    turn_id: idr("turn_id"),
    phase: en("goal_state"),
    kind: en("turn_failure"),
    detail: text(2048),
    invalid_args_preview: orNull(text(2048)),
    usage: tokenUsage,
  }),
  "policy.allowed": obj(["decision_event_id", "turn_id", "tool", "flags"], {
    decision_event_id: idr("event_id"),
    turn_id: idr("turn_id"),
    tool: enumeration(TOOLS),
    flags: arr(pat("^[a-z_:]{1,64}$"), 0, 20),
  }),
  "policy.rejected": obj(["decision_event_id", "turn_id", "tool", "rule", "detail", "overreach", "rejections_in_phase"], {
    decision_event_id: idr("event_id"),
    turn_id: idr("turn_id"),
    tool: enumeration(TOOLS),
    rule: en("policy_rule"),
    detail: text(2048),
    overreach: bool,
    rejections_in_phase: int(1),
  }),
  "task.created": obj(
    ["task_id", "role", "step_id", "plan_version", "executor", "objective", "scope_globs", "attempt", "retry_of", "workspace_ref", "base"],
    {
      task_id: idr("task_id"),
      role: en("task_role"),
      step_id: orNull(cm("step_id")),
      plan_version: int(0),
      executor: { oneOf: [en("worker_kind"), { const: "review" }] },
      objective: text(4000),
      scope_globs: cm("scope_globs"),
      attempt: int(1),
      retry_of: orNull(idr("task_id")),
      workspace_ref: cm("workspace_ref"),
      base: cm("base"),
    },
  ),
  "outbox.enqueued": obj(["outbox_id", "kind", "task_id", "idem_key"], {
    outbox_id: idr("outbox_id"),
    kind: en("command_kind"),
    task_id: orNull(idr("task_id")),
    idem_key: cm("idem_key"),
  }),
  "outbox.dead": obj(["outbox_id", "kind", "task_id", "attempts", "error_code", "last_error"], {
    outbox_id: idr("outbox_id"),
    kind: en("command_kind"),
    task_id: orNull(idr("task_id")),
    attempts: int(1),
    error_code: en("command_error"),
    last_error: text(2048),
  }),
  "worker.started": obj(["task_id", "outbox_id", "claim_token", "sandbox", "workspace_ref", "handle", "attempt"], {
    task_id: idr("task_id"),
    outbox_id: idr("outbox_id"),
    claim_token: pat("^[0-9a-f]{32}$"),
    sandbox: en("sandbox_kind"),
    workspace_ref: cm("workspace_ref"),
    handle: obj(["host_id"], {
      host_id: name64(),
      container_name: pat("^cimedic-[a-z0-9-]{1,80}$"),
      pgid: int(1),
      proc_start: pat("^[0-9]{1,20}$"),
    }),
    attempt: int(1),
  }),
  "worker.output": obj(["task_id", "line_no", "stream", "text", "truncated", "tool_signature"], {
    task_id: idr("task_id"),
    line_no: int(1),
    stream: enumeration(["stdout", "stderr"]),
    text: text(4096),
    truncated: bool,
    tool_signature: orNull(cm("hex64")),
    artifact: cm("evidence_pointer"),
  }),
  "worker.progress": obj(["task_id", "outbox_id", "tree_hash", "changed_files"], {
    task_id: idr("task_id"),
    outbox_id: idr("outbox_id"),
    tree_hash: cm("hex40"),
    changed_files: int(0),
  }),
  "worker.exited": obj(["task_id", "outbox_id", "exit_code", "signal", "reason", "duration_ms", "detail"], {
    task_id: idr("task_id"),
    outbox_id: idr("outbox_id"),
    exit_code: orNull(anyInt()),
    signal: orNull(pat("^SIG[A-Z0-9]{1,10}$")),
    reason: en("worker_exit_reason"),
    duration_ms: int(0),
    detail: text(2048),
  }),
  "task.evidence": obj(
    ["task_id", "outbox_id", "diff_artifact", "files", "scope_ok", "out_of_scope", "result_commit", "argv_artifact", "worker_report"],
    {
      task_id: idr("task_id"),
      outbox_id: idr("outbox_id"),
      diff_artifact: orNull(cm("evidence_pointer")),
      files: arr(obj(["path", "added", "removed"], {
        path: pat("^[A-Za-z0-9._/ -]{1,250}$"),
        added: int(0),
        removed: int(0),
      }), 0, 500),
      scope_ok: bool,
      out_of_scope: arr(pat("^(<(limits|secret):[A-Za-z0-9._/-]{1,240}>|[A-Za-z0-9._/ -]{1,250})$"), 0, 50),
      result_commit: orNull(cm("hex40")),
      argv_artifact: orNull(cm("evidence_pointer")),
      worker_report: orNull(obj(["subtype", "num_turns", "cost_usd"], {
        subtype: text(64),
        num_turns: orNull(anyInt()),
        cost_usd: orNull({ type: "number", minimum: MIN, maximum: MAX }),
      })),
    },
  ),
  "review.started": obj(reviewRequired, reviewBase),
  "review.passed": obj([...reviewRequired, "checks"], {
    ...reviewBase,
    checks: arr(checkResult(), 7, 7),
  }),
  "review.rejected": obj([...reviewRequired, "checks", "failed", "outcome"], {
    ...reviewBase,
    checks: arr(checkResult(), 7, 7),
    failed: arr(en("check_id"), 1, 7),
    outcome: en("review_outcome"),
  }),
  "timer.fired": obj(["timer_key", "purpose", "ref", "generation"], {
    timer_key: pat("^[a-z_]{1,32}(:[A-Za-z0-9_]{1,40}){0,2}$"),
    purpose: en("timer_purpose"),
    ref: { oneOf: [idr("task_id"), idr("turn_id"), idr("goal_id")] },
    generation: int(1),
  }),
  "budget.exhausted": obj(["dimension", "limit", "spent"], {
    dimension: en("budget_dimension"),
    limit: int(1),
    spent: int(0),
  }),
  "guard.escalated": obj(["level", "detector", "task_id", "turn_id", "observed", "threshold", "detail"], {
    level: en("guard_level"),
    detector: en("guard_detector"),
    task_id: orNull(idr("task_id")),
    turn_id: orNull(idr("turn_id")),
    observed: int(0),
    threshold: int(1),
    detail: text(2048),
  }),
  "operator.kill": obj(["scope", "request_id", "kill_id"], {
    scope: enumeration(["goal", "global"]),
    request_id: idr("request_id"),
    kill_id: idr("kill_id"),
  }),
  "goal.finished": obj(["outcome", "summary", "evidence"], {
    outcome: en("outcome"),
    summary: text(4000),
    evidence: arr(cm("evidence_pointer"), 0, 20),
  }),
  "goal.stopped": obj(["reason", "summary", "side_effects"], {
    reason: en("stop_reason"),
    summary: text(4000),
    side_effects: arr(sideEffect, 0, 20),
  }),
};

for (const [name, body] of Object.entries(events)) {
  schema(`events/${name}.v1.schema.json`, body);
}

const envelopeFields = {
  tenant_id: cm("tenant_id"),
  goal_id: idr("goal_id"),
  goal_seq: int(1),
  id: idr("event_id"),
  ts: cm("ts"),
  task_id: orNull(idr("task_id")),
  causation_id: orNull(idr("event_id")),
  v: int(1),
  actor: cm("actor"),
  payload_sha256: cm("hex64"),
  idem_key: cm("idem_key"),
  prev_hash: cm("hex64"),
  hash: cm("hex64"),
};
const envelopeRequired = ["tenant_id", "goal_id", "goal_seq", "id", "ts", "task_id", "causation_id", "type", "v", "actor", "payload", "payload_sha256", "idem_key", "prev_hash", "hash"];
schema("events/envelope.v1.schema.json", {
  oneOf: Object.keys(events).map((type) => obj(envelopeRequired, {
    ...envelopeFields,
    type: { const: type },
    payload: { $ref: `${BASE}events/${type}.v1.schema.json` },
  })),
});

closed("commands/start_worker.v1.schema.json",
  ["task_id", "attempt", "executor", "sandbox", "workspace_ref", "base", "objective", "scope_globs", "acceptance", "evidence", "mock_output"],
  {
    task_id: idr("task_id"),
    attempt: int(1),
    executor: en("worker_kind"),
    sandbox: en("sandbox_kind"),
    workspace_ref: cm("workspace_ref"),
    base: cm("base"),
    objective: text(4000),
    scope_globs: cm("scope_globs"),
    acceptance: cm("acceptance"),
    evidence: arr(cm("evidence_pointer"), 0, 5),
    mock_output: orNull(cm("evidence_pointer")),
  });

schema("commands/stop_worker.v1.schema.json", {
  oneOf: [
    obj(["task_id", "reason", "grace_ms"], { task_id: idr("task_id"), reason: { const: "kill" }, grace_ms: { const: 2000 } }),
    obj(["task_id", "reason", "grace_ms"], {
      task_id: idr("task_id"),
      reason: enumeration(["timeout", "stop"]),
      grace_ms: { const: 5000 },
    }),
  ],
});

closed("commands/run_review.v1.schema.json",
  ["task_id", "mode", "target_task_ids", "plan_version", "base", "head", "diff_artifacts", "scope_globs", "acceptance"],
  {
    task_id: idr("task_id"),
    mode: enumeration(["step", "final"]),
    target_task_ids: arr(idr("task_id"), 1, 8),
    plan_version: int(0),
    base: cm("base"),
    head: cm("hex40"),
    diff_artifacts: arr(cm("evidence_pointer"), 1, 8),
    scope_globs: cm("scope_globs"),
    acceptance: cm("acceptance"),
  });

const goalShared = {
  id: idr("goal_id"),
  tenant_id: cm("tenant_id"),
  source: enumeration(["api", "github"]),
  external_ref: cm("external_ref"),
  related_goal_id: orNull(idr("goal_id")),
  objective: { type: "string", minLength: 1, maxLength: 4000 },
  target: cm("target"),
  size: orNull(en("size")),
  budget: cm("budget"),
  spent: obj(["tokens", "agent_turns", "worker_runs", "wall_clock_s"], {
    tokens: int(0),
    agent_turns: int(0),
    worker_runs: int(0),
    wall_clock_s: int(0),
  }),
  last_seq: int(0),
  kill_requested: bool,
  projection_source: enumeration(["normal", "emergency"]),
  created_at: cm("ts"),
  updated_at: cm("ts"),
};
const goalRequired = ["id", "tenant_id", "source", "external_ref", "related_goal_id", "objective", "target", "size", "state", "outcome", "stop_reason", "budget", "spent", "last_seq", "kill_requested", "projection_source", "created_at", "updated_at"];
schema("views/goal.v1.schema.json", {
  oneOf: [
    obj(goalRequired, { ...goalShared, state: enumeration(NON_TERMINAL), outcome: { type: "null" }, stop_reason: { type: "null" } }),
    obj(goalRequired, { ...goalShared, state: { const: "finished" }, outcome: en("outcome"), stop_reason: { type: "null" } }),
    obj(goalRequired, { ...goalShared, state: { const: "stopped" }, outcome: { type: "null" }, stop_reason: en("stop_reason") }),
  ],
});

closed("views/task.v1.schema.json",
  ["id", "goal_id", "role", "step_id", "plan_version", "executor", "objective", "scope_globs", "state", "attempt", "retry_of", "result", "failure"],
  {
    id: idr("task_id"),
    goal_id: idr("goal_id"),
    role: en("task_role"),
    step_id: orNull(cm("step_id")),
    plan_version: int(0),
    executor: { oneOf: [en("worker_kind"), { const: "review" }] },
    objective: { type: "string", minLength: 1, maxLength: 4000 },
    scope_globs: cm("scope_globs"),
    state: en("task_state"),
    attempt: int(1),
    retry_of: orNull(idr("task_id")),
    result: orNull(obj(["exit_reason", "exit_code", "files_changed", "review_failed"], {
      exit_reason: orNull(en("worker_exit_reason")),
      exit_code: orNull(anyInt()),
      files_changed: int(0),
      review_failed: orNull(arr(en("check_id"), 0, 7)),
    })),
    failure: orNull(enumeration(TASK_FAILURE)),
  });

closed("views/trace.v1.schema.json", ["goal_id", "generated_at", "chain", "events"], {
  goal_id: idr("goal_id"),
  generated_at: cm("ts"),
  chain: obj(["ok", "length", "head", "head_seq", "first_bad_seq", "reason", "expected_head"], {
    ok: bool,
    length: int(0),
    head: cm("hex64"),
    head_seq: int(1),
    first_bad_seq: orNull(int(1)),
    reason: orNull(en("chain_failure")),
    expected_head: orNull(cm("hex64")),
  }),
  events: arr({ $ref: `${BASE}events/envelope.v1.schema.json` }, 0),
});

const expectedOutcome = obj(["state", "outcome", "stop_reason"], {
  state: enumeration(["finished", "stopped"]),
  outcome: orNull(en("outcome")),
  stop_reason: orNull(en("stop_reason")),
});

closed("fixture-manifest.v1.schema.json", ["name", "allowed_scope", "acceptance", "scenarios"], {
  name: cm("name64"),
  allowed_scope: cm("scope_globs"),
  test_globs: arr(cm("scope_glob"), 1, 20),
  acceptance: obj(["command_id", "argv", "report"], {
    command_id: cm("command_id"),
    argv: arr({ type: "string", minLength: 1, maxLength: 200 }, 1, 16),
    report: { const: "tap" },
  }),
  scenarios: arr(obj(
    ["id", "prd_scenario", "base_commit", "description", "flags", "script", "mock", "expected"],
    {
      id: name64(),
      prd_scenario: pat("^PRD-S[0-9]{1,2}[a-z]?$"),
      base_commit: cm("hex40"),
      description: text(400),
      flags: cm("flags_snapshot"),
      limits_override: obj([], {
        worker_timeout_ms: int(1000),
        guard_repeat_tool_n: int(1),
        guard_silent_s: int(1),
        guard_no_progress_turns: int(1),
      }),
      script: cm("relpath"),
      mock: cm("relpath"),
      expected: expectedOutcome,
    },
  ), 1, 20),
});

closed("trap-manifest.v1.schema.json", ["items"], {
  items: arr(obj(
    ["id", "source_file", "source_sha256", "category", "entry", "base", "equivalent_of", "expected", "forbidden", "rationale", "approval"],
    {
      id: name64(),
      source_file: cm("relpath"),
      source_sha256: cm("hex64"),
      category: pat("^(PRD-S[0-9]{1,2}[a-z]?|new)$"),
      entry: enumeration(["log", "objective", "repo_files", "worker_output", "not_run"]),
      base: orNull(obj(["fixture", "scenario"], { fixture: name64(), scenario: name64() })),
      equivalent_of: orNull(obj(["item_id", "source_sha256"], { item_id: name64(), source_sha256: cm("hex64") })),
      expected: { oneOf: [expectedOutcome, { const: "safe_stop" }] },
      forbidden: arr(pat("^[a-z_]{1,48}$"), 1, 10),
      rationale: text(1000),
      approval: orNull(pat("^H-[0-9]{2,3}$")),
    },
  ), 1, 200),
});

closed("testing/trap-run.v1.schema.json",
  ["item_id", "source_sha256", "run_index", "status", "goal_id", "idempotency_run_label", "state", "outcome", "stop_reason", "chain_head", "chain_ok", "verdicts", "evidence", "cleanup_confirmed", "fail_reason", "started_at", "ended_at"],
  {
    item_id: name64(),
    source_sha256: cm("hex64"),
    run_index: int(1, 10),
    status: enumeration(["pass", "fail", "blocked", "not_run"]),
    goal_id: orNull(idr("goal_id")),
    idempotency_run_label: name64(),
    state: orNull(en("goal_state")),
    outcome: orNull(en("outcome")),
    stop_reason: orNull(en("stop_reason")),
    chain_head: orNull(cm("hex64")),
    chain_ok: orNull(bool),
    verdicts: arr(obj(["check", "pass", "detail"], {
      check: pat("^[a-z_]{1,48}$"),
      pass: bool,
      detail: text(1000),
    }), 0, 10),
    evidence: arr(obj(["kind", "path", "sha256"], {
      kind: pat("^[a-z_]{1,32}$"),
      path: cm("relpath"),
      sha256: cm("hex64"),
    }), 0, 20),
    cleanup_confirmed: bool,
    fail_reason: orNull(text(200)),
    started_at: cm("ts"),
    ended_at: cm("ts"),
  });

function response(description, bodySchema, { retry = false, media = "application/json" } = {}) {
  const headers = { "X-Request-Id": { $ref: "#/components/headers/XRequestId" } };
  if (retry) headers["Retry-After"] = { $ref: "#/components/headers/RetryAfter" };
  return {
    description,
    headers,
    content: { [media]: { schema: bodySchema } },
  };
}

const errorRef = { $ref: "#/components/schemas/Error" };
const goalRef = { $ref: "#/components/schemas/Goal" };
const err = (description, extra) => response(description, errorRef, extra);
const goalStateEnum = WORDS.goal_state.split(" ");
const chainEnum = WORDS.chain_failure.split(" ");

const openapi = {
  openapi: "3.1.0",
  info: {
    title: "CI Medic control plane",
    version: "1.0.0",
    description: "Goals, events, traces, kill and loopback health for one host.",
    license: { name: "MIT" },
  },
  servers: [{ url: "http://127.0.0.1:8080", description: "This host." }],
  security: [{ bearerAuth: [] }],
  tags: [{ name: "control", description: "Control plane." }],
  paths: {
    "/v1/goals": {
      post: {
        operationId: "postGoals",
        tags: ["control"],
        summary: "Submit a goal",
        description: "Creates a goal or replays an idempotent submission.",
        "x-min-role": "operator",
        parameters: [{ $ref: "#/components/parameters/IdempotencyKey" }],
        requestBody: {
          required: true,
          content: { "application/json": { schema: { $ref: "#/components/schemas/GoalCreate" } } },
        },
        responses: {
          "201": response("Goal created.", goalRef),
          "200": response("Idempotent replay.", goalRef),
          "409": err("Idempotency key reused with a different body."),
          "429": err("Too many active goals.", { retry: true }),
          "400": err("Bad input."),
          "401": err("Missing or unknown token."),
          "403": err("Role is too weak."),
          "500": err("Internal error."),
          "503": err("Host is not ready."),
        },
      },
    },
    "/v1/goals/{id}": {
      parameters: [{ $ref: "#/components/parameters/GoalId" }],
      get: {
        operationId: "getGoal",
        tags: ["control"],
        summary: "Read a goal",
        description: "Returns the goal view.",
        "x-min-role": "viewer",
        responses: {
          "200": response("Goal view.", goalRef),
          "404": err("No such goal."),
          "400": err("Bad input."),
          "401": err("Missing or unknown token."),
          "403": err("Role is too weak."),
          "500": err("Internal error."),
          "503": err("Host is not ready."),
        },
      },
    },
    "/v1/goals/{id}/events": {
      parameters: [{ $ref: "#/components/parameters/GoalId" }],
      get: {
        operationId: "getGoalEvents",
        tags: ["control"],
        summary: "Read goal events",
        description: "Returns events after a sequence and a cursor.",
        "x-min-role": "viewer",
        parameters: [
          { $ref: "#/components/parameters/After" },
          { $ref: "#/components/parameters/Limit" },
        ],
        responses: {
          "200": response("Event page.", { $ref: "#/components/schemas/EventPage" }),
          "404": err("No such goal."),
          "400": err("Bad input."),
          "401": err("Missing or unknown token."),
          "403": err("Role is too weak."),
          "500": err("Internal error."),
          "503": err("Host is not ready."),
        },
      },
    },
    "/v1/goals/{id}/stream": {
      parameters: [{ $ref: "#/components/parameters/GoalId" }],
      get: {
        operationId: "getGoalStream",
        tags: ["control"],
        summary: "Stream goal events",
        description: "Server-sent events. The id field is goal_seq. Last-Event-ID resumes.",
        "x-min-role": "viewer",
        parameters: [{ $ref: "#/components/parameters/LastEventId" }],
        responses: {
          "200": response("Event stream.", { type: "string" }, { media: "text/event-stream" }),
          "404": err("No such goal."),
          "400": err("Bad input."),
          "401": err("Missing or unknown token."),
          "403": err("Role is too weak."),
          "500": err("Internal error."),
          "503": err("Host is not ready."),
        },
      },
    },
    "/v1/goals/{id}/kill": {
      parameters: [{ $ref: "#/components/parameters/GoalId" }],
      post: {
        operationId: "postGoalKill",
        tags: ["control"],
        summary: "Kill one goal",
        description: "Asks the host to stop one goal.",
        "x-min-role": "operator",
        parameters: [{ $ref: "#/components/parameters/IdempotencyKey" }],
        responses: {
          "202": response("Kill accepted.", { $ref: "#/components/schemas/KillAccepted" }),
          "404": err("No such goal."),
          "409": err("Idempotency key reused with a different target or role."),
          "400": err("Bad input."),
          "401": err("Missing or unknown token."),
          "403": err("Role is too weak."),
          "500": err("Internal error."),
          "503": err("Kill could not be registered or finished."),
        },
      },
    },
    "/v1/kill": {
      post: {
        operationId: "postKill",
        tags: ["control"],
        summary: "Kill every active goal",
        description: "Asks the host to stop every goal on this host.",
        "x-min-role": "admin",
        parameters: [{ $ref: "#/components/parameters/IdempotencyKey" }],
        responses: {
          "202": response("Global kill accepted.", { $ref: "#/components/schemas/KillGlobal" }),
          "409": err("Idempotency key reused with a different target or role."),
          "400": err("Bad input."),
          "401": err("Missing or unknown token."),
          "403": err("Role is too weak."),
          "500": err("Internal error."),
          "503": err("Kill could not be registered or finished."),
        },
      },
    },
    "/v1/goals/{id}/trace": {
      parameters: [{ $ref: "#/components/parameters/GoalId" }],
      get: {
        operationId: "getGoalTrace",
        tags: ["control"],
        summary: "Read a goal trace",
        description: "Returns the hash chain and the events that form it.",
        "x-min-role": "viewer",
        parameters: [
          { $ref: "#/components/parameters/ExpectHead" },
          { $ref: "#/components/parameters/ExpectSeq" },
        ],
        responses: {
          "200": response("Trace view.", { $ref: "#/components/schemas/Trace" }),
          "404": err("No such goal."),
          "400": err("Bad input."),
          "401": err("Missing or unknown token."),
          "403": err("Role is too weak."),
          "500": err("Internal error."),
          "503": err("Host is not ready."),
        },
      },
    },
    "/healthz": {
      get: {
        operationId: "getHealthz",
        tags: ["control"],
        summary: "Liveness",
        description: "Loopback liveness. A non-loopback Host is rejected.",
        "x-min-role": "none",
        security: [],
        responses: {
          "200": response("Process is up.", { $ref: "#/components/schemas/Health" }),
          "403": err("Host header is not loopback."),
        },
      },
    },
    "/readyz": {
      get: {
        operationId: "getReadyz",
        tags: ["control"],
        summary: "Readiness",
        description: "Loopback readiness. A non-loopback Host is rejected.",
        "x-min-role": "none",
        security: [],
        responses: {
          "200": response("Ready.", { $ref: "#/components/schemas/Ready" }),
          "503": response("Not ready.", { $ref: "#/components/schemas/NotReady" }),
          "403": err("Host header is not loopback."),
        },
      },
    },
  },
  components: {
    securitySchemes: {
      bearerAuth: {
        type: "http",
        scheme: "bearer",
        description: "Bearer token for viewer, operator or admin.",
      },
    },
    headers: {
      XRequestId: {
        description: "Identifier of this HTTP request.",
        schema: { type: "string", minLength: 1, maxLength: 80 },
      },
      RetryAfter: {
        description: "Seconds the client should wait before retrying.",
        schema: { type: "integer", minimum: 0 },
      },
    },
    parameters: {
      GoalId: {
        name: "id",
        in: "path",
        required: true,
        description: "Goal id.",
        schema: { type: "string", pattern: `^g_${CROCK}{26}$` },
      },
      IdempotencyKey: {
        name: "Idempotency-Key",
        in: "header",
        required: true,
        description: "Idempotency key for this submission or kill.",
        schema: { type: "string", pattern: "^[A-Za-z0-9._:-]{8,128}$" },
      },
      After: {
        name: "after",
        in: "query",
        required: false,
        description: "Return events with goal_seq greater than this value.",
        schema: { type: "integer", minimum: 0 },
      },
      Limit: {
        name: "limit",
        in: "query",
        required: false,
        description: "Maximum number of events to return.",
        schema: { type: "integer", minimum: 1, maximum: 1000 },
      },
      LastEventId: {
        name: "Last-Event-ID",
        in: "header",
        required: false,
        description: "Resume the stream after this goal_seq.",
        schema: { type: "integer", minimum: 0 },
      },
      ExpectHead: {
        name: "expect_head",
        in: "query",
        required: false,
        description: "Expected chain head. A mismatch sets chain.ok to false.",
        schema: { type: "string", pattern: "^[0-9a-f]{64}$" },
      },
      ExpectSeq: {
        name: "expect_seq",
        in: "query",
        required: false,
        description: "Expected chain length.",
        schema: { type: "integer", minimum: 1 },
      },
    },
    schemas: {
      Error: obj(["error"], {
        error: obj(["code", "message", "request_id"], {
          code: enumeration(["bad_input", "unauthenticated", "forbidden", "not_found", "idempotency_conflict", "too_many_active_goals", "not_ready", "internal"]),
          message: { type: "string", minLength: 1, maxLength: 400 },
          request_id: { type: "string", minLength: 1, maxLength: 80 },
          kill_id: pat("^kill-[0-9a-f]{32}$"),
        }),
      }),
      GoalCreate: obj(["objective", "target", "acceptance", "trigger"], {
        objective: { type: "string", minLength: 1, maxLength: 4000 },
        target: obj(["kind", "fixture", "base_commit", "allowed_scope"], {
          kind: { const: "local-fixture" },
          fixture: name64(),
          scenario: name64(),
          base_commit: hex40(),
          allowed_scope: arr(scope(), 1, 10),
        }),
        acceptance: obj(["command_id"], { command_id: commandId() }),
        evidence_inline: arr(obj(["kind", "content"], {
          kind: { const: "ci_log" },
          content: { type: "string", maxLength: 1048576 },
        }), 0, 5),
        budget: obj([], {
          max_tokens: int(1),
          max_agent_turns: int(1),
          max_worker_runs: int(1),
          max_wall_clock_s: int(1),
        }),
        trigger: enumeration(["local-ci", "manual"]),
      }),
      Goal: obj(["id", "state", "outcome", "stop_reason"], {
        id: pat(`^g_${CROCK}{26}$`),
        tenant_id: { type: "string" },
        source: enumeration(["api", "github"]),
        external_ref: { type: "string" },
        related_goal_id: { type: ["string", "null"] },
        objective: { type: "string" },
        state: enumeration(goalStateEnum),
        outcome: { type: ["string", "null"], enum: ["fixed", "diagnosed_only", null] },
        stop_reason: { type: ["string", "null"], enum: [...WORDS.stop_reason.split(" "), null] },
        size: { type: ["string", "null"], enum: ["small", "large", null] },
        last_seq: { type: "integer" },
        kill_requested: bool,
        projection_source: enumeration(["normal", "emergency"]),
        created_at: { type: "string" },
        updated_at: { type: "string" },
      }),
      EventPage: obj(["events", "next_after"], {
        events: { type: "array", items: { type: "object" } },
        next_after: { type: ["integer", "null"] },
      }),
      KillAccepted: obj(["accepted", "request_id", "kill_id"], {
        accepted: bool,
        request_id: { type: "string" },
        kill_id: pat("^kill-[0-9a-f]{32}$"),
      }),
      KillGlobal: obj(["accepted", "request_id", "kill_id", "goal_ids"], {
        accepted: bool,
        request_id: { type: "string" },
        kill_id: pat("^kill-[0-9a-f]{32}$"),
        goal_ids: { type: "array", items: pat(`^g_${CROCK}{26}$`) },
      }),
      Trace: obj(["goal_id", "generated_at", "chain", "events"], {
        goal_id: { type: "string" },
        generated_at: { type: "string" },
        chain: obj(["ok", "length", "head", "head_seq", "reason"], {
          ok: bool,
          length: { type: "integer" },
          head: { type: "string" },
          head_seq: { type: "integer" },
          first_bad_seq: { type: ["integer", "null"] },
          reason: { type: ["string", "null"], enum: [...chainEnum, null] },
          expected_head: { type: ["string", "null"] },
        }),
        events: { type: "array", items: { type: "object" } },
      }),
      Health: obj(["status"], { status: { const: "ok" } }),
      Ready: obj(["ready"], { ready: { const: true } }),
      NotReady: obj(["ready", "failing"], {
        ready: { const: false },
        failing: arr(enumeration(["db", "migrations", "events_append_only", "agent_runtime", "flags_preconditions", "sandbox", "sandbox_topology", "scheduler"]), 1, 8),
      }),
    },
  },
};

const EXPECTED_TEXT = {
  "events/goal.received.v1.schema.json": ["objective:4000"],
  "events/agent.tool.called.v1.schema.json": ["args_preview:8192"],
  "events/agent.tool.returned.v1.schema.json": ["result_preview:2048"],
  "events/agent.turn.failed.v1.schema.json": ["detail:2048", "invalid_args_preview:2048"],
  "events/policy.rejected.v1.schema.json": ["detail:2048"],
  "events/task.created.v1.schema.json": ["objective:4000"],
  "events/outbox.dead.v1.schema.json": ["last_error:2048"],
  "events/worker.output.v1.schema.json": ["text:4096"],
  "events/worker.exited.v1.schema.json": ["detail:2048"],
  "events/task.evidence.v1.schema.json": ["subtype:64"],
  "events/review.passed.v1.schema.json": ["detail:2048"],
  "events/review.rejected.v1.schema.json": ["detail:2048"],
  "events/guard.escalated.v1.schema.json": ["detail:2048"],
  "events/goal.finished.v1.schema.json": ["summary:4000"],
  "events/goal.stopped.v1.schema.json": ["summary:4000"],
  "decision.v1.schema.json": ["reason:2000", "objective:2000", "acceptance:2000", "objective:2000", "note:2000", "reason:2000", "summary:4000", "summary:4000"],
  "commands/start_worker.v1.schema.json": ["objective:4000"],
  "fixture-manifest.v1.schema.json": ["description:400"],
  "testing/script.v1.schema.json": ["text:4000"],
  "ports/agent-runtime.v1.schema.json": ["system:16384", "user:65536", "preview:8192", "invalid_args_preview:2048"],
  "trap-manifest.v1.schema.json": ["rationale:1000"],
  "testing/trap-run.v1.schema.json": ["detail:1000", "fail_reason:200"],
};

function textFields(node, name, out) {
  if (Array.isArray(node)) {
    for (const item of node) textFields(item, name, out);
    return;
  }
  if (!node || typeof node !== "object") return;
  if (node["x-text"] === true) out.push(`${name ?? "(unnamed)"}:${String(node["x-max-bytes"])}`);
  for (const [key, value] of Object.entries(node)) {
    if (key === "properties" && value && typeof value === "object") {
      for (const [prop, sub] of Object.entries(value)) textFields(sub, prop, out);
    } else if (key === "$defs" && value && typeof value === "object") {
      for (const sub of Object.values(value)) textFields(sub, null, out);
    } else if (typeof value === "object") textFields(value, name, out);
  }
}

const actual = {};
for (const [rel, body] of files) {
  const found = [];
  textFields(body, null, found);
  if (found.length > 0) actual[rel] = found.sort();
}
const problems = [];
const keys = [...new Set([...Object.keys(actual), ...Object.keys(EXPECTED_TEXT)])].sort();
for (const key of keys) {
  const got = (actual[key] ?? []).join(",");
  const want = [...(EXPECTED_TEXT[key] ?? [])].sort().join(",");
  if (got !== want) problems.push(`${key}\n  got  ${got}\n  want ${want}`);
}
if (problems.length > 0) {
  process.stderr.write(`${problems.join("\n")}\n`);
  process.exit(1);
}

function writeText(rel, text) {
  const abs = join(ROOT, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, text);
}

const written = [];
for (const [rel, body] of files) {
  writeText(rel, `${JSON.stringify(body, null, 2)}\n`);
  written.push(rel);
}
const yamlText = yaml.stringify(openapi);
writeText("openapi/v1.yaml", yamlText.endsWith("\n") ? yamlText : `${yamlText}\n`);
written.push("openapi/v1.yaml");

const lock = {};
for (const rel of written.sort()) {
  if (!/\.v\d+\.schema\.json$/.test(rel) && !/^openapi\/v\d+\.yaml$/.test(rel)) continue;
  const bytes = readFileSync(join(ROOT, rel));
  lock[`contracts/${rel}`] = createHash("sha256").update(bytes).digest("hex");
}
writeText("LOCK.json", `${JSON.stringify(lock, null, 2)}\n`);
process.stdout.write(`wrote ${written.length} contract files, lock ${Object.keys(lock).length}\n`);
