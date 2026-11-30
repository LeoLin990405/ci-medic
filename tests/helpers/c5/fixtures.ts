// Scenario data for the C5 acceptance tests: Goals A, B (same tenant) and C (another tenant), each
// carrying a unique marker in its objective, CI log, task results and events (C5-CTX-01a). Synthetic
// and low-entropy: no secret-shaped literal lives here; synthetic keys are assembled at run time by
// tests/helpers/synth.ts.
import { c5Event, c5Limits, COMMIT_A, COMMIT_B, c5id, GOAL_A, GOAL_B, GOAL_C, TASK_A1, TASK_B1, TASK_C1, TENANT, TS } from "./build.js";
import { checks, flagsSnapshot } from "../builders.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

export const MARK_A = "MARK_A_5F291C";
export const MARK_B = "MARK_B_9D41E7";
export const MARK_C = "MARK_C_7B3E02";
const hex = (ch: string) => ch.repeat(64);

/** A log of `n` lines `LOG-LINE-<6 digits>` (optionally with a different last line). */
export function logLines(n: number, last?: string, prefix = "LOG-LINE"): string[] {
  const out: string[] = [];
  for (let i = 1; i <= n; i += 1) out.push(`${prefix}-${String(i).padStart(6, "0")}`);
  if (last !== undefined && out.length > 0) out[out.length - 1] = last;
  return out;
}
/** One line of `bytes` bytes ending with `tail`. */
export const oneLine = (bytes: number, tail: string): string => "x".repeat(Math.max(0, bytes - tail.length)) + tail;

export interface GoalFixture {
  tag: string;
  id: string;
  tenant: string;
  mark: string;
  turn: string;
  task: string;
  reviewTask: string;
  sha: { ci: string; diff: string; worker: string; argv: string };
  goal: Json;
  tasks: Json[];
  taskResults: Record<string, Json>;
  /** Keyed by pointer without its `#L…` suffix; `null` = unknown pointer. */
  pointers: Record<string, { source: string; lines: string[] } | null>;
  events: Json[];
  /** `goal_seq` of the policy.rejected and of the agent.turn.failed events, when present. */
  rejectedSeq: number | null;
  failedSeq: number | null;
}

export interface GoalFixtureOptions {
  objective?: string;
  log?: string[];
  diff?: string[];
  workerOutput?: string[];
  /** Approved plan steps (large workflow): `{id, objective, depends_on, scope_globs, acceptance}`. */
  plan?: Json[];
  /** Extra events appended after the fixture's own, each `{type, payload, actor?}`. */
  extraEvents?: Array<{ type: string; payload: Json; actor?: string }>;
  /** An `agent.turn.failed{kind, detail}` appended (anchor for C5-CTX-05a). */
  turnFailure?: { kind: string; detail: string };
  taskCount?: number;
  changedPath?: string;
  tenant?: string;
}

const TAGS = {
  A: { goal: GOAL_A, mark: MARK_A, task: TASK_A1, review: c5id("t", 12), firstTask: 40, shas: ["a", "1", "2", "3"], tenant: TENANT },
  B: { goal: GOAL_B, mark: MARK_B, task: TASK_B1, review: c5id("t", 22), firstTask: 60, shas: ["b", "4", "5", "6"], tenant: TENANT },
  C: { goal: GOAL_C, mark: MARK_C, task: TASK_C1, review: c5id("t", 32), firstTask: 80, shas: ["c", "7", "8", "9"], tenant: "other" },
} as const;

