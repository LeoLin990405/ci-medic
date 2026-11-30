// C3-GOAL-01a, C3-GOAL-01b, C3-GOAL-02a (specs/goal-factory.md)
import { expect, it } from "vitest";
import { errorText, validateEvent } from "../../helpers/sut.js";
import { C3_BUDGET, LIMIT_KEYS, aGoalCmd } from "../../helpers/c3/defaults.js";
import { GoalRun } from "../../helpers/c3/run.js";
import { DEPS, orch } from "../../helpers/c3/sut.js";
import { S } from "./cases/common.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const PAYLOAD_KEYS = [
  "source", "external_ref", "trigger", "objective", "target", "acceptance", "budget", "limits_snapshot", "worker_kind",
  "sandbox_kind", "flags_snapshot", "evidence", "mock_output", "request_hash",
];
const FLAG_KEYS = ["review.llm", "sandbox.container", "telemetry.otlp", "trigger.github", "worker.real", "workflow.large"];

it(`Scenario: ${S.GOAL01A}`, async () => {
  const Goal = await orch("Goal");
  const projection = await orch("projection");
  const run = await GoalRun.empty(); // only for the storage fields the test assigns
  const cmd = aGoalCmd({ budget_request: { max_tokens: 1000 } });
  const out = Goal.create(cmd, DEPS);

  expect(Object.keys(out).sort(), "no effect other than the draft").toEqual(["draft", "ok"]);
  expect(out.ok).toBe(true);
  const draft = out.draft;
  expect(draft.type).toBe("goal.received");
  expect(draft.v).toBe(1);
  expect(draft.actor).toBe("operator:operator");
  expect(draft.causation_id).toBeNull();
  expect(draft.idem_key).toBe("root:goal.received");
  expect(draft.task_id ?? null).toBeNull();

  const p = draft.payload;
  expect(Object.keys(p).sort()).toEqual([...PAYLOAD_KEYS].sort());
  expect(p.budget).toEqual({ ...C3_BUDGET(), max_tokens: 1000 });
  expect(Object.keys(p.limits_snapshot).sort()).toEqual([...LIMIT_KEYS].sort());
  expect(p.limits_snapshot.guard_output_bytes_max).toBe(cmd.defaults.limits.guard_output_bytes_max);
  expect(p.limits_snapshot.max_plan_steps).toBeLessThanOrEqual(2);
  expect(Object.keys(p.flags_snapshot).sort()).toEqual(FLAG_KEYS);
  expect(p.flags_snapshot).toEqual(cmd.flags_snapshot);
  expect(p.target.allowed_scope).toEqual(["src/**"]);

  // the draft passes the C1 validator once the storage fields are filled in
  const envelope = run.completeDraft(draft);
  const v = await validateEvent(envelope);
  expect(v.ok, errorText(v)).toBe(true);

  // rehydrating the completed event gives phase = classify
  expect(projection(Goal.rehydrate([envelope], DEPS)).state).toBe("classify");
});

const ROWS: Array<[string, (cmd: Any) => void, string, string]> = [
  ["budget-above", (c) => (c.budget_request = { max_worker_runs: 100 }), "/budget_request/max_worker_runs", "budget_above_default"],
  ["scope-empty", (c) => (c.target.allowed_scope = []), "/target/allowed_scope", "scope_empty"],
  ["scope-parent", (c) => (c.target.allowed_scope = ["../x/**"]), "/target/allowed_scope/0", "parent_segment"],
  ["scope-git", (c) => (c.target.allowed_scope = ["src/vendor/.git/**"]), "/target/allowed_scope/0", "protected_path"],
  ["limit-missing", (c) => delete c.defaults.limits.turn_token_reserve, "/limits_snapshot/turn_token_reserve", "missing_limit"],
  ["output-limit-missing", (c) => delete c.defaults.limits.guard_output_bytes_max, "/limits_snapshot/guard_output_bytes_max", "missing_limit"],
  ["output-limit-small", (c) => (c.defaults.limits.guard_output_bytes_max = 512), "/limits_snapshot/guard_output_bytes_max", "limit_out_of_range"],
  ["plan-steps", (c) => (c.defaults.limits.max_plan_steps = 4), "/limits_snapshot/max_plan_steps", "plan_steps_above_v1_limit"],
  ["flag-missing", (c) => delete c.flags_snapshot["workflow.large"], "/flags_snapshot", "missing_flag"],
  ["actor-bad", (c) => (c.actor = "super-agent"), "/actor", "actor_not_allowed"],
];

for (const [row, mutate, path, code] of ROWS) {
  it(`Scenario: ${S.GOAL01B} [${row}]`, async () => {
    const Goal = await orch("Goal");
    const cmd = aGoalCmd();
    mutate(cmd);
    const out = Goal.create(cmd, DEPS);
    expect(out?.ok, row).toBe(false);
    expect(out?.draft, "no draft is returned").toBeUndefined();
    const errors: Any[] = out?.errors ?? [];
    expect(errors.some((e) => e?.path === path && e?.code === code), `${row}: ${JSON.stringify(errors)}`).toBe(true);
  });
}

it(`Scenario: ${S.GOAL02A}`, async () => {
  const run = await GoalRun.start();
  run.toFinished(); // small → fixed
  const rehydrated = run.m.Goal.rehydrate(run.events, run.deps);
  expect(rehydrated && typeof rehydrated === "object", "a state is returned").toBe(true);
  expect(Object.keys(rehydrated), "no effects").not.toContain("effects");
  expect(Object.keys(rehydrated), "no drafts").not.toContain("drafts");
  expect(rehydrated).toEqual(run.state); // equal to stepping the events one by one
  expect(run.phase()).toBe("finished");
});
