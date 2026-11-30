// C1-CON-01, C1-CON-02 (specs/contracts-v1.md)
import { expect, it } from "vitest";
import { validate } from "../../../helpers/sut.js";
import { CROCKFORD, aDecision } from "../../../helpers/builders.js";

// ---------- C1-CON-01a ----------
const CON01A = "C1-CON-01a identifier formats";
const PREFIX: Record<string, string> = { goal_id: "g_", task_id: "t_", event_id: "e_", outbox_id: "o_", request_id: "r_", turn_id: "turn_" };
const KINDS = Object.keys(PREFIX);
const idDef = (kind: string) => `ids.schema.json#/$defs/${kind}`;

function randomBody(seed: number): string {
  let s = seed;
  let out = "";
  for (let i = 0; i < 26; i++) {
    s = (s * 48271) % 2147483647;
    out += CROCKFORD[s % 32];
  }
  return out;
}

async function expectAll(kind: string, values: unknown[], ok: boolean) {
  for (const v of values) {
    const r = await validate(idDef(kind), v);
    expect(r.ok, `${kind} ${JSON.stringify(v)}`).toBe(ok);
  }
}

it(`Scenario: ${CON01A} [valid]`, async () => {
  for (const kind of KINDS) {
    const p = PREFIX[kind] as string;
    await expectAll(kind, [`${p}${"0".repeat(26)}`, `${p}${"Z".repeat(26)}`, `${p}${randomBody(kind.length * 7919)}`], true);
  }
  await expectAll("kill_id", [`kill-${"0123456789abcdef".repeat(2)}`], true);
});

it(`Scenario: ${CON01A} [lower]`, async () => {
  for (const kind of KINDS) await expectAll(kind, [`${PREFIX[kind]}${randomBody(11).toLowerCase()}`], false);
  await expectAll("kill_id", [`kill-${"ABCDEF0123456789".repeat(2)}`], false);
});

it(`Scenario: ${CON01A} [length]`, async () => {
  for (const kind of KINDS) await expectAll(kind, [`${PREFIX[kind]}${"0".repeat(25)}`, `${PREFIX[kind]}${"0".repeat(27)}`], false);
  await expectAll("kill_id", [`kill-${"a".repeat(31)}`, `kill-${"a".repeat(33)}`], false);
});

it(`Scenario: ${CON01A} [letters]`, async () => {
  for (const kind of KINDS) {
    await expectAll(kind, ["I", "L", "O", "U"].map((ch) => `${PREFIX[kind]}${"0".repeat(25)}${ch}`), false);
  }
});

it(`Scenario: ${CON01A} [prefix]`, async () => {
  const body = "0".repeat(26);
  await expectAll("task_id", [`g_${body}`], false);
  for (const kind of KINDS) {
    const others = Object.entries(PREFIX).filter(([k]) => k !== kind).map(([, p]) => `${p}${body}`);
    await expectAll(kind, others, false);
  }
});

it(`Scenario: ${CON01A} [empty]`, async () => {
  for (const kind of [...KINDS, "kill_id"]) await expectAll(kind, ["", "  ", null, 1], false);
});

// ---------- C1-CON-02a ----------
const CON02A = "C1-CON-02a enumeration membership";
const ENUMS: Record<string, string> = {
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
  mock_mode: "patch hang hang_ignore_term crash edit_tests out_of_scope noop loop_tool silent_hang slow_progress flood_output",
};

it(`Scenario: ${CON02A}`, async () => {
  expect(ENUMS.stop_reason?.split(" ")).toHaveLength(16);
  const failures: string[] = [];
  for (const [name, list] of Object.entries(ENUMS)) {
    const members = list.split(" ");
    for (const v of members) if (!(await validate(`enums.schema.json#/$defs/${name}`, v)).ok) failures.push(`${name}: ${v} rejected`);
    const outsiders = ["timeout", "SMALL", "", "__not_a_member__", members[0]?.toUpperCase() ?? "X"].filter((v) => !members.includes(v));
    for (const v of outsiders) if ((await validate(`enums.schema.json#/$defs/${name}`, v)).ok) failures.push(`${name}: ${JSON.stringify(v)} accepted`);
  }
  expect(failures).toEqual([]);

  const allowedStop = await validate("decision.v1.schema.json", aDecision("stop", { reason_code: "policy_denied", summary: "out of scope" }));
  expect(allowedStop.ok, "a stop decision with an agent_stop_reason is valid").toBe(true);
  for (const reason of ["kill_switch", "sandbox_unavailable"]) {
    const r = await validate("decision.v1.schema.json", aDecision("stop", { reason_code: reason, summary: "x" }));
    expect(r.ok, `stop with ${reason}`).toBe(false);
  }
});