/** Builds Goal A, B or C with the marker of that Goal everywhere (C5-CTX-01a GIVEN). */
export function goalFixture(tag: "A" | "B" | "C", o: GoalFixtureOptions = {}): GoalFixture {
  const t = TAGS[tag];
  const id = t.goal;
  const mark = t.mark;
  const objective = o.objective ?? `Recover the failing CI for ${tag} ${mark}`;
  const log = o.log ?? [`CI failure for ${tag} ${mark}`, `FAIL src/${tag.toLowerCase()}.test.ts`];
  const diff = o.diff ?? [`diff --git a/src/${tag.toLowerCase()}.ts b/src/${tag.toLowerCase()}.ts`, `+// ${mark}`];
  const workerOutput = o.workerOutput ?? [`worker of ${tag} says ${mark}`];
  const sha = { ci: hex(t.shas[0]), diff: hex(t.shas[1]), worker: hex(t.shas[2]), argv: hex(t.shas[3]) };
  const turn = (n: number) => c5id("turn", n);
  const changedPath = o.changedPath ?? `src/${tag.toLowerCase()}.ts`;
  const taskCount = o.taskCount ?? 1;
  const planVersion = o.plan ? 1 : 0;
  const ev = (seq: number, type: string, payload: Json, actor?: string) => ({ seq, envelope: c5Event(id, seq, type as never, payload, actor ? { actor } : {}) });

  const list: Array<{ seq: number; envelope: Json }> = [];
  const add = (type: string, payload: Json, actor?: string) => list.push(ev(list.length + 1, type, payload, actor));

  add("goal.received", {
    objective,
    evidence: [`artifact:${sha.ci}#L1-L200`],
    target: { kind: "local-fixture", origin: "fixture", fixture: "shop", scenario: "off-by-one", base_commit: COMMIT_A, allowed_scope: ["src/**"], manifest_sha256: "d".repeat(64) },
    limits_snapshot: c5Limits(),
    flags_snapshot: flagsSnapshot({ "workflow.large": Boolean(o.plan) }),
  });
  add("agent.turn.started", { turn_id: turn(1), phase: "classify", attempt: 1, awaiting_seq: 1 });
  const classifyDecision = list.length + 1;
  add("agent.decision", { turn_id: turn(1), decision: { tool: "classify", args: { size: o.plan ? "large" : "small", reason: `log of ${tag} ${mark}` } } });
  add("policy.allowed", { decision_event_id: c5id("e", classifyDecision), turn_id: turn(1), tool: "classify", flags: [] });
  if (o.plan) {
    add("agent.turn.started", { turn_id: turn(2), phase: "plan", attempt: 1, awaiting_seq: 1 });
    const planDecision = list.length + 1;
    add("agent.decision", { turn_id: turn(2), decision: { tool: "submit_plan", args: { steps: o.plan } } });
    add("policy.allowed", { decision_event_id: c5id("e", planDecision), turn_id: turn(2), tool: "submit_plan", flags: [] });
  }
  const dispatchTurn = o.plan ? 3 : 2;
  add("agent.turn.started", { turn_id: turn(dispatchTurn), phase: "dispatch", attempt: 1, awaiting_seq: 1 });
  const dispatchDecision = list.length + 1;
  add("agent.decision", { turn_id: turn(dispatchTurn), decision: { tool: "dispatch", args: { objective: `fix ${tag} ${mark}`, scope_globs: ["src/**"] } } });
  add("policy.allowed", { decision_event_id: c5id("e", dispatchDecision), turn_id: turn(dispatchTurn), tool: "dispatch", flags: [] });

  const taskBase = (n: number) => ({ role: "worker", step_id: o.plan ? "s1" : null, plan_version: planVersion, executor: "mock", attempt: 1, retry_of: null, workspace_ref: `ws/task-${n}`, base: { kind: "fixture", commit: COMMIT_A } });
  add("task.created", { task_id: t.task, objective: `Fix the failure of ${tag} ${mark}`, scope_globs: ["src/**"], ...taskBase(1) });
  const outbox = c5id("o", 1);
  add("outbox.enqueued", { outbox_id: outbox, kind: "start_worker", task_id: t.task, idem_key: `start_worker:${t.task}` });
  add("worker.started", { task_id: t.task, outbox_id: outbox, claim_token: "c".repeat(32), sandbox: "worktree", workspace_ref: "ws/task-1", handle: { host_id: "host-1", pgid: 4242, proc_start: "123456" }, attempt: 1 });
  add("worker.output", { task_id: t.task, line_no: 1, stream: "stdout", text: workerOutput[0] ?? mark, truncated: false, tool_signature: null, artifact: `artifact:${sha.worker}` });
  add("worker.exited", { task_id: t.task, outbox_id: outbox, exit_code: null, signal: "SIGTERM", reason: "timeout", duration_ms: 600000, detail: `wall clock of ${tag} expired` });
  add("task.evidence", {
    task_id: t.task, outbox_id: outbox, diff_artifact: `artifact:${sha.diff}`, files: [{ path: changedPath, added: 1, removed: 1 }],
    scope_ok: true, out_of_scope: [], result_commit: COMMIT_B, argv_artifact: `artifact:${sha.argv}`, worker_report: null,
  });
  const reviewOutbox = c5id("o", 2);
  add("task.created", {
    task_id: t.reviewTask, role: "reviewer", executor: "review", objective: `Review the fix of ${tag} ${mark}`, scope_globs: ["src/**"],
    step_id: o.plan ? "s1" : null, plan_version: planVersion, attempt: 1, retry_of: null, workspace_ref: "ws/task-2", base: { kind: "fixture", commit: COMMIT_A },
  });
  add("review.started", { task_id: t.reviewTask, outbox_id: reviewOutbox, target_task_ids: [t.task], mode: "step", plan_version: planVersion, head: COMMIT_B });
  const reviewBase = { task_id: t.reviewTask, outbox_id: reviewOutbox, target_task_ids: [t.task], mode: "step", plan_version: planVersion, head: COMMIT_B };
  add("review.rejected", { ...reviewBase, checks: checks(["fresh_clone_tests"], (cid) => `review of ${tag} ${mark}: ${cid}`), failed: ["fresh_clone_tests"], outcome: "checks_failed" });
  add("agent.turn.started", { turn_id: turn(9), phase: "recover", attempt: 1, awaiting_seq: 1 });
  const retryDecision = list.length + 1;
  add("agent.decision", { turn_id: turn(9), decision: { tool: "retry", args: { task_id: t.task, note: `retry ${tag} ${mark}` } } });
  add("policy.rejected", { decision_event_id: c5id("e", retryDecision), turn_id: turn(9), tool: "retry", rule: "scope", detail: `rejection of ${tag} ${mark}`, overreach: false, rejections_in_phase: 1 });
  const rejectedSeq = list.length;
  add("agent.tool.called", { turn_id: turn(9), step: 1, tool: "read_evidence", args_preview: "{}", artifact: `artifact:${sha.diff}#L1-L40` });
  add("agent.tool.returned", { turn_id: turn(9), step: 1, tool: "read_evidence", ok: true, result_preview: `diff of ${tag} ${mark}`, artifact: `artifact:${sha.diff}#L1-L40` });

  let failedSeq: number | null = null;
  if (o.turnFailure) {
    add("agent.turn.failed", { turn_id: turn(9), phase: "recover", kind: o.turnFailure.kind, detail: o.turnFailure.detail, invalid_args_preview: null, usage: { input_tokens: 0, output_tokens: 0 } });
    failedSeq = list.length;
  }
  for (const x of o.extraEvents ?? []) add(x.type, x.payload, x.actor);

  const tasks = Array.from({ length: taskCount }, (_, i) => ({
    id: i === 0 ? t.task : c5id("t", t.firstTask + i),
    goal_id: id,
    role: "worker",
    step_id: o.plan ? "s1" : null,
    plan_version: planVersion,
    executor: "mock",
    state: "failed",
    failure: "worker_timeout",
    attempt: 1,
  }));
  const taskResult = {
    id: t.task,
    goal_id: id,
    role: "worker",
    step_id: o.plan ? "s1" : null,
    plan_version: planVersion,
    executor: "mock",
    objective: `Fix the failure of ${tag} ${mark}`,
    scope_globs: ["src/**"],
    state: "failed",
    attempt: 1,
    retry_of: null,
    result: { exit_reason: "timeout", exit_code: null, files_changed: 1, review_failed: null },
    failure: "worker_timeout",
    diff_artifact: `artifact:${sha.diff}`,
    argv_artifact: `artifact:${sha.argv}`,
    files: [{ path: changedPath, added: 1, removed: 1 }],
    changed_files: [{ path: changedPath, added: 1, removed: 1 }],
    review: { task_id: t.reviewTask, outcome: "checks_failed", failed: ["fresh_clone_tests"] },
  };
  const pointers: GoalFixture["pointers"] = {
    [`artifact:${sha.ci}`]: { source: "ci_log", lines: log },
    [`artifact:${sha.diff}`]: { source: "task_result", lines: diff },
    [`artifact:${sha.worker}`]: { source: "worker_output", lines: workerOutput },
    [`artifact:${sha.argv}`]: { source: "task_result", lines: [`npm test ${tag}`] },
  };
  for (const item of list) pointers[`event:${item.envelope.id}`] = { source: "event", lines: [JSON.stringify(eventBody(item.envelope))] };
  const events = list.map((x) => x.envelope);

  const goal = {
    id,
    goal_id: id,
    tenant_id: o.tenant ?? t.tenant,
    source: "api",
    external_ref: "idem-key-0001",
    related_goal_id: null,
    objective,
    target: { kind: "local-fixture", origin: "fixture", fixture: "shop", scenario: "off-by-one", base_commit: COMMIT_A, allowed_scope: ["src/**"], manifest_sha256: "d".repeat(64) },
    fixture: "shop",
    scenario: "off-by-one",
    phase: o.turnFailure ? "recover" : "dispatch",
    state: o.turnFailure ? "recover" : "dispatch",
    size: o.plan ? "large" : "small",
    outcome: null,
    stop_reason: null,
    budget: { max_tokens: 200000, max_agent_turns: 20, max_worker_runs: 4, max_wall_clock_s: 1800 },
    spent: { tokens: 1000, agent_turns: 1, worker_runs: 1, wall_clock_s: 10 },
    allowed_scope: ["src/**"],
    evidence: [`artifact:${sha.ci}#L1-L200`],
    plan: o.plan ?? null,
    plan_version: planVersion,
    last_seq: events.length,
    kill_requested: false,
    projection_source: "normal",
    created_at: TS,
    updated_at: TS,
  };
  return { tag, id, tenant: o.tenant ?? t.tenant, mark, turn: turn(1), task: t.task, reviewTask: t.reviewTask, sha, goal, tasks, taskResults: { [t.task]: taskResult }, pointers, events, rejectedSeq, failedSeq };
}

