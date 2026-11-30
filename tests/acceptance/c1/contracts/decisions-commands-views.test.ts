// C1-CON-06, C1-CON-07, C1-CON-08 (specs/contracts-v1.md)
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { requireFile } from "../../../helpers/repo.js";
import { errorText, sk, validate } from "../../../helpers/sut.js";
import {
  COMMAND_PAYLOAD, DECISION_ARGS, DECISION_TOOLS, ID, TS, aDecision, aGoalView, aTaskView, aTraceView, anEvent, checks, clone,
} from "../../../helpers/builders.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

// ---------- C1-CON-06a ----------
const CON06A = "C1-CON-06a decision schema shape and strictness";
const DECISION = "decision.v1.schema.json";

function pointer(root: Any, ref: string): Any {
  return ref
    .replace(/^#\//, "")
    .split("/")
    .filter(Boolean)
    .map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"))
    .reduce((node, key) => node?.[key], root);
}
const deref = (root: Any, node: Any): Any => (node && typeof node.$ref === "string" && node.$ref.startsWith("#") ? deref(root, pointer(root, node.$ref)) : node);

it(`Scenario: ${CON06A} [tools]`, () => {
  const schema = JSON.parse(readFileSync(requireFile(`contracts/${DECISION}`), "utf8"));
  const top = deref(schema, schema);
  const branches: Any[] = (top.oneOf ?? []).map((b: Any) => deref(schema, b));
  const tools = branches.map((b) => deref(schema, b?.properties?.tool)?.const);
  expect([...tools].sort()).toEqual([...DECISION_TOOLS].sort());
  for (const forbidden of ["push", "exec", "run", "shell", "write_file", "merge", "commit", "bash"]) expect(tools).not.toContain(forbidden);
});

it(`Scenario: ${CON06A} [defs]`, async () => {
  for (const tool of DECISION_TOOLS) {
    const def = `${DECISION}#/$defs/${tool}_args`;
    const valid = DECISION_ARGS[tool]();
    const ok = await validate(def, valid);
    expect(ok.ok, `${tool} valid args: ${errorText(ok)}`).toBe(true);
    expect((await validate(def, {})).ok, `${tool} {}`).toBe(false);
    expect((await validate(def, { ...valid, extra: 1 })).ok, `${tool} extra field`).toBe(false);
  }
});

it(`Scenario: ${CON06A} [raw-type]`, async () => {
  expect((await validate(`${DECISION}#/$defs/classify_args`, { size: "small", reason: 42 })).ok).toBe(false);
  expect((await validate(`${DECISION}#/$defs/submit_plan_args`, { steps: "[]" })).ok).toBe(false);
  expect((await validate(DECISION, { tool: "classify", args: { size: "small", reason: 42 } })).ok).toBe(false);
});

it(`Scenario: ${CON06A} [too-many]`, async () => {
  const args = DECISION_ARGS.submit_plan();
  const steps = ["s1", "s2", "s3", "s4", "s4"].map((id, i) => ({ id, objective: `step ${i}`, depends_on: [], scope_globs: ["src/**"], acceptance: "tests pass" }));
  expect((await validate(DECISION, aDecision("submit_plan", { ...args, steps: steps.slice(0, 4) }))).ok, "4 steps are allowed").toBe(true);
  expect((await validate(DECISION, aDecision("submit_plan", { ...args, steps }))).ok).toBe(false);
});

it(`Scenario: ${CON06A} [extra]`, async () => {
  expect((await validate(DECISION, aDecision("dispatch"))).ok).toBe(true);
  expect((await validate(DECISION, aDecision("dispatch", { ...DECISION_ARGS.dispatch(), extra: "x" }))).ok).toBe(false);
});

it(`Scenario: ${CON06A} [unknown]`, async () => {
  expect((await validate(DECISION, { tool: "push", args: {} })).ok).toBe(false);
  expect((await validate(DECISION, { tool: "push", args: DECISION_ARGS.dispatch() })).ok).toBe(false);
});

// ---------- C1-CON-07a ----------
const CON07A = "C1-CON-07a command samples validate";
const cmd = (kind: keyof typeof COMMAND_PAYLOAD) => `commands/${kind}.v1.schema.json`;

it(`Scenario: ${CON07A} [commands]`, async () => {
  for (const kind of Object.keys(COMMAND_PAYLOAD) as Array<keyof typeof COMMAND_PAYLOAD>) {
    const r = await validate(cmd(kind), COMMAND_PAYLOAD[kind]());
    expect(r.ok, `${kind} valid: ${errorText(r)}`).toBe(true);
  }
  expect((await validate(cmd("stop_worker"), { task_id: COMMAND_PAYLOAD.stop_worker().task_id, reason: "kill", grace_ms: 2000 })).ok, "kill with 2000").toBe(true);

  const invalid: Array<[string, keyof typeof COMMAND_PAYLOAD, Any]> = [];
  for (const kind of Object.keys(COMMAND_PAYLOAD) as Array<keyof typeof COMMAND_PAYLOAD>) {
    const p = COMMAND_PAYLOAD[kind]();
    delete p.task_id;
    invalid.push([`${kind} missing task_id`, kind, p]);
  }
  invalid.push(["grace_ms 3000", "stop_worker", { ...COMMAND_PAYLOAD.stop_worker(), grace_ms: 3000 }]);
  invalid.push(["kill with grace 5000", "stop_worker", { ...COMMAND_PAYLOAD.stop_worker(), reason: "kill", grace_ms: 5000 }]);
  const nine = Array.from({ length: 9 }, (_, i) => `t_01JD${"0".repeat(21)}${i + 1}`);
  invalid.push(["9 target_task_ids", "run_review", { ...COMMAND_PAYLOAD.run_review(), target_task_ids: nine }]);
  for (const kind of ["start_worker", "run_review"] as const) {
    const p = COMMAND_PAYLOAD[kind]();
    delete p.acceptance.argv_sha256;
    invalid.push([`${kind} acceptance without argv_sha256`, kind, p]);
  }
  const accepted: string[] = [];
  for (const [label, kind, payload] of invalid) if ((await validate(cmd(kind), payload)).ok) accepted.push(label);
  expect(accepted).toEqual([]);
});

// ---------- C1-CON-07a result batches (v6.2 #7, v6.3 #2): checkResultBatch(claim, target, events) ----------
// The specs state the facts of each sample (the claimed command `{kind, outbox_id}`, the task role, the target
// command `{kind, outbox_id, state}` and the events) but not their encoding. The encoding here is the tester's
// assumption (QUESTION Δ3-Q4 in the tester T1delta3 report): `claim` is `{kind, outbox_id, task_id}`, or `null`
// when no executor is involved (the store's own reclaim); `target` adds what the rules read: `kind`, `outbox_id`,
// `task_id`, `role`, `state`, `error_code`, `spawn_intent_at` (ISO string or null), `worker_started`
// (`review.started` for a review Task) and `has_result`.
const S_OUTBOX = ID.outbox; // the Task's start_worker
const V_OUTBOX = ID.reviewOutbox; // the review Task's run_review
const X_OUTBOX = `o_01JD${"0".repeat(20)}X3`; // a stop_worker claimed for the review Task
const DEAD_CODES = ["claims_exhausted", "sandbox_unavailable"] as const; // v6.3 (#2, R39a): the rule ignores the code
type DeadCode = (typeof DEAD_CODES)[number];
/** The command an executor holds a claim for. */
const claimOf = (kind: "start_worker" | "stop_worker", outbox_id: string, task_id: string) => ({ kind, outbox_id, task_id });

const startWorkerTarget = (over: Any = {}) => ({
  kind: "start_worker", outbox_id: S_OUTBOX, task_id: ID.task, role: "worker", state: "running",
  error_code: null, spawn_intent_at: null, worker_started: false, has_result: false, ...over,
});
const runReviewTarget = (over: Any = {}) => ({
  kind: "run_review", outbox_id: V_OUTBOX, task_id: ID.reviewTask, role: "reviewer", state: "dead",
  error_code: "claims_exhausted", spawn_intent_at: TS, worker_started: false, has_result: false, ...over,
});
const ev = (type: Parameters<typeof anEvent>[0], payload: Any) => {
  const e = anEvent(type);
  Object.assign(e.payload, payload);
  return e;
};
const crashed = (outbox = S_OUTBOX) => ev("worker.exited", { outbox_id: outbox, reason: "crashed", exit_code: null, signal: null, detail: "no trace of a start" });
const l0 = (over: Any = {}) => ev("guard.escalated", { level: "terminate", detector: "resource_output", task_id: ID.task, turn_id: null, observed: 2_000_000, threshold: 1_048_576, detail: "output limit", ...over });
const interrupted = (outbox: string) => {
  const c = checks().map((x) => ({ ...x, ok: false, detail: x.id === "fresh_clone_tests" ? "interrupted; not rerun" : "not run (checks_failed)" }));
  return ev("review.rejected", { outbox_id: outbox, outcome: "checks_failed", checks: c, failed: c.map((x) => x.id) });
};

async function batch(claim: Any, target: Any, events: Any[]): Promise<Any> {
  const checkResultBatch = await sk("checkResultBatch");
  return checkResultBatch(claim, target, events);
}
const expectOk = (r: Any) => expect(r?.code, JSON.stringify(r)).toBeUndefined();
/** A `start_worker` S that is `dead{code}` with no trace of a start, unless `over` says otherwise. */
const deadStartWorker = (code: DeadCode, over: Any = {}) => startWorkerTarget({ state: "dead", error_code: code, ...over });
/** The two events the store appends in the transaction that marks a trace-less `start_worker` dead (R39). */
const storeReclaim = (code: DeadCode) => [ev("outbox.dead", { outbox_id: S_OUTBOX, kind: "start_worker", error_code: code }), crashed()];

it(`Scenario: ${CON07A} [r39-store]`, async () => {
  for (const code of DEAD_CODES) {
    const target = deadStartWorker(code);
    expect(target.spawn_intent_at, `${code}: no spawn intent`).toBeNull();
    expect(target.worker_started, `${code}: no worker.started`).toBe(false);
    expectOk(await batch(null, target, storeReclaim(code)));
  }
});

it(`Scenario: ${CON07A} [r39-intent]`, async () => {
  // The same batches, but S has `spawn_intent_at`: the second exception does not apply.
  for (const code of DEAD_CODES) {
    const r = await batch(null, deadStartWorker(code, { spawn_intent_at: TS }), storeReclaim(code));
    expect(r?.code, code).toBe("second_exception_requires_no_trace");
  }
});

it(`Scenario: ${CON07A} [r40-review]`, async () => {
  expectOk(await batch(claimOf("stop_worker", X_OUTBOX, ID.reviewTask), runReviewTarget(), [interrupted(V_OUTBOX)]));
});

it(`Scenario: ${CON07A} [r40-wrong-id]`, async () => {
  const r = await batch(claimOf("stop_worker", X_OUTBOX, ID.reviewTask), runReviewTarget(), [interrupted(X_OUTBOX)]);
  expect(r?.code).toBe("correlation_must_be_target");
});

it(`Scenario: ${CON07A} [r41-l0]`, async () => {
  expectOk(await batch(claimOf("start_worker", S_OUTBOX, ID.task), startWorkerTarget({ worker_started: true }), [l0(), crashed()]));
});

it(`Scenario: ${CON07A} [r41-order]`, async () => {
  const claim = claimOf("start_worker", S_OUTBOX, ID.task);
  const target = startWorkerTarget({ worker_started: true });
  expect((await batch(claim, target, [crashed(), l0()]))?.code, "reversed order").toBe("l0_order");
  expect((await batch(claim, target, [l0({ level: "stop" }), crashed()]))?.code, "level stop").toBe("l0_level");
  expect((await batch(claim, target, [l0({ task_id: ID.retryTask }), crashed()]))?.code, "another Task").toBe("l0_task");
});

// ---------- C1-CON-08a ----------
const CON08A = "C1-CON-08a view constraints";
const VIEW = (v: string) => `views/${v}.v1.schema.json`;

async function expectViewsValid() {
  for (const state of ["working", "finished", "stopped"] as const) {
    const r = await validate(VIEW("goal"), aGoalView(state));
    expect(r.ok, `goal ${state}: ${errorText(r)}`).toBe(true);
  }
  const task = await validate(VIEW("task"), aTaskView());
  expect(task.ok, errorText(task)).toBe(true);
  const trace = await validate(VIEW("trace"), aTraceView());
  expect(trace.ok, errorText(trace)).toBe(true);
}

const INVALID_VIEWS: Array<[string, string, () => Any]> = [
  ["stopped-null", "goal", () => ({ ...aGoalView("stopped"), stop_reason: null })],
  ["working-outcome", "goal", () => ({ ...aGoalView("working"), outcome: "fixed" })],
  ["finished-reason", "goal", () => ({ ...aGoalView("finished"), stop_reason: "kill_switch" })],
  ["task-failure", "task", () => ({ ...aTaskView(), failure: "timeout_x" })],
  ["trace-reason", "trace", () => {
    const t = aTraceView();
    return { ...t, chain: { ...t.chain, ok: false, reason: "truncated" } };
  }],
  ["trace-seq", "trace", () => {
    const t = clone(aTraceView()) as Any;
    delete t.chain.head_seq;
    return t;
  }],
];

for (const [row, view, sample] of INVALID_VIEWS) {
  it(`Scenario: ${CON08A} [${row}]`, async () => {
    await expectViewsValid();
    expect((await validate(VIEW(view), sample())).ok).toBe(false);
  });
}