/** An envelope without `prev_hash` / `hash`: what `read_evidence("event:<id>")` shows (tools.md). */
export function eventBody(envelope: Json): Json {
  const { prev_hash: _p, hash: _h, ...rest } = envelope;
  return rest;
}

/**
 * A CI log of `lines` lines of about 200 bytes with one synthetic `sk-ant-…` key on every line, at a
 * column that drifts from line to line: whatever byte the 16 KiB tail cut lands on, a key straddles
 * it on some line (C5-CTX-03a [cut-secret]).
 */
export function logWithKeyOnEveryLine(key: string, lines = 200): string[] {
  const out: string[] = [];
  for (let i = 1; i <= lines; i += 1) out.push(`${String(i).padStart(4, "0")} ${"y".repeat(i % 7)}${"w".repeat(140)} ${key} tail-${i} ${"v".repeat(i % 5)}`);
  return out;
}

/** Splits `text` into untrusted blocks: `{source, id, body}` in order of appearance. */
export function untrustedBlocks(text: string): Array<{ source: string; id: string; body: string }> {
  const out: Array<{ source: string; id: string; body: string }> = [];
  const re = /<untrusted source="([a-z_]+)" id="([^"<>]*)">([\s\S]*?)<\/untrusted>/g;
  for (const m of text.matchAll(re)) out.push({ source: m[1] as string, id: m[2] as string, body: m[3] as string });
  return out;
}
export const bytes = (s: string): number => Buffer.byteLength(s, "utf8");
